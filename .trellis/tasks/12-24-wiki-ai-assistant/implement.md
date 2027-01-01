# 执行计划：知识检索页 AI 问答助手（轻量 Agent / RAG）——修订版

阶段硬顺序：Phase 0（用户 Keys）可与 Phase 1 并行 → 1（worker：failover 链 + agent 循环 + SSE）→ 2（前端会话 UI）→ 3（部署+真实验收+收尾）。
契约基础：`.trellis/spec/workers/wiki-search-vectorize.md`（检索链路沿用，wiki-search.ts 检索段抽取零行为变化）。

## Phase 0 用户前置（一次性，可与 Phase 1 并行）

- [x] 用户：注册硅基流动（实名）→ 建 API Key；确认智谱 glm-4.7-flash 可用 —— 2026-12-25 的 Key 是国际站账号的（余额不足、对话一律 402）；**2026-12-26 用户换成国内站 Key**，`~/.zshrc` 里变量名不变（`SILICONFLOWE_API_TOKEN`）
- [x] 用户：两把 Key 交主会话（或写 ~/.zshrc：`SILICONFLOW_API_KEY` / `ZHIPU_API_KEY`）—— `~/.zshrc` 里实际变量名是 `SILICONFLOWE_API_TOKEN` / `ZHIPU_API_TOKEN`
- [x] 主会话：`wrangler secret put SILICONFLOW_API_KEY` / `ZHIPU_API_KEY`
- [x] （2027-01-01）链首换成 DeepSeek 官方：Key 在 `~/.zshrc` 的 `DEEPSEEK_API_KEY` → 主会话配 worker secret `DEEPSEEK_API_KEY`；`SILICONFLOW_API_KEY` 不再使用（见 Phase 1「链首切到 DeepSeek 官方」）
- 兜底：全缺 Key 时端点降级纯检索模式，前端照常可用

## Phase 1 worker 问答端点（R1/R2/R3/R4/R6）

- [x] **新增依赖（worker）**：`ai`（v5+）、`@ai-sdk/openai-compatible`、`workers-ai`（provider）、`zod` —— Agent 框架 = Vercel AI SDK（design §2）—— 实装 `ai@^7.1.18` / `@ai-sdk/openai-compatible@^3.0.110` / `zod@^4.6.7`（装到的版本 7.1.18 / 3.0.111 / 4.6.7）；provider 包实名 `workers-ai-provider@^4.0.1`（`workers-ai` 已是空壳），见 design §4.1.8
- [x] 新增 `src/llm-providers.ts`：provider 链配置（SiliconFlow/智谱 = `createOpenAICompatible`；兜底 = workers-ai provider）+ failover 薄包装（按序对 `streamText` 尝试 + last-known-good 粘性 + 全链失败返回 null → 降级）—— 判定核心是「首个内容事件看门狗」`openStreamAttempt`（Response 创建前完成切换）
- [x] 新增 `src/wiki-ask.ts`：`handleWikiAsk(request, env)`——
  - 校验/限流（5/min/IP 独立桶 + 每日 300 软计数）
  - 历史裁剪（≤6 条 ≤3000 字）→ 转 AI SDK `ModelMessage[]`
  - agent：`streamText({ model: failoverModel(env), messages, tools: { site_search: tool({ inputSchema: z.object({query: z.string()}), execute: 检索 }) }, stopWhen: stepCountIs(3), maxOutputTokens: 1024 })`
  - 来源经 data parts 先行发送（检索完成即发）；响应 `toUIMessageStreamResponse()`（AI SDK data-stream 协议，前端 useChat 原生消费）—— ai@7 无 `pipeUIMessageStreamTo`，实际用 `createUIMessageStreamResponse`，见 design §4.1.8
  - 降级分支：failover 全链失败 → JSON `{aiEnabled:false, results:[检索结果]}`
- [x] `src/wiki-search.ts`：抽出检索段为导出函数 `searchSite(env, query, lang): Promise<SearchHit[]>`（**行为零变化**，/wiki/search 与 agent 工具共用）—— 内核返回 `SiteHit[]`（已解析命中 + 原始块文本）；/wiki/search 39 个场景快照重构前后逐字节一致
- [x] `src/index.ts`：加 `POST /wiki/ask` 路由（CORS/OPTIONS 同现有）
- [x] `wrangler.toml`：注释标注新 secrets（SILICONFLOW_API_KEY / ZHIPU_API_KEY，主会话配置）
- [x] 单测 `src/__tests__/wiki-ask.test.ts`：failover 顺序与粘性、尖峰/超时切换、agent 循环（mock model 的 tool_call → 检索 → 回答）、历史裁剪、data-stream 事件、限流、降级分支
- [x] 验证门：全套 tsx 绿（含既有回归）+ 定向 tsc + dry-run —— worker 目录无 tsconfig，tsc 用树外定向配置（strict；本次触碰文件 0 错误；`converter.ts` / `feishu.ts` 有 2 个与本次无关的存量错误）
- [x] 修复（2026-12-26，Phase 2 冒烟抓到的线上缺陷）：最后一步禁用工具后，模型把 `<tool_call>…</tool_call>` 当正文写出来、流正常收尾 —— ① 最后一步系统提示追加「检索已结束、直接作答」（`tool_choice: none` 时 tools 仍在请求里）+ 提示词写明检索预算；② `ToolCallLeakFilter` 流式过滤标记，命中即整段作废 → 作答步恢复；③ text part 开头 32 字符暂扣、`text-start` 等有正文才下发、纯空白段不下发。单测 361 → 397 断言；已部署 `4b2dd0e9`（回滚目标 `671cbd04`），线上 9 个请求全部干净、`/wiki/search` 仅 score ±0.0001 抖动；design §4.1.3 / §4.1.8 #31–32、spec §10 已同步
- [x] 硅基流动换国内站（2026-12-26，用户指令）：`baseURL` → `https://api.siliconflow.cn/v1`；国内站实测 `enable_thinking:false` 与 `tool_choice` 的 required / none 均生效（流式同样）。**幻觉防线提示词写硬**：免费的 `Qwen/Qwen3-8B` 在真实检索数据上对站外提问 12 次有 4 次用站外知识作答（编程题 3/3），写硬后站外 12/12 拒答、站内 6/6 仍作答，智谱无副作用（design §4.1.8 #34）。单测 397 → 405；secret 已换成国内站 Key，已部署 `4c802963`（回滚目标 `4b2dd0e9`）。其它免费模型对照与线上 429 的结论见 #33 / #35
- [x] 换付费模型调研（2026-12-27，用户指令「看下官方价格，哪个便宜用哪个」）—— **结论：换模型无效，线上未动**（当前仍是 `4c802963` + 免费 `Qwen/Qwen3-8B`）。官方价格页 68 个对话模型，最便宜的两个约 ¥0.004/问：`Pro/Qwen/Qwen2.5-7B-Instruct`（0.35 / 0.35）守不住幻觉防线（快速排序题照样给代码），出局；`XingChenAGI/Xing4.1-Preview`（0.30 / 1.20）质量最好（真实数据 11 问每问检索 2 次、带日期与 `[n]` 引用，站外 12/12 拒答）。但边缘对照实验（账号静默 45 秒后，边缘与本机同时打同一模型）显示付费模型与免费模型一样从 Workers 出口 429（边缘 1/16，本机 16/16）；根因是 Worker 访问 Cloudflare 后面的站点时共用平台伪 IP `2a06:98c0:3600::103`，硅基流动按来源 IP 限 RPM（design §4.1.8 #36、spec §10 Warning）。链首去向（Cloudflare 之外的转发层 / 智谱提到链首 / 维持现状）待用户决定；本次探测与评测花费估算不到 ¥0.1。转发层的前提已验证：临时 Vercel 探测项目（不存密钥，测完已删）经 Node / Edge 运行时调硅基流动 24/24 通过
- [x] 链首切到 DeepSeek 官方（2027-01-01，用户指令「全帮我切换成 DeepSeek 的 API」）：`KEYED_PROVIDERS[0]` → `{ id: 'deepseek', baseURL: 'https://api.deepseek.com', model: 'deepseek-flash', apiKeyEnv: 'DEEPSEEK_API_KEY', extraBody: { thinking: { type: 'disabled' } } }`，硅基流动从链里移除；Env 类型与 `wrangler.toml` 注释同步；单测迁移到 DeepSeek。切换前的验证（主会话）：Key 可用、余额 ¥21.17；关思考 / `tool_choice` 的 required·none / 流式全过；从 Cloudflare 网络 12/12 通；真实检索数据 11 问全部合格，站外题 3 轮 12/12 守住（design §4.1.8 #37）。**已上线**：实现 + 检查两个子代理完成（单测 405 → 424，8 套件全绿，定向 strict tsc 0 错误，dry-run 通过，10 项变异测试全部被抓住）→ 真实配置复测合格 → secret `DEEPSEEK_API_KEY` 写入 → 部署版本 `0cd0cfa2` → 线上 6 个请求全部 `provider=deepseek ok`、无失败与切换（总耗时 1.7–5.5s、CPU 147–718ms），浏览器实测带引用的长回答 → 删除 `SILICONFLOW_API_KEY`（当前版本 `64de1615`；回滚目标 `4c802963`）

## Phase 2 前端会话 UI（R5，AC4）

- [x] **新增前端依赖**：`@ai-sdk/react`（useChat）—— 主会话预装 `@ai-sdk/react@4.0.214`，Phase 2 未再装依赖
- [x] `WikiSearchView.tsx` 改造为会话视图：`useChat({ api })` 托管消息列表/流式渲染/状态；输入发送 + 新会话按钮（reset）；「正在检索：{query}」工具调用部件；引用来源卡片网格（data parts 到达的 [n] 对应 + type 徽标 + ◎ chunkHeading + 跳转）—— v4 的 `api`/`fetch` 挂在 transport 上而非 `useChat` 参数，且 `ai` 从仓库根解析不到，故 `wiki-ask/transport.ts` 自定义 ChatTransport（请求 / SSE 解码 / 降级分流 / 非 2xx 抛错带 code）；视图拆到 `components/search/wiki-ask/`（会话、输入区、回答正文、检索过程行、来源、降级、状态）；来源卡片做成与检索结果同款的列表行而非网格（延续既有结果条目的视觉语言）；输入法组合中 Enter 不发送、上限 200 字符；流截断守卫（流结束却没见到 `finish` / `error` 收尾 → 补一个 error chunk 进 error 态，SDK 默认会把半截回答当成完整回答）；回放测试 `wiki-ask/__tests__/transport.test.ts` 驱动真实 `Chat` 状态机，90 条断言（含站内链接判定 `site-path.ts`：`/\evil.com` 这类会被浏览器解析到外站的写法必须判为外链）
- [x] 降级分支：aiEnabled:false → 回退纯检索列表 + 提示 —— `application/json` 响应不进 SSE 解析器，包成一条合成流（`start` → `data-wiki-degraded` → `finish`），降级结果作为 data part 落在 useChat 消息里
- [x] messages zh/en：会话文案（提问占位/发送/新会话/思考中/正在检索/引用来源）—— `wiki` 命名空间 31 个键，zh/en 键集一致（另含 `subtitle` 改为体现 AI 问答、检索完成到正文开始之间的「正在生成回答」、流级错误各错误码文案、字数统计）
- [x] 验证门：build + lint + 截图验收 —— 主会话复验（2026-12-26）：`pnpm build` 退出码 0、`tsc --noEmit` 0 错误、eslint 0 报错、transport 回放 90 断言、zh/en 键集一致（各 38 键）；全范围 `trellis-check`（提交前最后一轮）结论「可以提交、无阻塞问题」，修复 1 处站内链接判定缺口（低严重级）、订正 1 处 worker 注释；生产模式（`pnpm start --port 3021`，`cover.localhost`）内置浏览器截图验过：空态、思考中、正在检索、完成（agent 路径带「已检索 N 条」过程行 / Workers AI 兜底路径只有来源卡片）、多轮追问、正文引用点击跳转并高亮、降级（en）、流级错误（en）、重试不重复提问、新会话回到空态、390px 手机宽度。验收中发现并修复了 worker 侧的 `<tool_call>` 标记泄漏（见 Phase 1 末条）

## Phase 3 部署 + 真实验收 + 收尾

- [x] 提交（2026-12-29，用户确认提交计划）：`3e3d610` worker / `2922059` 前端 / `0f3937d` 文档与 spec，三个提交在 `main` 上（2027-01-01 已 push）；当时线上 worker 版本是 `4c802963`（同日稍后切到 DeepSeek，见 Phase 1「链首切到 DeepSeek 官方」；这一轮改动的提交计划另列）
- [x] push（2027-01-01，用户指令「请帮我 push」）：`80c205a..0f3937d main -> main`；Vercel 生产部署 `ikd1atfd0` Ready（构建 3 分钟）。线上验证：`/wiki` 与 `/en/wiki` 是新的会话版式；浏览器里实测提问「addyosmani/agent-skills 提供了哪些内容？」约 18s 答完，带 6 条引用来源与 `[n]` 引用按钮。GitHub Actions 没有随 push 触发的流程
- [x] 真实验收（AC 对账，2026-12-26 于版本 `4b2dd0e9`）：
  - [x] 事实问答：「11 月的日报提到过哪些融资？」→ [n] 引用 + 来源跳转 —— 修复前后各 9 个请求全部带引用、来源链接指向 `/{lang}/article/…`；浏览器里点引用能滚到来源并高亮
  - [x] 跨文档综合：「最近关于 AI Agent 的观点有哪些？」→ 两次检索后第三步直接作答（636 字，单正文段）
  - [x] 追问：同会话第二问利用上文（浏览器实测：「上面第二点里的 addyosmani/agent-skills…」→ 检索词带了上文）
  - [x] 幻觉防线：「网站怎么部署到阿里云？」→ 明确「未在站内内容中找到」
  - [x] failover：硅基流动 402 → `glm-4.7-flash` 429 → `glm-4.5-flash` 接上（`wrangler tail` 可见）；两家智谱各 20s 超时 → Workers AI 兜底答上（浏览器实测 45s）；2026-12-26 换国内站后：硅基流动免费池 429（共享出口 IP 被占，约六成请求）→ 智谱接上，线上 5 个请求里 2 次自动切换、1 次硅基流动 1.9s 答出（2026-12-27 查明根因：Worker 访问 Cloudflare 后面的站点共用伪 IP `2a06:98c0:3600::103`，付费模型同样被限，见 Phase 1 末条）
  - [ ] 限流实测（连发 6 次 → 第 6 次友好提示）—— **不通过**：isolate 内存桶在多 isolate 下无效（同 IP 并发 9 个全部 200），错误态 UI 已另行验证；是否上边缘限流待用户决定
- [x] 凭证审计：Key 只在 worker secrets（2027-01-01 起：`DEEPSEEK_API_KEY` / `ZHIPU_API_KEY`；此前的 `SILICONFLOW_API_KEY` 不再使用），改动文件里没有任何密钥值
- [ ] 额度对账 —— DeepSeek（付费）：`GET https://api.deepseek.com/user/balance` 可读到余额（2027-01-01 ¥21.17），余额就是费用硬上限；智谱两个 flash 模型与 Workers AI 的后台用量页用现有最小权限 Token 查不到，需用户在各自控制台看；单请求 CPU 实测 35–948ms
- [x] spec 增补（`.trellis/spec/workers/wiki-search-vectorize.md` §10：data-stream 协议 / failover / agent 循环 / 作答步恢复 / 工具调用标记过滤）
- [ ] 任务归档（/finish-work）—— 链首去向已于 2027-01-01 定为 DeepSeek 官方并上线；只剩真限流方案（Cloudflare Rate Limiting rule / Workers Rate Limiting binding / Durable Object）待用户决定。归档前先提交这一轮改动

## 验证命令

```bash
cd workers/feishu-blog-sync
npx tsx src/__tests__/wiki-ask.test.ts
npx tsx src/__tests__/wiki-search.test.ts && npx tsx src/__tests__/wiki-vector.test.ts && npx tsx src/__tests__/article-vector.test.ts && npx tsx src/__tests__/wiki-sync.test.ts && npx tsx src/__tests__/sync-incremental.test.ts && npx tsx src/__tests__/sync.test.ts
npx wrangler deploy --dry-run
# 前端
npm run build && npm run lint
# 线上验收
curl -N -X POST https://sync.lizizai.xyz/wiki/ask -H "Content-Type: application/json" -d '{"messages":[{"role":"user","content":"…"}]}'
```

## 高风险文件

- `src/wiki-search.ts` —— 检索段抽取**只移不改行为**（SearchDialog「全站语义」分组依赖）
- `src/index.ts` —— 只加路由
- SearchDialog 分组 —— 零变化（硬约束沿用）
