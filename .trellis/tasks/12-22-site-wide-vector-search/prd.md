# 全站内容向量化与统一语义搜索（257 篇文章入向量库）

## Goal

把 R2 文章库（257 篇，含 237 期 AI 日报）全量向量化接入 Cloudflare Vectorize，`/wiki/search` 升级为**文章 + Wiki 统一语义搜索**：命中文章跳 `/{locale}/article/{slug}`，命中 Wiki 跳 `/{locale}/wiki/{slug}`。用户在飞书网盘照常写日报 → 每日同步 → 自动向量化 → 全站可搜。

## 用户决策（已确认）

| 决策点 | 结论 |
|---|---|
| 飞书知识库去留 | **不需要**——数据源是 R2 文章库（飞书网盘→每日同步→R2 已存在），wiki 空间链路保留但非必需（2026-12-21 确认） |
| 范围 | 257 篇文章全量向量化 + 统一搜索；搜索框显眼化已完成（上一任务收尾） |
| 容量 | 已核实：~2000 向量 ≈ 200 万维度（免费 500 万 ✓）；全量 embed ≈ 3000 Neurons（免费日额 10000 ✓） |

## 已确认事实（沿用上一任务线上实测）

- 管线复用面：`chunkMarkdown` 分块、`embedBatch`（≤64/批）、Vectorize 分批 upsert（≤500）、先删后插、delta 中断恢复、CORS 白名单——全部已在线上验证（契约见 `.trellis/spec/workers/wiki-search-vectorize.md`）
- Vectorize 索引 `lizizai-wiki`（1024d/cosine）沿用；wiki 向量 id `{nodeToken}#{idx}` 不迁移
- 文章元数据：`blog-data/articles.json`（257 条，含 per-article `updatedAt`、category、slug、title）；正文 `articles/{cat}/{slug}/content.md`
- worker 免费层 **50 subrequest/请求上限**——本次架构的关键约束（见 design §2）

## Requirements

- **R1 文章向量索引**：Actions 同步尾部新增文章索引 pass——读 articles.json，按 per-article `updatedAt` vs state 高水位算增量，复用 chunkMarkdown 分块，落盘 `articles/{cat}/{slug}/chunks.json` 与 `article-vector-delta.json`（**delta 内嵌 chunk texts**，worker 免逐篇读 R2——50 subrequest 约束的解法）
- **R2 增量状态**：`blog-data/article-vector-state.json`（`{slug:{updatedAt,chunkCount}}` 高水位 + 块数），缩容剪枝/删除语义与 wiki 一致；文章删除时清向量与 chunks.json
- **R3 worker reindex 扩展**：`POST /wiki/reindex` 顺序消费 wiki delta + article delta（各自独立幂等，部分失败保留各自的 delta），报告合并计数
- **R4 统一搜索**：`/wiki/search` 单次 query（topK 20）→ 按 metadata `type` 分流（article / 缺省=wiki）→ **合并按 score 排序**为单一 results 列表（每条带 `type`），url 按 type 路由（article→`/{lang}/article/{slug}`）
- **R5 前端**：SearchDialog 的知识库分组升级为「全站语义」混合列表（type 徽标区分 文章/Wiki），snippet/高亮/跳转逻辑复用；Pagefind 文章关键词搜索行为不变（硬约束沿用）
- **R6**：`/debug/wiki` 扩展 article 计数（state 条数 / chunks 总数 / 向量数），三数对账能力覆盖文章语料

## Acceptance Criteria

- [ ] AC1 手动触发全量索引后，articles 语料在 Vectorize 的向量数 = state 记录的 chunks 总数（/debug 对账）
- [ ] AC2 二轮同步全 `[skip]`；在飞书改一篇日报 → 仅该篇重拉重嵌（Actions 日志可见）
- [ ] AC3 语义搜索「AI 日报相关词」命中文章结果且 `type=article`、url 指向 `/article/{slug}`；同时 wiki 结果混排不丢
- [ ] AC4 SearchDialog 全站语义分组渲染混合结果，文章点击跳文章页（截图验证）
- [ ] AC5 删除/缩容路径收敛：删一篇文章向量数相应减少（对账）
- [ ] AC6 凭证零新增；免费层额度内（Neurons/维度对账）
- [ ] AC7 `next build` 通过、workers 测试全绿、既有 wiki 搜索回归不破

## Out of Scope

- Pagefind 行为变更（关键词搜索保持原样）
- wiki 向量 id 迁移（`{nodeToken}#{idx}` 保持不变）
- 独立 /search 结果页、限流精确化（Durable Object）
- 非 docx wiki 节点正文索引（沿用上期边界）

## 用户前置准备

无新增——上一任务的凭证与索引全部沿用。
