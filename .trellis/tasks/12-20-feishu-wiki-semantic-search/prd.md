# 飞书 Wiki 语义检索接入：向量检索 + 站内 Wiki 渲染页

## Goal

网站访客可以在站内以**语义（向量）检索**搜索飞书 Wiki（知识库）内容，命中结果路由到站内渲染的 Wiki 页面。飞书只做数据源（应用身份拉取），检索能力自建（智谱 embedding-3 + Cloudflare Vectorize），不依赖飞书原生关键词搜索，也不引入 Aily。

## Background（用户决策与依据）

| 决策点 | 结论 |
|---|---|
| 检索形态 | 语义/向量检索（飞书无此开放能力 → 自建管线，飞书仅数据出口） |
| 数据源 | 已有的飞书 Wiki 知识空间，**整空间公开**（用户确认内容均可公开） |
| 受众与路由 | 访客可用 + 站内渲染 Wiki 页（`/{locale}/wiki/{slug}`） |
| 选型 | Cloudflare Workers AI `@cf/baai/bge-m3`（1024 维，免费）+ Cloudflare Vectorize（索引已建）；2026-12-20 用户确认，弃用智谱方案 |

事实依据（API 规格、频控、scope、额度、站点锚点 file:line）见同目录 `research-feishu-wiki-and-vectorize.md`，实现以该文件为准。

## 用户前置准备（2026-12-20 已全部完成 ✅）

1. ✅ 同步应用已开 `wiki:wiki:readonly`（应用+用户身份），随 v0.0.4 发布
2. ✅ 应用补加**机器人能力**（v0.0.5 发布）——无机器人能力进不了知识库成员选择器；机器人「李自在Blog」已加为空间**管理员**（误加的第三方机器人已移除）
3. ✅ `FEISHU_WIKI_SPACE_ID = 7627807590889556928`（内容博客）；tenant token 调 nodes API 实测 200
4. ✅ Cloudflare：新 CF token（含 Vectorize Edit）；索引 `lizizai-wiki`（1024d/cosine）已创建
5. ✅ 嵌入选定 Workers AI bge-m3（免费，无需外部 API Key）——智谱 key 事项取消

## Requirements

- **R1 Wiki 同步落盘**：扩展 `workers/feishu-blog-sync` 同步管线——遍历指定知识空间全树，docx 节点经现有 block→Markdown 转换落盘 R2（`blog-data/wiki/` 前缀），生成 `blog-data/wiki.json` 索引（含 title/slug/层级 path/node_token/obj_token/obj_edit_time）；非 docx 节点仅进导航树不落正文。
- **R2 增量同步**：每轮拉全树，按 `obj_edit_time` 高水位比对 R2 缓存，仅重拉变更节点；节点删除时清理 R2 产物与向量；遵循 `.trellis/spec/workers/feishu-sync-incremental.md` 口径一致与中断恢复契约（wiki.json 中途快照）。
- **R3 向量化管线**：同步时对每篇 docx 正文分块（约 300–500 字/块，标题作前缀），块文本存 R2；由受 SYNC_TOKEN 保护的 worker reindex 端点完成 embedding（Workers AI `env.AI.run("@cf/baai/bge-m3")`，1024 维）+ Vectorize upsert（增量，delta 清单驱动）；embedding 与 Vectorize 均通过 worker binding 访问，无外部 API key。
- **R4 站内 Wiki 页面**：`/{locale}/wiki`（按空间层级树导航）与 `/{locale}/wiki/{slug}`（正文渲染，复用文章页渲染管线与样式），SSG + 构建时从 R2 取数；加入 sitemap。
- **R5 语义搜索端点**：worker 新增公开查询端点（embed query → Vectorize top-k → 从 R2 取片段组装），返回 `{slug,title,path,snippet,score,url}`；CORS 限本站，简单 per-IP 限流，最小查询长度限制。
- **R6 前端集成**：现有 SearchDialog 增加「知识库」语义结果分组（与 Pagefind 文章结果并列展示），命中跳转 `/{locale}/wiki/{slug}`；不改变现有文章搜索行为。
- **R7 安全**：飞书凭证仅存在于 GH Actions secrets / wrangler secrets；智谱 key 仅 worker secret；查询端点不回显任何凭证与内部 token（url 为站内路由）。

## Acceptance Criteria

- [ ] AC1 前置就绪：应用可见目标空间（`/debug` 端点能列出节点树 ≥1 个节点）
- [ ] AC2 同步：手动触发后 `blog-data/wiki.json` 与 `blog-data/wiki/{slug}/content.md` 与空间实际 docx 节点一致（含层级 path）
- [ ] AC3 增量：未变更空间二轮同步全部 `[skip]`，分钟级完成；修改一篇文档后仅该文档重拉（Actions 日志可见）
- [ ] AC4 向量化：Vectorize 中向量数 = R2 chunks 数（`/debug` 或日志可核对）；删除一篇 wiki 文档后向量同步减少
- [ ] AC5 页面：`/zh/wiki` 与 `/zh/wiki/{slug}` 可访问、样式与文章页一致；本地 dev 截图验证（沿用 IAB 截图流程）
- [ ] AC6 搜索：站内搜索框输入语义查询（非标题关键词）能命中相关 wiki 文档并展示分组结果，点击跳转正确页面
- [ ] AC7 安全与成本：无凭证泄漏面；embedding 调用与 Vectorize 用量在免费层内（Actions 日志与 CF 面板核对）
- [ ] AC8 构建：`next build` 通过，workers 目录类型检查与既有测试通过（lint 基线遗留除外）

## Out of Scope

- Aily / 飞书原生 RAG 问答、飞书事件订阅实时同步
- 非 docx 节点（sheet/bitable/文件）的正文索引与渲染（仅进导航树）
- Pagefind 文章搜索行为变更（仅加分组展示）
- wiki 与现有博客文章（articles 管线）的内容合并或去重
