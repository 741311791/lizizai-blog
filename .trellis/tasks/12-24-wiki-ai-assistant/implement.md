# 执行计划：知识检索页 AI 问答助手（轻量 Agent / RAG）——修订版

阶段硬顺序：Phase 0（用户 Keys）可与 Phase 1 并行 → 1（worker：failover 链 + agent 循环 + SSE）→ 2（前端会话 UI）→ 3（部署+真实验收+收尾）。
契约基础：`.trellis/spec/workers/wiki-search-vectorize.md`（检索链路沿用，wiki-search.ts 检索段抽取零行为变化）。

## Phase 0 用户前置（一次性，可与 Phase 1 并行）

- [ ] 用户：注册硅基流动（实名）→ 建 API Key；确认智谱 glm-4.7-flash 可用
- [ ] 用户：两把 Key 交主会话（或写 ~/.zshrc：`SILICONFLOW_API_KEY` / `ZHIPU_API_KEY`）
- [ ] 主会话：`wrangler secret put SILICONFLOW_API_KEY` / `ZHIPU_API_KEY`
- 兜底：全缺 Key 时端点降级纯检索模式，前端照常可用

## Phase 1 worker 问答端点（R1/R2/R3/R4/R6）

- [ ] **新增依赖（worker）**：`ai`（v5+）、`@ai-sdk/openai-compatible`、`workers-ai`（provider）、`zod` —— Agent 框架 = Vercel AI SDK（design §2）
- [ ] 新增 `src/llm-providers.ts`：provider 链配置（SiliconFlow/智谱 = `createOpenAICompatible`；兜底 = workers-ai provider）+ failover 薄包装（按序对 `streamText` 尝试 + last-known-good 粘性 + 全链失败返回 null → 降级）
- [ ] 新增 `src/wiki-ask.ts`：`handleWikiAsk(request, env)`——
  - 校验/限流（5/min/IP 独立桶 + 每日 300 软计数）
  - 历史裁剪（≤6 条 ≤3000 字）→ 转 AI SDK `ModelMessage[]`
  - agent：`streamText({ model: failoverModel(env), messages, tools: { site_search: tool({ inputSchema: z.object({query: z.string()}), execute: 检索 }) }, stopWhen: stepCountIs(3), maxOutputTokens: 1024 })`
  - 来源经 data parts 先行发送（检索完成即发）；响应 `toUIMessageStreamResponse()`（AI SDK data-stream 协议，前端 useChat 原生消费）
  - 降级分支：failover 全链失败 → JSON `{aiEnabled:false, results:[检索结果]}`
- [ ] `src/wiki-search.ts`：抽出检索段为导出函数 `searchSite(env, query, lang): Promise<SearchHit[]>`（**行为零变化**，/wiki/search 与 agent 工具共用）
- [ ] `src/index.ts`：加 `POST /wiki/ask` 路由（CORS/OPTIONS 同现有）
- [ ] `wrangler.toml`：注释标注新 secrets（SILICONFLOW_API_KEY / ZHIPU_API_KEY，主会话配置）
- [ ] 单测 `src/__tests__/wiki-ask.test.ts`：failover 顺序与粘性、尖峰/超时切换、agent 循环（mock model 的 tool_call → 检索 → 回答）、历史裁剪、data-stream 事件、限流、降级分支
- [ ] 验证门：全套 tsx 绿（含既有回归）+ 定向 tsc + dry-run

## Phase 2 前端会话 UI（R5，AC4）

- [ ] **新增前端依赖**：`@ai-sdk/react`（useChat）
- [ ] `WikiSearchView.tsx` 改造为会话视图：`useChat({ api })` 托管消息列表/流式渲染/状态；输入发送 + 新会话按钮（reset）；「正在检索：{query}」工具调用部件；引用来源卡片网格（data parts 到达的 [n] 对应 + type 徽标 + ◎ chunkHeading + 跳转）
- [ ] 降级分支：aiEnabled:false → 回退纯检索列表 + 提示
- [ ] messages zh/en：会话文案（提问占位/发送/新会话/思考中/正在检索/引用来源）
- [ ] 验证门：build + lint + dev 截图三张（流式回答中 / 完成含来源卡片 / 空态）

## Phase 3 部署 + 真实验收 + 收尾

- [ ] 提交 + `wrangler deploy` + push（Vercel）
- [ ] 真实验收（AC 对账）：
  - 事实问答：「11 月的日报提到过哪些融资？」→ [n] 引用 + 来源跳转
  - 跨文档综合：「最近关于 AI Agent 的观点有哪些？」→ 多来源综合（agent 多轮检索）
  - 追问：同会话第二问利用上文
  - 幻觉防线：「网站怎么部署到阿里云？」→ 明确未找到
  - failover 注入：临时撤 SiliconFlow Key → 自动切智谱（日志可见）
  - 限流实测（连发 6 次 → 第 6 次友好提示）
- [ ] 免费额度对账（三家）+ 凭证审计（Keys 只在 worker secrets）
- [ ] spec 增补（AI SDK data-stream 协议/failover/agent 循环契约）
- [ ] AC 终对账 + 任务归档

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
