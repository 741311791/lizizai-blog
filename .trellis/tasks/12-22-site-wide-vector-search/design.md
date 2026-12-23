# 技术设计：全站内容向量化与统一语义搜索

契约基础：`.trellis/spec/workers/wiki-search-vectorize.md`（上期 7 段契约全部沿用）；上期任务档案 `.trellis/tasks/archive/2026-12/12-20-feishu-wiki-semantic-search/`。

## 1. 增量架构总览

```
Actions（feishu-sync.yml，一次运行两条索引线）
  ├─ wiki 线（已有，零改动）：wiki-sync.ts → wiki delta
  └─ article 线（新增 article-vector.ts）：
      ① 读 articles.json（257 条，1 次 R2 读）
      ② per-article updatedAt vs state 高水位 → 增量清单
      ③ 逐篇拉 content.md → chunkMarkdown → chunks.json 落盘（R2）
      ④ article-vector-delta.json 落盘（upserts 内嵌 chunk texts！）
      ⑤ article-vector-state.json 高水位落盘（中途快照同 wiki 契约）
      ⑥ workflow 步骤 POST /wiki/reindex（已有，扩展消费两种 delta）
```

**delta 内嵌 texts 的理由（50 subrequest 约束）**：全量首轮 257 篇 ≈ 1500 chunks。若 worker 逐篇读 chunks.json = 257 次 R2 读 ≫ 50 上限。改为 Actions 把 chunk texts 直接写进 delta（JSON 约 1–2MB，R2 单对象上限远大于此）：worker = 读 1 delta + ~24 embed 批 + ~4 upsert 批 ≈ **30 subrequests ✓**。

## 2. 数据契约（新增部分；wiki 侧全部不变）

| Key | 内容 | 生产者 |
|---|---|---|
| `blog-data/article-vector-state.json` | `{updatedAt, articles:{[slug]:{category,updatedAt,chunkCount}}}` | Actions |
| `blog-data/article-vector-delta.json` | `{generatedAt, upserts:[{slug,title,category,chunkCount,texts:string[]}], deletes:[{slug,chunkCount}]}` | Actions |
| `articles/{cat}/{slug}/chunks.json` | `{chunks:[{idx,text,heading}]}`（派生缓存） | Actions |
| 向量 id | **`article:{slug}#{idx}`**（slug 不含 `#`，解析安全；与 wiki `{nodeToken}#{idx}` 命名空间隔离） | worker |
| 向量 metadata | `{type:'article', slug, title, category}`（wiki 向量无 type → 搜索端缺省判 'wiki'，**wiki 不迁移**） | worker |

`article-vector-state.json` 中断恢复：与 wiki 相同——每 10 篇中途快照 state，**delta 先于 state 落盘**（自愈顺序，wiki 契约平移）。

## 3. 组件设计

### 3.1 Actions 侧 `src/article-vector.ts`（新文件，不碰 wiki-sync.ts）

- `computeArticleDelta(articlesMeta, state, forceSync, only)`：纯函数。新增/updatedAt 变化 → upserts；articles.json 中消失 → deletes（chunkCount 取 state）；未变更 → skip
- `indexArticles(env, forceSync, only)`：主流程——增量清单 → 逐篇拉 content.md（复用 fetchWithRetry 模式）→ `chunkMarkdown` → chunks.json 落盘 → 组装 delta（texts 内嵌）→ state 快照（每 10 篇）→ 末尾完整写
- 空 delta 时不写/保留未消费 delta 的语义与 wiki 一致
- `cli.ts`：文章同步尾部调用（wiki 同步之后）；`--vector-only` 旗标便于定向重跑

### 3.2 Worker 侧

- `wiki-vector.ts` 扩展：`reindexArticleVectors(env, delta)`——upserts 逐篇 `embedBatch(texts)` → id `article:{slug}#{idx}` → metadata `{type:'article', slug, title, category}` → 分批 upsert；deletes 按 chunkCount 生成 id 段 `deleteByIds`；成功删 article delta、失败保留（幂等重试）
- `index.ts` `/wiki/reindex`：先 wiki 后 article，各自独立 ok 状态，响应 `{ok, wiki:{...}, articles:{...}, vectors 总数}`；任一部分失败整体 ok:false 但另一部分结果保留（各自 delta 独立，互不阻塞重试）
- `/debug/wiki` → 增加 `articles:{stateCount, chunkTotal, vectorCount?}`（vectorCount 仍来自 describe 全索引；wiki 与 article 分项靠 metadata 无法直接分——**用 state 的 chunks 总和 + 全库 vectorCount 差值呈现**，或 describe 后额外 `query` 探针？简化：debug 返回 `{wiki:{indexNodes,chunkTotal}, articles:{stateCount,chunkTotal}, vectorTotal}`，AC 对账用「wiki.chunkTotal + articles.chunkTotal == vectorTotal」）

### 3.3 搜索端点 `src/wiki-search.ts` 扩展

- topK 8 → **20**（混合语料需更大候选池；免费层 query 维度 3000 万/月充裕）
- 对每条命中读 `m.type ?? 'wiki'`；url 按 type 生成；`category` 透传给响应（文章结果前端可显示分类徽标）
- **合并排序**：单一 results 数组按 score 降序（不分组），`total` 为去重后总数；响应结构其余不变（前端改动最小）
- 单文档去重逻辑不变（按 slug 去重——article slug 与 wiki slug 理论可撞，去重 key 改为 `type:slug`）

### 3.4 前端

- `WikiSearchResults.tsx`：分组标题改「全站语义」；每条渲染 type 徽标（`文章`/`Wiki`）+ category（文章时）+ title + snippet 高亮；跳转直接用返回的 url（端点已按 type 生成，前端不再拼）
- `messages/zh.json|en.json`：分组文案与徽标词更新（「知识库」→「全站语义」，新增 `article`/`wiki` 徽标词）
- 其余（防竞态、加载态、Pagefind 并行）零改动

## 4. 兼容 / 回滚

- article 线整体由「articles.json 存在」驱动；`--vector-only` 可单独跑；回滚 = 不部署 worker 新版本 + 删 delta/state 文件（wiki 线完全不受影响）
- 文章 chunks.json 落在 articles 树内（派生缓存）；`cleanupDeletedArticles` 整目录删除天然覆盖
- 搜索响应加 `type` 为增量字段，前端旧版忽略未知字段不炸

## 5. 权衡记录

| 决策 | 备选 | 理由 |
|---|---|---|
| delta 内嵌 texts | worker 逐篇读 chunks.json | 50 subrequest 硬上限：257 读 ≫ 50；内嵌后 ~30 |
| article id 加 `article:` 前缀、wiki id 不动 | 统一重刷全部 id | wiki 5 向量重刷成本虽低，但「不迁移」更稳（搜索端缺省判 wiki） |
| chunks.json 落 articles 树 | 独立 chunks 前缀 | 文章删除时 cleanup 整目录天然回收，无新增清理逻辑 |
| 搜索单列合并排序 | 保留 wiki/articles 分组 | 用户要「全站检索」语义；混合列表 + type 徽标信息量相同且交互更简单 |
| state/delta 每文章一文件 vs 单文件 | — | 单文件（~257 条 JSON）读写简单，257 量级无性能问题 |

## 6. 风险与验证点

- 全量首轮 reindex 单请求 subrequest 数（~30）→ 部署后实测；逼近 50 则把 embed 批降到 32 再验
- delta 文件 1–2MB 的 R2 读写延迟 → 可接受（reindex 非实时路径）
- Workers AI 单日 Neurons 对全量重嵌的覆盖（~3000/10000）→ 实测对账
- article slug 含特殊字符对向量 id 的影响 → id 生成时 encodeURIComponent? 不行（delete 需同编码）——slug 本身已 slugify（字母数字中文连字符），`#` 不会出现，直接用
