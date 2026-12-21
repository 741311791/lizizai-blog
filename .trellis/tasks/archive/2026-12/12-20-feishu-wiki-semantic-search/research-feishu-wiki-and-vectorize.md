# 调研：飞书 Wiki 数据出口 + 向量检索选型（2026-12-18/20）

来源：飞书官方 llms 文档库（open.feishu.cn）+ lark-cli 实测 + Cloudflare 官方定价页。本文件是任务规划的事实依据，实现时以此为准，不再重复调研。

## 1. 飞书开放平台检索类接口全景

| 接口 | 路径 | 鉴权 | 结论 |
|---|---|---|---|
| 云文档搜索 v1 | `POST /open-apis/suite/docs-api/search/object` | tenant ✅ / user | 仅标题关键词匹配，无摘要；**不满足语义需求，不采用**（已实测 tenant 可调通） |
| 文档+Wiki 搜索 v2 | `POST /open-apis/search/v2/doc_wiki/search` | 仅 user ❌ | 访客场景不可用 |
| Wiki 节点搜索 v2 | `POST /open-apis/wiki/v2/nodes/search` | 仅 user ❌ | 访客场景不可用（返回含 `url` 可跳飞书） |
| Aily 知识问答 | `POST /open-apis/aily/v1/data-knowledge/ask`（SSE） | tenant/user | 独立产品（智能伙伴），返回答案非文档路由，**不采用** |
| ⭐ Wiki 节点列表 | `GET /open-apis/wiki/v2/spaces/:space_id/nodes` | tenant ✅ | 数据出口①：遍历树 |
| ⭐ 文档纯文本 | `GET /open-apis/docx/v1/documents/:document_id/raw_content` | tenant ✅ | 数据出口②（5 QPS） |

**核心结论**：飞书无开放的向量/语义检索 API。语义检索必须自建管线，飞书只做数据源。

## 2. 数据出口接口规格（采用的两个）

### 2.1 Wiki 节点列表
- `GET /open-apis/wiki/v2/spaces/:space_id/nodes`，query: `page_size`(≤50)/`page_token`/`parent_node_token`
- 频控 100 次/分钟；scope 任一：`wiki:wiki:readonly` / `wiki:node:retrieve` / `wiki:wiki`
- 返回 items[]：`node_token`、`obj_token`、`obj_type`（doc/docx/sheet/bitable/…）、`title`、`parent_node_token`、`node_type`（origin/shortcut）、`has_child`、`obj_edit_time`、`obj_create_time`、`creator/owner`
- 权限过滤可能导致列表空但 `has_more: true`，须继续分页
- ⭐ 前置：应用必须被加为**知识空间成员**（≥阅读），否则静默返回空。实测 lark-cli 应用 `wiki +space-list` 返回 0 空间，印证此依赖。
- 空间列表：`GET /open-apis/wiki/v2/spaces`（tenant 可用）→ 用于自查/解析 space_id

### 2.2 文档正文
- 结构化：`GET /open-apis/docx/v1/documents/:id/blocks`（现有 FeishuClient.getDocumentBlocks 已封装，wiki 的 docx 节点直接传 `obj_token`）
- 纯文本：`GET /open-apis/docx/v1/documents/:id/raw_content`（5 QPS 特殊频控，超限 99991400 指数退避）
- 落盘复用现有 `convertBlocksToMarkdown`（converter.ts），与文章管线同构

### 2.3 增量判断
- 不用事件订阅（回调 URL/长连接均不适合 GH Actions 短生命周期）
- 每轮拉全树节点列表，`obj_edit_time` 与 R2 缓存高水位比对——节点列表是唯一数据源，判断侧/写入侧天然同口径（符合 .trellis/spec/workers/feishu-sync-incremental.md 的口径一致契约）

## 3. 向量检索选型

### 3.1 Embedding：智谱 embedding-3
- 用户已有 bigmodel/GLM 账号；约 ¥0.5/百万 token（以开放平台定价页为准）
- MRL 支持自定义输出维度（256/512/1024/2048），**取 512 维**平衡精度与 Vectorize 免费额度
- 端点（以官方文档为准）：`POST https://open.bigmodel.cn/api/paas/v4/embeddings`，body `{model, input: string[], dimensions}`，Bearer 鉴权

### 3.2 向量库：Cloudflare Vectorize
- 免费层：500 万存储维度 / 每月 3000 万查询维度 / 100 index（512 维 ≈ 存 ~9.7k 向量、月 ~5.8 万次查询）
- 付费层：查询维度前 5000 万/月免费，超出 $0.01/百万
- 创建：`wrangler vectorize create lizizai-wiki --dimensions 512 --metric cosine`
- Workers 内用 binding 查询/插入；Workers 外有 REST API（如需 Actions 直插——本设计不采用，见 design.md 3.4）

## 4. 站点现状锚点

- 同步器：`workers/feishu-blog-sync/src/sync.ts`（performSync 主流程）、`src/feishu.ts`（FeishuClient：tenant token/listFiles/getDocumentBlocks/download*）、`src/cli.ts`（--force/--only 入口）、`.github/workflows/feishu-sync.yml`（每日 UTC 01:00）
- Worker 只读端点：`src/index.ts`，`/health` `/status` `/debug/feishu`（SYNC_TOKEN 保护），R2 binding `R2`，域名 sync.lizizai.xyz
- R2 布局：`blog-data/articles.json` + `blog-data/articles/{cat}/{slug}/…`，公共域 cdn.lizizai.xyz
- 前端：文章页 `app/[locale]/article/[slug]/page.tsx`（SSG + renderMarkdown）；搜索 `components/ui-v2/SearchDialogV2.tsx` + Pagefind
- 同步应用 `cli_a951d50564f89bb5`（vars 明文 app_id；secret 在 wrangler/GH）

## 5. 风险与未知（实现期验证）

- Vectorize 单次 upsert/查询的向量数上限与 REST 限速——以 CF 文档为准（本设计 binding 路径受影响面小）
- 智谱 embedding-3 的 input 批量上限与单条长度上限——实现时实测，分块按 ~500 字中文保守取值
- Vectorize metadata 每向量大小上限未知 → chunk 原文不放 metadata，放 R2
- wiki 含非 docx 节点（sheet/bitable/文件）：MVP 只索引 docx，其余仅出现在导航树

## 6. Phase 0 执行结果（2026-12-20 全部完成并实测）

- `wiki:wiki:readonly` 已开通（应用+用户身份），随版本 0.0.4 发布（免审自动过）
- 应用补加了**机器人能力**，随版本 0.0.5 发布——这是必要步骤：无机器人能力的应用不进知识库成员选择器
- 机器人「李自在Blog」已加为空间**管理员**（「李自在 blog」是别的应用的机器人，误加已移除）
- ⚠️ wiki 成员 API 不支持 appid（CLI `--member-type=appid` 返回 131005），必须走空间设置 UI
- **space_id = `7627807590889556928`**（内容博客，team/private）——wrangler vars 用这个值
- 验证：api-explorer 以 tenant token 调 `GET /wiki/v2/spaces/7627807590889556928/nodes` → **200**；空间当前 1 个顶层节点（首页 docx, node_token=ZETOwI9ZsiLRyhkuQUHcph43nxc, obj_token=Cycodet9foWsScxHOKMcZVm6nVg）
- lark-cli user token（李岩）已就绪，含 wiki:space:read / wiki:node:read / wiki:member:* 等 scope
- 租户 web 域名：ilibgnff7f.feishu.cn
- 待办：CF Vectorize index（现有 CF token 缺 Vectorize 权限）+ 智谱 API Key（用户创建）

## 7. 选型变更（2026-12-20 用户确认）：智谱 → Cloudflare Workers AI

- 嵌入模型：`@cf/baai/bge-m3`，输出 **1024 维**（不支持 MRL 截断）；Worker 内 `env.AI.run("@cf/baai/bge-m3", { text: [...] })`，无外部 API key
- Vectorize 索引已建：`lizizai-wiki`，**1024 维 / cosine**（`wrangler vectorize list` 已验证）
- 免费额度：Workers AI 10,000 Neurons/天；bge-m3 约 1,070 Neurons/百万输入 token → 每天可 embed ~900 万 token；单篇 2000 字文档 <1 Neuron
- 备胎：bge-small-zh-v1.5（512 维中文专用）在同一平台；外部备胎 SiliconFlow bge-m3 免费档
- 智谱 embedding-3 方案作废（备查：¥0.5/百万 token）；`ZHIPU_API_KEY` 不再需要
- wrangler.toml 需要：`[ai] binding = "AI"` + `[vectorize] binding = "VECTORIZE" index_name = "lizizai-wiki"`

## 8. Phase 2 线上实测结论（2026-12-20）

- **AC4 达成**：/debug/wiki 三数一致 indexNodes=1 / chunkTotal=5 / vectorCount=5（首页 docx 切 5 块）
- Vectorize binding describe() 实际返回 `{dimensions, vectorCount, processedUpToDatetime, processedUpToMutation}`——字段名是 **vectorCount**（vectorsCount 为 undefined）
- embed 批量 64、upsert 500 线上实测通过（5 向量场景，更大批量待量级上来后再验）
- workflow reindex 接线实测通过：同步 → delta 落盘 → curl reindex → `{"ok":true,"upserts":1,"deletes":0,"vectors":5}`
- wrangler deploy 需带 `CLOUDFLARE_ACCOUNT_ID` env（新 token 缺 /memberships 权限）
