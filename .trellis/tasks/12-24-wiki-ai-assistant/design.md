# 技术设计：知识检索页 AI 问答助手（轻量 Agent / RAG）——修订版

契约基础：`.trellis/spec/workers/wiki-search-vectorize.md`。修订记录：2026-12-25 范围升级（多轮会话 + 工具调用 agent + 提供商故障转移链）与平台调研（`research-free-llm-platforms.md`）。

## 1. 架构与数据流

```
浏览器（会话持有者：messages[] 仅存于内存，刷新即重置）
  │ POST /wiki/ask  {question, history:[{role,content}...]}   ← history 由客户端携带
  ▼
worker /wiki/ask（公开 + CORS + 限流 5/min/IP + 问题 ≤200 字符 + 历史裁剪）
  │ 1. 历史裁剪：保留最近 ≤6 条消息且总字数 ≤3000（超限丢最旧）
  │ 2. 轻量 agent 循环（≤2 轮）：
  │    LLM(messages + tools:[site_search]) ──tool_call──▶ site_search(改写后的 query)
  │        ▲                                              │ 检索结果（top 6 块）
  │        └──────────────────────────────────────────────┘
  │ 3. 最终回答：SSE 流式（协议见 §3）
  ▼
浏览器：回答打字机渲染 + 「正在检索：…」工具过程可见 + 引用来源卡片
```

- 每次请求 subrequest：历史无 R2 读；检索 ~5 + LLM 调用（每轮 1，agent ≤2 轮 = 2）+ SSE ≈ **<10** ✓
- **服务端零会话状态**：worker 不存任何对话数据（无 KV/D1），历史全靠客户端回传——「不存储对话历史」由架构保证
- tool_call 的检索结果**不进历史**（客户端只存 role/content 摘要），服务端当轮内使用后即弃

## 2. Agent 框架选型：**Vercel AI SDK（`ai` v5+）**（2026-12-25 修订：应用户要求必须有框架）

**选型结论**：采用 **Vercel AI SDK** 作为 Agent 框架——TS 原生、edge 兼容（官方确认可在 Cloudflare Workers 运行）、TS agent 框架中最轻量（LangGraph 偏重且不适合边缘；Mastra 底层基于 AI SDK 但附带 memory/workflows 我们不需要且与「不存储对话历史」冲突）。

**框架职责（替换原手写循环的全部对应物）**：
| 职责 | AI SDK 能力 |
|---|---|
| Agent 循环（工具调用 ≤N 步） | `streamText({ tools, stopWhen: stepCountIs(3) })` ——SDK 自动执行工具并把结果回喂模型（v5 用 stopWhen，取代旧 maxSteps） |
| 工具定义 | `tool({ description, inputSchema (zod), execute })` |
| 流式输出 | `textStream` / `fullStream`（原生 SSE 友好） |
| 多轮上下文 | `messages` 直接传入（客户端携带，服务端仍零存储） |
| 前端流式 UI | `@ai-sdk/react` 的 `useChat`（消息列表/流式/工具调用部件渲染全部托管） |
| 提供商 | `createOpenAICompatible`（SiliconFlow/Zhipu）+ `workers-ai` provider（兜底）——**failover 链保留**，薄包装按序尝试三家 |

**新增依赖**：`ai`、`@ai-sdk/react`、`@ai-sdk/openai-compatible`、`workers-ai`（provider）、`zod`（工具 schema）——「必须有框架」约束下的合理依赖面；LangChain.js/Mastra 不选（重/边缘兼容弱/Mastra 与需求重叠且更重）。

**failover 适配**：AI SDK 无内置多提供商 failover——保留自研薄包装（按链序对 `streamText` 逐 provider 尝试，失败切下一家 + last-known-good 粘性），约 30 行。

**协议变化**：自定义 meta/tool/delta/done SSE 协议 → AI SDK **data-stream 协议**（`useChat` 原生消费；来源与检索过程经 data parts 发送）。前端从手写 SSE 解析改为 `useChat`，代码量净减。

**旧方案存档**：无框架手写循环（含逐 provider failover 包装 + 自定义 SSE）作为被否决备选记录在 git 历史（本文件上一版本）。

## 2.5 部署拓扑：Agent 端点部署在 **Cloudflare Worker**（与向量检索同部署单元）

**既定拓扑**（向量检索 /wiki/search 的现行部署形式，/wiki/ask 沿用）：

```
浏览器
  ├─ 页面（含 /wiki 知识检索页）──── Vercel（Next.js，lizizai.xyz）
  └─ 检索/问答 API ──────────────── Cloudflare Worker「feishu-blog-sync」（sync.lizizai.xyz）
                                       ├─ R2 binding（chunks/语料读取）
                                       ├─ Vectorize binding（向量检索）← 仅 Workers 运行时可绑
                                       ├─ AI binding（Workers AI 兜底）← 同上
                                       └─ secrets（SYNC_TOKEN / SILICONFLOW_API_KEY / ZHIPU_API_KEY）
内容同步线 ────────────────────────── GitHub Actions（每日定时，与部署解耦）
```

**/wiki/ask 必须部署在 Worker 而非 Vercel 的硬理由**：
1. **agent 工具 site_search 的执行需要 Vectorize/AI binding**——只有 Workers 运行时可访问；放 Vercel 就得 fetch 回 worker（多一跳 + 双平台凭证分散）
2. **LLM Keys 收敛在 worker secrets**（与 SYNC_TOKEN 同处），不在 Vercel env 第二处管理
3. 限流/CORS/降级模式在 worker 已验证，直接复用
4. AI SDK 官方支持 Workers 运行时（框架无部署冲突）

**流量路径**：浏览器直连 `sync.lizizai.xyz/wiki/ask`（CORS 白名单已覆盖生产域），SSE 流式回传；LLM 出站调用（智谱/SiliconFlow）自 CF 海外边缘节点发出，国内用户无墙问题。

**部署动作**：`wrangler deploy`（主会话，带 CLOUDFLARE_ACCOUNT_ID env）——Agent 与向量检索同版本同次上线；Vercel 仅在前端提交时自动部署，两者独立互不阻塞。

## 3. 提供商故障转移链（R2 核心）

```
PROVIDERS = [
  { id:'siliconflow', baseURL:'https://api.siliconflow.cn/v1', model:'Qwen/Qwen3-8B',  keyFrom:'SILICONFLOW_API_KEY' },
  { id:'zhipu',       baseURL:'https://open.bigmodel.cn/api/paas/v4', model:'glm-4.7-flash', keyFrom:'ZHIPU_API_KEY' },
  { id:'workers-ai',  binding(env.AI), model:'@cf/meta/llama-3.3-70b-instruct-fp8-fast' },   // 零 Key 兜底
]
```

- 三家对话接口统一走 **OpenAI-compatible** 形态（SiliconFlow/智谱原生兼容；Workers AI 由 adapter 转换其 `messages` 输入 + 流式输出）
- **failover 规则**：按序尝试 → 超时（LLM 首 token >20s）/5xx/429 → 切下一家 → 全链失败 → 降级纯检索模式（`aiEnabled:false` + 检索结果 JSON）
- **last-known-good**：isolate 内存记录上次成功的 provider 下标，下次请求从它开始（软粘性，重启重置）
- 全部 OpenAI-compatible 意味着**工具调用（function calling）协议统一**：`tools:[{type:'function', function:{name:'site_search',...}}]`；Workers AI adapter 对 tools 支持有限 → 兜底线不传 tools（直接检索后回答的退化路径）
- Key 缺失的 provider 直接跳过——**任何一把 Key 到位即可用，全缺 = 纯检索降级模式**（部署不阻塞）

## 4. 流式协议（`POST /wiki/ask`）——AI SDK data-stream 协议

- 响应为 AI SDK 标准 **data-stream** 流（`streamText().toUIMessageStreamResponse()`），前端 `useChat` 原生消费——不再手写 SSE 事件解析
- 检索完成即发来源：经 streamText 的 data parts（`createUIMessageStream` + `writer.write({type:'data', ...})`）——来源先于正文可见
- agent 工具调用过程：tool-call parts 由 SDK 自动承载（前端渲染「正在检索：{query}」）
- 降级模式（全链失败或无任何 Key）：非流式 JSON `{aiEnabled:false, results:[检索结果]}`——前端回退纯检索列表

## 5. 上下文裁剪（R1 的预算规则）

- 历史裁剪：最近 ≤6 条消息且总字数 ≤3000，超限从最旧丢弃
- 检索上下文：top 6 块 × ≤500 字 ≈ ≤3000 字进 prompt
- max_tokens 1024；问题 ≤200 字符

## 6. 成本与滥用防护（不变项沿用）

| 护栏 | 值 |
|---|---|
| per-IP 限流 | 5 次/分钟（独立桶） |
| 问题长度 | ≤200 字符 |
| 上下文预算 | 历史 ≤3000 字 + 资料 ≤3000 字 |
| max_tokens | 1024 |
| 每日全局软上限 | 300 次 ask/天/isolate（三家免费额度叠加下安全） |

## 7. 前端（R5）

- `WikiSearchView` → 会话视图：`@ai-sdk/react` 的 **`useChat`** 托管——消息列表（用户/AI 气泡）、输入发送、流式渲染、工具调用部件、新会话按钮（reset）
- 引用来源卡片：回答下方网格（[n] 编号、type 徽标、title、◎ chunkHeading、点击跳 url）——来源经 data parts 到达前端
- 降级：aiEnabled:false → 回退纯检索列表交互 + 提示
- 「正在检索：{query}」过程行：agent 工具调用透明化（用户看到 AI 在查什么）

## 8. 兼容 / 回滚

- `/wiki/search` 端点零改动；`/wiki/ask` 纯新增
- 回滚：前端回退提交即可；worker 端点保留（有限流兜底）
- Key 轮换：`wrangler secret put` 一步

## 9. 权衡记录

| 决策 | 备选 | 理由 |
|---|---|---|
| **Vercel AI SDK 作 Agent 框架** | 无框架手写 / LangChain.js / Mastra / Cloudflare Agents | 用户要求必须有框架；AI SDK 是 TS 框架中最轻量且 edge 兼容（官方确认 Workers 可用）；agent 循环/工具/流式/前端 UI 全托管；LangGraph 太重不适配边缘；Mastra 附带 memory 与「不存历史」冲突；Cloudflare Agents 依赖 Durable Objects（无状态需求下多余） |
| 提供商故障转移链 | 单选某个免费平台 | 用户实测 glm-4-flash 常失败；免费平台各有配额风险，failover 是可靠性问题的结构性解法 |
| 客户端携带历史 | 服务端 KV 存会话 | 「不存储对话历史」硬需求；无状态 worker 最简；代价：每请求多传上下文（≤3000 字，可接受） |
| 工具循环 ≤2 轮（stopWhen stepCountIs(3)） | 不限制 | 防失控成本；RAG 场景 1 次改写检索 + 1 次回答足够 |
| Workers AI 作末位兜底 | 只用外部平台 | 零 Key 可用性保证；中文弱但聊胜于无（或直接降级检索） |
| function calling 统一 OpenAI 形态 | 自定义协议 | SiliconFlow/智谱原生兼容，一套代码三家通吃 |

## 10. 风险与验证点

- 免费层限流突发（三家叠加日额度）→ failover 链 + 每日软上限 + 降级模式三层兜底；Phase 3 实测对账
- Workers AI 兜底线的 tools 支持缺失 → 检测 provider==workers-ai 时不传 tools，改为「先检索后回答」固定管线
- 智谱 glm-4.7-flash 可用性未验证 → 用户确认或 SiliconFlow 作绝对主力
- SSE 断连（用户中途关闭）→ Workers 连接断开即终止，无残留成本；前端已收内容保留
