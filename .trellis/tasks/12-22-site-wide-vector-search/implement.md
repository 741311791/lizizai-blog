# 执行计划：全站内容向量化与统一语义搜索

阶段硬顺序：Phase 1（Actions 索引线）→ 2（worker 消费+搜索统一）→ 3（前端）→ 4（收尾）。所有 API 事实以 `.trellis/spec/workers/wiki-search-vectorize.md` 与上期任务档案为准，勿凭记忆猜。

## Phase 1 Actions 侧文章索引线（R1/R2，AC2 前半）

- [ ] 新增 `workers/feishu-blog-sync/src/article-vector.ts`：computeArticleDelta（纯函数）+ indexArticles 主流程（design §3.1；chunks.json 落 articles 树；delta 内嵌 texts；state 每 10 篇中途快照且 delta 先于 state 落盘）
- [ ] `cli.ts`：文章同步后调用 indexArticles；`--vector-only` 旗标（只跑 wiki 同步+文章索引、跳过飞书拉取？——注意：向量线的输入是 articles.json 与飞书无关，vector-only 应跳过飞书扫描直接跑两条索引线，减少 Actions 时长）
- [ ] workflow：reindex 步骤不变（worker 侧扩展后自动覆盖）；无需新 secret/env
- [ ] 单测 `src/__tests__/article-vector.test.ts`：增量四态（新/变更/不变/删除）、缩容剪枝 chunkCount、delta 内嵌 texts 结构、state 中途快照与自愈顺序（对齐 14 系列风格）、slug 边界
- [ ] 验证门：`npx tsx` 全套 + 定向 tsc 全绿；`wrangler deploy --dry-run` 不涉及（无 binding 变更）

## Phase 2 worker 侧（R3/R4/R6，AC1/AC3/AC5）

- [ ] `wiki-vector.ts`：reindexArticleVectors（texts 内嵌消费、article: id 前缀、type metadata、缩容删除）
- [ ] `index.ts`：/wiki/reindex 双 delta 消费（响应合并）；/debug/wiki 加 articles 分项
- [ ] `wiki-search.ts`：topK 20、type 分流、合并排序、url 按 type、去重 key type:slug、category 透传
- [ ] 单测：article reindex（texts 消费、分批、先删后插、失败保留 delta）、search 混排与路由、回归 wiki 全套
- [ ] 验证门：全套 tsx 绿 + 定向 tsc + dry-run
- [ ] **提交 + `wrangler deploy`（带 CLOUDFLARE_ACCOUNT_ID）+ Actions 触发实测**：全量首轮（subrequest 数对账 <50）→ /debug 三数对账（AC1）→ 二轮 skip → 语义搜索文章命中（AC3）→ 删一篇对账（AC5 可延到有删除场景时）

## Phase 3 前端（R5，AC4）

- [ ] `WikiSearchResults.tsx`：分组升级全站语义 + type 徽标 + category + 直接用返回 url
- [ ] messages zh/en 分组与徽标文案
- [ ] 验证门：`next build` + lint（基线除外）+ dev 截图（cover.localhost:3000，注意 dev 端口可能漂移；搜索截图含文章+wiki 混合结果）

## Phase 4 收尾

- [ ] AC1–AC7 全量对账；免费额度对账（Neurons/维度）
- [ ] spec 更新：wiki-search-vectorize.md 增补 article 线契约（delta 内嵌 texts 模式、id 命名空间、双 delta 消费）
- [ ] 提交（分阶段 commit）+ 推送（Vercel 上线前端）+ 生产验证 + 任务归档

## 验证命令

```bash
cd workers/feishu-blog-sync
npx tsx src/__tests__/article-vector.test.ts
npx tsx src/__tests__/wiki-sync.test.ts && npx tsx src/__tests__/wiki-vector.test.ts
npx tsx src/__tests__/sync-incremental.test.ts && npx tsx src/__tests__/sync.test.ts
npx wrangler deploy --dry-run   # 带 CLOUDFLARE_ACCOUNT_ID
# 前端
npm run build && npm run lint
```

## 高风险文件

- `src/sync.ts` / `wiki-sync.ts` —— **不改**（article 走独立文件）；wiki-sync 只允许在 cli 接线处被调用
- `.github/workflows/feishu-sync.yml` —— reindex 步骤已存在无需动；通知条件 `failure() || cancelled()` 不动
- `components/ui-v2/SearchDialogV2.tsx` —— Pagefind 行为零变化（硬约束），diff 需逐行核
