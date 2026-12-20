# 技术设计：飞书 Wiki 语义检索 + 站内 Wiki 页

事实依据（API 规格/频控/额度）见 `research-feishu-wiki-and-vectorize.md`；增量契约遵循 `.trellis/spec/workers/feishu-sync-incremental.md`。
**2026-12-20 变更**：嵌入服务由智谱 embedding-3(512d) 改为 **Cloudflare Workers AI `@cf/baai/bge-m3`（1024 维）**，用户已确认——零外部凭证、免费额度充足（10k Neurons/天 ≈ 900 万 token/天）、Worker 内 `env.AI.run()` 直调。Vectorize 索引 `lizizai-wiki`（1024d/cosine）已创建。

## 1. 架构与数据流

```
飞书 Wiki 空间 (7627807590889556928, tenant token 已验证 200)
  │ ① tenant token：拉全树节点列表（obj_edit_time 高水位比对）
  ▼
GitHub Actions 同步器（现有 feishu-sync.yml 扩展）
  │ ② 变更 docx 节点：blocks → Markdown（复用 converter）→ R2
  │ ③ 分块 → blog-data/wiki/{slug}/chunks.json + wiki-vector-delta.json
  │ ④ 完成后 POST sync.lizizai.xyz/wiki/reindex（SYNC_TOKEN）
  ▼
Cloudflare R2 (cdn.lizizai.xyz)          Worker feishu-blog-sync (sync.lizizai.xyz)
  blog-data/wiki.json  ←──── 索引 ⑤      /wiki/reindex  ⑥ 读 delta → env.AI(bge-m3) → Vectorize upsert
  blog-data/wiki/{slug}/                  /wiki/search   ⑧ embed query → Vectorize top-k → R2 取片段
    content.md / chunks.json              /debug/wiki    ⑦ 树/向量计数自查（SYNC_TOKEN）
  ▼
Next.js SSG                              Cloudflare Vectorize (index: lizizai-wiki, 1024d cosine)
  /{locale}/wiki  树导航（wiki.json）      vector id: {node_token}#{chunkIdx}
  /{locale}/wiki/{slug} 正文渲染
  SearchDialog「知识库」分组 → 调 ⑧ → 跳站内 wiki 页
```

**职责边界**：Actions 只碰飞书与 R2（与现状一致）；**embedding 与 Vectorize 全部收敛在 Worker**（`[ai]` + `[vectorize]` 两个 binding，无任何新 secret），Actions 不新增 CF/外部凭证。

## 2. R2 布局与数据契约

新前缀 `blog-data/wiki/`，与 `articles/` 并列，互不影响：

| Key | 内容 | 生产者 |
|---|---|---|
| `blog-data/wiki.json` | 全量索引（见下） | Actions ⑤ |
| `blog-data/wiki/{slug}/content.md` | 正文 Markdown（图片复用文章图片下载逻辑，落 `…/images/`，URL 前缀 cdn） | Actions ② |
| `blog-data/wiki/{slug}/meta.json` | 单页元数据（wiki.json 条目超集 + chunkCount/checkpoint） | Actions ② |
| `blog-data/wiki/{slug}/chunks.json` | `{chunks: [{idx, text, heading}]}` | Actions ③ |
| `blog-data/wiki-vector-delta.json` | `{upserts:[{slug,node_token,chunkCount}], deletes:[{node_token,chunkCount}]}` | Actions ④ |

`wiki.json` 条目（顶层 `{spaceId, syncedAt, nodes:[]}`）：

```ts
interface WikiNodeMeta {
  nodeToken: string;        // 主键
  objToken: string;         // docx 文档 token（拉 blocks 用）
  objType: string;          // 'docx' 才有正文；其余仅导航
  title: string;
  slug: string;             // slugify(title)，冲突 -2/-3 后缀，落盘后不变更（URL 稳定）
  path: string[];           // 祖先 title 链（面包屑/导航树）
  hasChild: boolean;
  objEditTime: string;      // ISO，增量高水位
  checkpoint: string;       // 上次同步时的 objEditTime
}
```

**slug 稳定性**：slug 按 nodeToken 维度生成一次后持久在 meta.json，改名不改 slug。

## 3. 同步与增量设计（R1/R2）

新增 `src/wiki-sync.ts`（与 sync.ts 并列，不侵入现有文章流程）：

- `performWikiSync(env)`：`FEISHU_WIKI_SPACE_ID` 为空时直接跳过（上线开关语义）。
- 遍历：`GET /wiki/v2/spaces/:id/nodes` 递归（parent_node_token），顺序执行；空列表但 `has_more` 继续翻页。
- 增量：树拉全 → `objEditTime > checkpoint` 的 docx 节点重拉 blocks→md→分块；节点消失 → 删除该 slug 目录并记入 delta.deletes。**判断与写入同用节点列表的 objEditTime，无第二种口径**（spec 契约的 wiki 版本）。
- 中断恢复：wiki.json 每 10 节点中途快照（对齐 performSync 现有行为）；单节点失败不阻塞。
- 图片：复用 FeishuClient.downloadImage + 重试，目录 `wiki/{slug}/images/`。
- 测试：`src/__tests__/wiki-sync.test.ts`（分块、slug 冲突、delta 计算、增量判断）tsx 直跑。

## 4. 分块与向量化（R3）

- 分块（Actions 侧）：按 Markdown 标题边界优先、目标 300–500 汉字/块；块文本前缀 `「{父标题链} › {节标题}」\n`；原文只存 R2 chunks.json（Vectorize metadata 不放原文）。
- reindex 端点（worker，POST，SYNC_TOKEN）：
  1. 读 delta → 逐文档读 chunks.json → `env.AI.run("@cf/baai/bge-m3", { text: [...], })` 批量 embed（1024 维）→ `VECTORIZE.upsert(id, values, metadata)`；id=`{nodeToken}#{idx}`，metadata=`{slug,title,path,nodeToken,chunkIdx}`
  2. deletes：按 chunkCount 生成 id 列表 `VECTORIZE.delete(ids)`
  3. 清空 delta 并返回计数（Actions 日志核对 AC4）
- 注意 bge-m3 单请求输入上限（Workers AI 单次 batch 上限，实测确认，超限分批）；Workers AI 免费层 10k Neurons/天 ≈ 900 万 token/天，增量场景远低于上限；超大空间首轮可分多次触发。

## 5. 查询端点与前端（R5/R6）

- `GET /wiki/search?q=`（公开）：
  - 校验：q trim ≥2 字符；CORS 本站 + 本地 dev origin；per-IP 简单令牌桶（如 10 次/分钟）
  - 流程：`env.AI` embed(q) → `VECTORIZE.query({topK:8})` → 按 slug 去重取最高分块 → R2 取片段首 ~120 字 → `{results:[{slug,title,path,snippet,score,url}]}`，url=`/{locale}/wiki/{slug}`（?lang 透传，默认 zh）
- 前端：SearchDialogV2 增加「知识库」分组（`components/search/WikiSearchResults.tsx`，200ms 防抖共用）；命中跳 `/{locale}/wiki/{slug}`；Pagefind 文章结果行为不变。
- Wiki 页面：`app/[locale]/wiki/page.tsx`（树导航）+ `app/[locale]/wiki/[slug]/page.tsx`（SSG，复用文章页 renderMarkdown 与 prose 样式，面包屑 path）；`lib/wiki-data.ts`（fetchWithRetry 对齐 blog-data 模式）；sitemap 追加。

## 6. 配置与部署

- wrangler.toml：`[ai] binding = "AI"`；`[vectorize] binding = "VECTORIZE" index_name = "lizizai-wiki"`；vars 增 `FEISHU_WIKI_SPACE_ID = "7627807590889556928"`；**无新增 secret**（弃用 ZHIPU_API_KEY 方案）
- GH Actions workflow：env 加 `FEISHU_WIKI_SPACE_ID: "7627807590889556928"`（非敏感，明文）
- 索引已建：`lizizai-wiki` 1024d/cosine（2026-12-20，wrangler 已验证）
- 部署顺序：worker 先行（新端点无人调用）→ 手动同步+reindex（数据+向量就绪）→ 前端合并上线（SSG 在数据就绪后构建）

## 7. 兼容 / 回滚

- articles 管线零改动：独立文件、独立 R2 前缀、独立索引文件；`FEISHU_WIKI_SPACE_ID` 为空即整体停用
- 回滚 = 前端去掉搜索分组与 wiki 路由 + 删 Vectorize index；R2 wiki 前缀残留无害
- 共享面集中在 FeishuClient（只加方法不改旧方法）与 wrangler.toml（只加段）

## 8. 主要权衡记录

| 决策 | 备选 | 取舍理由 |
|---|---|---|
| Workers AI bge-m3 | 智谱 embedding-3(512d) / SiliconFlow | 零外部凭证零成本、Worker 内直调、官方 Vectorize 搭配；代价：1024 维多吃 Vectorize 存储维度（免费层 ~4.9k 向量，wiki 量级足够） |
| embed+upsert 放 worker | Actions 直调 Vectorize REST | secret/binding 收敛；代价：delta 文件机制 |
| 每日批同步 | 事件订阅实时 | Actions 短生命周期不适配；知识库日更足够（Out of Scope 已定） |
| slug 持久化 | 按 title 重算 | 改名不破坏 URL 与搜索外链 |
| 1024 维 bge-m3 | bge-small-zh-v1.5(512d) | 质量更好、多语言、8k 上下文；维度成本在免费层内 |
| 结果按文档去重 | 返回原始 chunk | 搜索目标是路由到页面；snippet 取最高分块 |

## 9. 风险与验证点（实现期确认，不改变 MVP 行为）

- bge-m3 单请求批量上限 → 实测分批（Workers AI 数组输入上限，超限降批）
- Vectorize 单次 upsert 向量数上限 → 分批 ≤ 官方建议值
- Workers AI 免费层每日 Neurons 上限 → 增量场景极小；超大首轮分多次手动触发
- worker CPU 时间（首轮全量 reindex）→ 同上，delta 增量保证常态小
- wiki 图片量放大同步时长 → 沿用图片重试与 [FATAL] 日志；Actions 超时告警契约已有
