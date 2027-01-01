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

## 4.1 实现定稿：线上契约（Phase 1，2026-12-25）

> 本节是 Phase 1 的**实现定稿**，Phase 2 前端以本节为准；与上文 §1–§4 冲突处以本节为准（逐条偏差见 4.1.8）。§1–§10 原文未改写。
> 实现位置：`workers/feishu-blog-sync/src/wiki-ask.ts`（端点与编排）、`llm-providers.ts`（provider 链与 failover 判定）、`wiki-search.ts`（共享检索内核 `searchSite`）、`lib/cors.ts` / `lib/token-bucket.ts`。单测 `src/__tests__/wiki-ask.test.ts`（424 断言；判定通过 = 退出码 0 且日志有「通过/失败」汇总行）。
> 标注「未线上验证」的条目只有 mock 证据，Phase 3 需对账。
> **2026-12-25 第二轮修订**（主会话用真实智谱 Key 实测后）：新增「作答步恢复」（4.1.3）、「首步强制调工具」与每步 `tool_choice` 策略（4.1.7）、「思维链不参与判定也不下发」（4.1.3 / 4.1.7）、`Content-Length` 预检（4.1.1 / 4.1.5）、日志形态（4.1.7）；偏差表增 19–23。
> **2026-12-25 检查修订**（trellis-check，补 3 组测试、改 1 处行为）：检索本身失败时不再进入 Workers AI 兜底作答（4.1.5）；`tool-input-error` 不代表流中断（4.1.3 / 4.1.6）；日志表补全（4.1.7）；偏差表增 24–26（运行时依赖、未处理拒绝、每请求 CPU——**三项均已于 2026-12-25 线上验证通过，结论见 #24–26**）。
> **2026-12-25 第三轮修订**（主会话用真实上游实测后，用户已确认）：SiliconFlow 改为**国际站**域名 `api.siliconflow.com`（4.1.7）；链里新增智谱 `glm-4.5-flash`（与 `glm-4.7-flash` 共用一把 Key，4.1.7）；作答步恢复里 **Workers AI 恒为最后一个候选且必选**（4.1.3 / 4.1.7）；偏差表增 27–30。
>
> **2026-12-26 修订**（用户把硅基流动 Key 换成国内站的，要求实测）：SiliconFlow 回到**国内站** `api.siliconflow.cn`（4.1.7、偏差 #27）；幻觉防线的提示词写硬（4.1.3、偏差 #34）；免费模型在 Workers 出口上被按 IP 限 RPM（偏差 #35）。
>
> **2026-12-27 修订**（用户要求换硅基流动付费模型，按官方价格哪个便宜用哪个）：价格与真实数据评测完成，质量最好的是 `XingChenAGI/Xing4.1-Preview`；但实测付费模型在 Workers 出口上**同样**被限流，根因是 Worker 访问 Cloudflare 后面的站点时共用平台伪 IP `2a06:98c0:3600::103`——换模型不解决问题，线上暂不动，去向待用户决定（偏差 #36）。
>
> **2027-01-01 修订**（用户决定把 LLM 全部切到 DeepSeek 官方）：链首换成 `deepseek-flash`、硅基流动从链里移除（4.1.7、偏差 #37）。依据是 #35 / #36 的结论——硅基流动在 Workers 出口被按来源 IP 限流、换付费模型无效——而 DeepSeek 官方接口不在 Cloudflare 后面，从 Cloudflare 网络实测 12/12 通过；价格也不高于硅基流动上的同款。

### 4.1.1 请求

- `POST /wiki/ask?lang=zh|en` —— `lang` 可选，缺省 `zh`；非 `zh`/`en` 的值一律回落 `zh`（不报错）。
- 请求体：JSON **对象**，必须有 `messages`（非空数组）。两种形态都收：
  - **AI SDK UI chat request**（`useChat` 原生发出）：`{ id?, messages: UIMessage[], trigger?, messageId? }`，message = `{ id, role, parts: [...] }`；`id` / `trigger` / `messageId` 被忽略。
  - **简单形态**：`{ "messages": [{ "role": "user", "content": "..." }] }`（`content` 为字符串或 `{type:'text'}` 片段数组）。
- **问题 = 最后一条 `role: 'user'` 消息的文本**（其 `type:'text'` part 用 `\n` 拼接后 trim），长度须在 **2–200 字符**（JS 字符串长度，一个汉字算 1）。
- **history = 该条 user 消息之前的全部消息**，服务端归一化后裁剪，只把文本送给模型：
  - 只留 `user` / `assistant`；`system` 丢弃（系统提示由服务端独占）；无文本的消息跳过；
  - assistant 消息里的工具 part（`type: 'tool-site_search'`）压成一句文本摘要追加在回答后：`（已用站内检索查询：{q1}；{q2}）`；**tool part 的 `output` 一律忽略**（检索结果不回传）；
  - 裁剪：从最新往回取，满 **6 条**或再放一条就超过 **3000 字符**时停止，更旧的全丢。
- 请求体上限 32768 字符（超出 → 413）。读入之前先看 `Content-Length`：声明超过 **131072 字节**（= 32 KiB × 4）直接 413、**不读 body**；阈值取 4 倍是因为中文为主的长会话按字符数合法时 UTF-8 体积可达 3 倍，不能拿 32 KiB 当字节阈值。声明值不可信时（缺失 / 不可解析 / 比实际小）仍以读入后的字符数为准。请求头只需 `Content-Type: application/json`（`useChat` 默认 transport 就只发这个）。

### 4.1.2 CORS

与 `/wiki/search` 共用同一个白名单 helper（`lib/cors.ts`）：`https://lizizai.xyz`、`https://www.lizizai.xyz`，以及 `http://localhost` / `http://cover.localhost` / `http://127.0.0.1`（任意端口）。白名单命中回显 `Access-Control-Allow-Origin`，并带 `Access-Control-Allow-Methods: POST, OPTIONS`、`Access-Control-Allow-Headers: Content-Type`、`Vary: Origin`；非白名单 / 无 Origin 不回 ACAO。`OPTIONS` → 204。不允许 credentials。

### 4.1.3 响应模式（看 `Content-Type` 判别）

| 模式 | 状态 | `Content-Type` | 判别 |
|---|---|---|---|
| **流式回答** | 200 | `text/event-stream` | `application/json` 之外即是流；另带响应头 `x-vercel-ai-ui-message-stream: v1`、`cache-control: no-cache`、`x-accel-buffering: no` |
| **降级纯检索** | 200 | `application/json` | body 含 `aiEnabled: false` |
| **错误** | 4xx/5xx | `application/json` | body 为 `{ error, code }` |

**流式响应 = AI SDK UI message stream**（SSE，每行 `data: {chunk}\n\n`，以 `data: [DONE]` 收尾），`useChat` 原生消费。**provider 切换对客户端不可见**：HTTP 头在「首个内容事件」确认之后才发出，客户端要么收到一气呵成的流，要么收到降级/错误 JSON。副作用：首字节延迟 = 检索 + LLM 首内容的时间（含切换），最坏约 20s × 阶段数；流建立之后的最坏等待另见下文「作答步恢复」（空闲 45s + 恢复 3 次 × 20s）。

chunk 按出现顺序：

| chunk | 说明 |
|---|---|
| `{"type":"start","messageId":"…"}` | 新 assistant 消息 id（整条流**只出现一次**） |
| `{"type":"start-step"}` | 一步开始；多步时反复出现 `start-step … finish-step` |
| `{"type":"tool-input-start","toolCallId","toolName":"site_search"}` | 工具调用开始 |
| `{"type":"tool-input-delta","toolCallId","inputTextDelta"}` | 工具入参的流式增量（可忽略） |
| `{"type":"tool-input-available","toolCallId","toolName":"site_search","input":{"query":"…"}}` | 工具入参就绪 —— **「正在检索：{query}」取这里的 `input.query`** |
| `{"type":"data-wiki-sources","id":"sources","data":[…]}` | 来源快照（见 4.1.4） |
| `{"type":"tool-output-available","toolCallId","output":{"query":"…","hitCount":3}}` | 检索完成；`output` **只有摘要，不含块正文** |
| `{"type":"tool-input-error","toolCallId","toolName","input","errorText"}` | 仅当模型给出的工具入参不合法（或调用了不存在的工具）。**出现它不代表本轮失败**：错误回喂模型后流照常继续（实测第 2 步正常作答、以 `finish` 收尾，也可能接作答步恢复）；`errorText` 是服务端固定文案（与流级错误同一句），前端不要把它当作流级错误展示 |
| `{"type":"text-start","id":"txt-0"}` / `{"type":"text-delta","id":"txt-0","delta":"…"}` / `{"type":"text-end","id":"txt-0"}` | 正文。**agent 第 1 步里的 text 不下发**；**作答步恢复的答案是另一个 text part**（自己的 `text-start … text-end`；id 可能与上一个相同，按 `text-start` 事件区分 part）。正文里**不会出现** `<tool_call>` / `<arg_key>` / `<arg_value>` 标记（服务端过滤，见下方「工具调用标记」）；整段只有空白的 text part 不下发 |
| `reasoning-*` | **永不下发**（worker 侧 `sendReasoning: false`），客户端不会看到思维链 |
| `{"type":"finish","finishReason":"stop"}` → `data: [DONE]` | 正常结束（含恢复成功、兜底文案两种收尾）。以 `error` 收尾的流**没有** `finish` |
| `{"type":"error","errorText":"回答生成中断，请稍后重试。"}` | 提交后失败**且作答步恢复也没答上来**（固定文案；en：`The answer was interrupted. Please try again.`） |

- 在 `useChat` 里，`tool-input-*` / `tool-output-available` 合并为 assistant 消息上的一个 part：`{ type: 'tool-site_search', toolCallId, state: 'input-available' | 'output-available', input: { query }, output: { query, hitCount } }`。
- **兜底文案**：模型一个字没答却正常收尾时，服务端**先走作答步恢复**；恢复也没答上来才在 `finish` 之前补一段 text（part id = `no-answer`）：`已完成检索，但模型这次没有生成回答。请重试或换个问法。`（en：`Search finished, but the model did not produce an answer this time. Please try again or rephrase.`）。
- data part 与 `tool-input-available` 的相对顺序不保证（取决于上游流式时序）；**来源一定先于正文**（恢复作答前若有补检索，新来源同样先发快照）。

**作答步恢复**（Response 已发出之后的失败怎么办；2026-12-25 线上实测的真缺陷：第一步「工具调用 + 检索 + 来源下发」成功，第二步作答 429，用户只看到一句过渡语 +「回答生成中断」）：

- **触发**：提交后 ① 出现 SDK error part（第二步 429/5xx、连接中途断开、模型无视 `tool_choice`…）；② 提交后连续 **45s** 没有收到任何 chunk（思维链不算）——取消上游；③ 正常收尾却一个字都没有；④ 模型把工具调用当正文写了出来（见下「工具调用标记」——日志里是 `reason=empty detail=tool-call markup emitted as text`）。
- **处理**：已下发的正文保留（正文中途断开时，已下发的那段先被 `text-end` 闭合；开头 32 个字符以内的半截正文从未下发，直接丢弃）→ 一次都没检索过才用原始问题检索一次（有新来源先发快照）→ 用**本请求已检索到的上下文**另起一条**无工具**的流作答（与 Workers AI 兜底同一套提示词）→ 答案作为新的 text part 接在同一条流里，`finish` 放在最后。
- **顺序与上限**：有 Key 的候选（其它家按规范顺序 → 刚失败的那家，只再试一次）最多占 **2** 个名额；**Workers AI 恒为最后一个候选且必选**（不会被有 Key 的候选挤掉）；总数上限仍为 **3 次**。即：一家有 Key 时 `[failed, workers-ai]`；两家时 `[other, failed, workers-ai]`；三家时 `[other1, other2, workers-ai]`（此时刚失败的那家不再重试——它刚刚才失败过）。依据：2026-12-25 线上实测 Workers AI 是兜底成功率最高的一家。每次同样受首内容看门狗（20s）与空闲看门狗（45s）约束。全部失败才发 `error`；触发原因是「空回答」时改为兜底文案。（没有 AI binding 时只剩有 Key 的候选，同样不超过 2 个。）
- **客户端断开** → 立即停止：不恢复、不写收尾。
- **agent 流第 1 步的 text 不下发**：第 1 步被强制为工具调用，同一条响应里若还带 text，只可能是调工具前的过渡语（「我来帮您检索…」）或模型无视 `tool_choice=required` 的无依据直答。前者丢弃；后者丢弃后由作答步恢复给出有检索依据的答案（违规要到该步结束才判得出，那时字已经流出去了，只能不下发）。因此客户端看到的第一个 text part 一定是检索之后的内容。
- **工具调用标记**（2026-12-25 Phase 2 冒烟抓到的线上缺陷）：最后一步禁用工具（`tool_choice: none`，**tools 仍留在请求里**，SDK 不会摘）之后，模型照着对话历史里的调用格式，把 `<tool_call>site_search<arg_key>query</arg_key><arg_value>…</arg_value></tool_call>` 当正文写了出来，流正常收尾，用户看到的就是这串标记。偶发（同一批问题 18 次里 0 次复现，前端冒烟里出现过 1 次），但一旦出现整条回答作废。两层处理：
  - **源头**：最后一步的系统提示追加一条指令「检索阶段已经结束：已完成 N 次检索，这一步不能再调用工具，直接作答」；系统提示同时写明检索预算（`最多检索 2 次`）。部署后实测 9 个请求里 2 个走到第三步，都直接作答，没有触发恢复。
  - **兜底**：`ToolCallLeakFilter` 对每个 text part 做流式过滤——标记跨增量、只出来一半都不漏出尖括号；命中即整段作废（标记之前的过渡语一并丢弃，之后的增量不再放行），按触发 ④ 走作答步恢复。
  - **开头暂扣窗口**：每个 text part 的**前 32 个字符先缓存**，超出窗口才下发，段结束时返还。模型想继续检索时常先写一句「我再查一下：」再输出标记，这句话等不到超出窗口就跟着标记一起丢弃。代价是首字至多晚 32 个字符（约 1 秒）；断流时不足 32 个字符的半截正文也随之不下发（不留半句没下文的话）。`text-start` 等到真有正文可发才下发，所以客户端不会收到空的 text part。
- **幻觉防线**（2026-12-26）：agent 提示词、无工具管线提示词、最后一步指令三处都写明「先逐条核对检索结果是否真的能回答问题；不能就只答一句「未在站内内容中找到相关内容」，即使你知道答案也绝不能作答」。原因见 4.1.8 #34：免费的 `Qwen/Qwen3-8B` 原来对「用 Python 写快速排序」这类站外题 3/3 用自己的知识作答。

### 4.1.4 来源 data part

`{"type":"data-wiki-sources","id":"sources","data":[ SourceEntry, … ]}`

- **非 transient**（留在 assistant 消息的 `parts` 上，取法：`message.parts.find(p => p.type === 'data-wiki-sources')`）。
- 每次来源表有变化就发一次**完整快照**；固定 `id: 'sources'` → 客户端按 `(type, id)` **原地覆盖**，消息上最终只有一个该类型的 part、内容恒为最新快照（「取最后一个」同样成立）。来源表没变的重复检索不重发。
- 无 Key 的 Workers AI 兜底线没有工具调用：来源快照一次性发出，位置是**紧跟 `start` 之后、早于第一个 `start-step`**。没有来源时不发该 part。
- **顺序硬约束：来源 data part 必须晚于 `start`。** ai@7 的客户端状态机（`readUIMessageStream`，`useChat` 用的就是它）在收到 `start` 之前不初始化 message，早于 `start` 的 data part 被静默丢弃。2026-12-25 线上实测：兜底线曾把来源排在 `start` 前，重放后最终消息里没有来源卡片。单测 29l/29m 用真实状态机守住这一点。

`SourceEntry`：

```json
{ "n": 1, "type": "article", "title": "…", "path": "", "chunkHeading": "今日概览 › 头部厂商动态", "url": "/zh/article/slug", "category": "ai-daily" }
```

| 字段 | 说明 |
|---|---|
| `n` | 引用编号，`[1..n]` 按**首次出现顺序**稳定递增；回答正文里的 `[n]` 与它取自同一张表，由构造保证一致 |
| `type` | `article` \| `wiki`（徽标） |
| `title` / `chunkHeading` | 卡片标题与命中位置（`chunkHeading` 可能为空串，为空时用 `title`） |
| `path` | wiki 的面包屑（`" › "` 连接）；article 为空串 |
| `url` | 站内相对地址，已含 `/{lang}/` 段：article → `/{lang}/article/{slug}`，wiki → `/{lang}/wiki/{slug}` |
| `category` | **仅 article 有**（分类徽标）；wiki 不带该字段 |

去重键 = `type:slug`（同一文档多次命中只占一个编号）；唯一来源上限 **10**，超出部分不给模型（不会出现前端解析不了的编号）。单次检索取前 **6** 条命中。

### 4.1.5 错误响应与 `code`

body 恒为 `{ "error": "<英文短句>", "code": "<稳定码>" }`（键顺序 `error`, `code`）。**上游错误原文一律不出站**。

| HTTP | `code` | 触发 | 附加 |
|---|---|---|---|
| 400 | `INVALID_REQUEST` | 请求体不是合法 JSON / 不是对象 / `messages` 缺失、非数组或为空 | |
| 400 | `QUESTION_INVALID` | 没有 user 消息 / 问题 trim 后不足 2 字符或超过 200 字符 | |
| 413 | `PAYLOAD_TOO_LARGE` | 请求体超过 32768 字符（`Content-Length` 声明超过 131072 字节时不读 body 直接拒） | |
| 405 | `METHOD_NOT_ALLOWED` | 非 `POST`/`OPTIONS` | |
| 429 | `RATE_LIMITED` | 同 IP 每分钟超过 **5** 次（独立桶，不与 `/wiki/search` 的 10 次/分共用）。**线上实测（2026-12-25）：真实流量下基本不生效**——同 IP 并发 9 个请求全部 200；串行发（每个流式响应 3–5 s）也追不上令牌补货。桶在 isolate 内存里，并发请求被边缘节点分发到不同 isolate，各算各的（已知边界，见 spec `wiki-search-vectorize.md` §8；`DAILY_CAP` 同理）。要真限流得靠边缘规则（Cloudflare Rate Limiting rule）、Workers Rate Limiting binding（需 Paid）或 Durable Object——属用户决策，本任务未做 | `Retry-After: 60` |
| 429 | `DAILY_CAP` | 每 isolate 每天超过 **300** 次（UTC 日界） | `Retry-After: <距下一 UTC 零点秒数>` |
| 200 | `LLM_UNAVAILABLE` | **降级**（见下） | |
| 503 | `UNAVAILABLE` | 有 Key 的 provider 全部失败 / 未配置，**且**兜底前的预检索失败（embed / vectorize）。此时**不做** Workers AI 兜底作答：没有上下文可答，硬答只会得到一句误导性的「未在站内内容中找到」（与 4.1.3 恢复前补检索失败的处理一致） |

- **降级 JSON**：`{ "aiEnabled": false, "results": WikiSearchResult[], "total": number, "code": "LLM_UNAVAILABLE" }` —— `results` 与 `GET /wiki/search` **同形同值**（同一个检索内核、同样的 snippet 清洗与 120 字截断；单测逐字段比对）。触发：有 Key 的 provider 全部失败 / 未配置，**且** Workers AI 兜底也失败，**且**检索成功（检索失败 → 503）。
- 校验类 400/413 先于限流返回，不消耗额度；`RATE_LIMITED` 在日上限之前判断。

### 4.1.6 `useChat` 接入注意（Phase 2）

- 非 2xx 的错误 JSON：ai@7 的 `DefaultChatTransport` 会抛 `APICallError`，其 `statusCode` = HTTP 状态、`responseBody` = 我的 `{error, code}` 原文 → 在 `onError` 里 `JSON.parse(error.responseBody).code`（或直接看 `statusCode`）出友好提示。
- **200 的降级 JSON 会被默认 transport 当作 SSE 去解析**（design §7 只写了「aiEnabled:false → 回退」，没规定机制）。Phase 2 需要给 `useChat` 传自定义 `fetch`（`DefaultChatTransport({ fetch })` 或自定义 transport）：先看 `content-type`，是 `application/json` 就读出 JSON 存入组件状态（回退纯检索列表），并给 `useChat` 返回一个能干净结束本轮的合成流。具体合成流的最小形态需 Phase 2 实测。
- **一条 assistant 消息可能有多个 text part**（作答步恢复的答案、兜底文案都是单独的 part）：把所有 text part 按顺序渲染即可，不要假设 `parts` 里只有一个 `type: 'text'`。极端情况下（正文中途断开后恢复）会看到「半截 + 完整」两段。服务端保证每个下发过的 text part 都已闭合（`state: 'done'`）。
- **`tool-input-error` 不是本轮失败**：模型给出的工具入参不合法时，工具 part 上会出现固定的 `errorText`（与流级错误同一句文案），但错误会回喂模型、流照常继续，随后通常还有正常回答。渲染工具 part 的失败态即可，不要把这个 `errorText` 当成整条消息的错误提示；真正的失败只看流级的 `error` chunk。

### 4.1.7 Provider 链与参数（实现事实）

| 顺序 | provider | 模型 | 认证 | 关闭思维链（透传进 chat/completions 请求体） |
|---|---|---|---|---|
| ① | DeepSeek 官方 `https://api.deepseek.com`（2027-01-01 起；OpenAI 兼容，接口不在 Cloudflare 后面） | `deepseek-flash`（底层 V4.1-Flash-1214，付费） | secret `DEEPSEEK_API_KEY` | `"thinking": { "type": "disabled" }`（官方文档：默认开思考、强度 high；2027-01-01 实测不传则 `reasoning_content` 非空、`reasoning_tokens: 105`，关掉后为 0） |
| ② | 智谱 `https://open.bigmodel.cn/api/paas/v4` | `glm-4.7-flash` | secret `ZHIPU_API_KEY` | `"thinking": { "type": "disabled" }` |
| ②′ | 智谱（**与 ② 同一地址**） | `glm-4.5-flash` | **与 ② 同一把 Key**（`ZHIPU_API_KEY`） | 同 ② |
| ③ 兜底 | Workers AI（binding `AI`，无 Key） | `@cf/zai-org/glm-4.7-flash` | — | inputs `"chat_template_kwargs": { "enable_thinking": false }`（该模型官方 schema 无 `reasoning_effort`，不发） |

- 三个有 Key 的条目、两个地址、两把 Key。两个智谱条目在配置、日志、last-known-good 里是**两个独立的 provider id**（`zhipu`、`zhipu-4.5-flash`），只是共用地址与 Key；它们经 `@ai-sdk/openai-compatible` 的 `transformRequestBody` 透传厂商参数（`providerOptions` 是封闭 zod schema，未知键会被剥掉，走不通）。其余请求参数：`stream: true`、`max_tokens: 1024`、工具 `site_search({ query: string })`。
- ①②②′ 是 agent（带工具）；③ 是**无工具**固定管线：用原始问题预检索 → 上下文进系统提示 → `streamText`。③ 不参与 last-known-good。
- 缺 Key 的条目直接跳过（空白串也算缺）；两个智谱条目共用 `ZHIPU_API_KEY`，缺它时**一起**跳过；两把全缺 = 只走 ③ / 降级。
- **链的规范顺序**：DeepSeek 官方 → 智谱 `glm-4.7-flash` → 智谱 `glm-4.5-flash` → Workers AI 兜底；实际尝试顺序从 last-known-good 起（见下）。
- **线上现状——决定了上面几条配置**：
  - ① 链首是 DeepSeek 官方（2027-01-01 用户决定，替换硅基流动）：硅基流动从 Workers 出口被按来源 IP 限流、付费模型同样（#35 / #36），而 DeepSeek 官方接口不在 Cloudflare 后面——2027-01-01 从 Cloudflare 网络连打 12 个请求全部 200，单次调用 0.5–0.8s；`tool_choice` 的 `required` / `none` / 流式均实测支持。`required` 下它会**一次并发 2 个检索调用**（工具并行执行，检索次数预算按软约束看待）。计费（官方价格页，¥/百万 token）：工作日 9–12、14–18 点全价（输入 ¥2 / 输出 ¥8 / 缓存命中 ¥0.04），其余时段含周末半价（¥1 / ¥4 / ¥0.02）；按每问约 1 万输入 + 1 千输出估，全价约 ¥0.028、半价约 ¥0.014。限流按账号并发（flash 2500），余额是天然上限（余额不足 → 首内容之前失败 → 切下一家）。
  - ② `glm-4.7-flash` 首调 429 约五成，而 `glm-4.5-flash` 当晚每次都通 → 排在 4.7 之后，作同一把 Key 的第二道（用户明确同意新增）。
  - ③ Workers AI 是当晚兜底成功率最高的一家 → 作答步恢复里恒为最后一个候选且必选（见 4.1.3「顺序与上限」）。
- **failover 判定**：每次尝试先等到「首个内容事件」（text / tool 类 part；**思维链 part 不算**）才创建 Response；在此之前出现 HTTP 400/401/402/403/404/408/429/5xx（DeepSeek 的典型形态：400 模型名错误、401 Key 无效、402 余额不足）、网络错误、首内容超时（20s，自开始读流起的**总时限**，思维链 chunk 不续命）、流结束却无任何内容、或模型无视 `tool_choice` → `AbortController` 取消上游并换下一家。内容一旦开始流出不再换 provider 重跑 agent——提交之后的失败走 4.1.3「作答步恢复」。SDK 自带重试已关闭（`maxRetries: 0` / `streamRetries: 0`），否则 429 会先在原地退避重试。
- **last-known-good**：isolate 内存记上次成功的 **provider id**，下次从它开始、越界回绕。agent 阶段出首个内容即记；作答步恢复里有 Key 的 provider 出首个内容也记（Workers AI 不记）。
- **步数上限 3**（`stopWhen: stepCountIs(3)` = 最多 3 次 LLM 调用）。每一步的 `tool_choice`（`prepareStep`）：第 1 步 **`required`**（provider 配置项 `forceFirstStepTool`，三个条目均开——不检索就不能作答；`required` / `none` 在 DeepSeek 官方 `deepseek-flash`、智谱 `glm-4.7-flash` 与 `glm-4.5-flash` 上均实测支持（流式、关思维链、带工具）；哪家不支持就把该项改成 false）→ 中间步 `auto`（不强制；SDK 在调过工具之后的步骤默认发 `auto`）→ 最后一步 **`none`**（ai@7 的 last step 不阻止普通工具执行，不拦会以空回答收尾）。模型无视 `required` / `none` 时 SDK 判 `ToolChoiceViolationError`，按普通失败处理（提交前 → 换下一家；提交后 → 作答步恢复）。同一请求内相同查询只检索一次。
- 系统提示要点：只依据检索内容；引用用 `[n]` 且编号取自检索结果；检索不到明确说「未在站内内容中找到」，不编造；**直接调用工具、不要先输出过渡语**；语言跟随 `lang`。模型看到的检索结果是纯文本块：`[n] 标题｜类型｜位置：…｜链接：…\n正文(≤500 字)`。
- 客户端断开（`request.signal`）→ 立即停止，不再切换、不做上游调用、不做恢复（内部返回 499，客户端收不到）。
- **日志形态**（`[wiki-ask] …`，`wrangler tail` 可见；**不含上游原文、不含 Key**。除「检索日志」一行带查询文本外，只有阶段 / provider / 原因码 / 错误类名 / 耗时 / 条数）：

  | 日志 | 含义 |
  |---|---|
  | `stage=agent provider=<id> fail reason=<r> detail=<d> (Nms) → next` | 首内容之前失败，换下一家 |
  | `stage=agent provider=<id> ok (Nms) → streaming` | 已确认有内容（同时成为 last-known-good） |
  | `stage=agent provider=<id> interrupted reason=<r> detail=<d> (text=Nchars) → recover` | 提交后失败，转入恢复 |
  | `stage=workers-ai provider=workers-ai interrupted reason=<r> … (text=Nchars) → fail` | 兜底流提交后失败：这一层没有恢复，客户端收到 `error` |
  | `stage=recover reason=<触发原因> start attempts=<n> entries=<n> sources=<n>` | 恢复开始：候选数（恒 ≤ 3，且最后一个必是 Workers AI）/ 已检索到的上下文条数 / 来源数 |
  | `stage=recover reason=<触发原因> attempt=<id> ok (Nms) → streaming` | 某个候选出了首内容（`<id>` 为 `deepseek` / `zhipu` / `zhipu-4.5-flash` / `workers-ai`） |
  | `stage=recover reason=<触发原因> attempt=<id> fail reason=<r> detail=<d> (Nms) → next` | 某个候选在首内容之前失败 |
  | `stage=recover reason=<触发原因> attempt=<id> fail reason=<r> detail=<d> (chars=N) → next` | 某个候选出了首内容之后没答完（中途出错 / 空闲超时 / 没有正文） |
  | `stage=recover reason=<触发原因> done attempt=<id> (chars=N, Nms)` | 恢复成功 |
  | `stage=recover reason=<触发原因> exhausted attempts=<n>` | 恢复全部失败 → 客户端收到 `error`（或兜底文案） |
  | `stage=recover reason=<触发原因> pre-search fail stage=<s> → stop` | 恢复前的补检索失败：没有任何上下文可答 → 不恢复，客户端收到 `error` |
  | `stage=workers-ai pre-search fail stage=<s>` → `stage=degrade retrieval also failed → 503` | 兜底前的预检索失败 → 不做兜底作答，503 |
  | `stage=workers-ai fail reason=<r> → degrade` | Workers AI 模型构造失败等 → 降级 |
  | `stage=degrade → search JSON (results=<n>)` | 降级为纯检索 JSON |
  | `stage=agent skipped (no API key configured)`、`daily cap reached → 429` | 一把 Key 都没配 / 触发日上限 |
  | `tool=site_search query="<q>" hits=<n> sources=<n>` | 工具执行成功：`<q>` 是模型改写后的查询（压成单行、截断 120 字），`hits` = 进入上下文的条数，`sources` = 来源表总数。**这是唯一会带用户问题片段的日志**（模型原样透传时就是问题原文） |
  | `tool=site_search fail stage=<embed\|vector\|unknown>` | 工具执行失败：不回喂正文，只回喂模型一句「检索服务暂时不可用，请如实告知用户」 |

  `reason` 取值：`http_<状态码>`（≥400；链首 DeepSeek 的典型形态：余额不足 `http_402`、Key 无效 `http_401`、模型名错误 `http_400`，见上「线上现状」）、`tool_choice`（模型无视 `tool_choice`，含 `required` 下的空回答）、`timeout`、`empty`（流结束却无内容 / 无正文）、`aborted`（客户端断开）、`api_error`（网络错误、坏响应体，以及 **HTTP 200 之后流中途断开**——SDK 也把它包成 `APICallError`，但不记成 `http_200`）。

### 4.1.8 相对 design §2–§4 的偏差与理由

| # | design 原文 | 实际 | 理由 |
|---|---|---|---|
| 1 | 依赖 `workers-ai`（provider） | `workers-ai-provider@^4.0.1` | `workers-ai` 已是空壳（0.0.0）；官方替代 `agents` 依赖极重，不引入 |
| 2 | `ai` v5 | `ai@^7.1.18`、`@ai-sdk/openai-compatible@^3.0.110`、`zod@^4.6.7`（装到的版本 7.1.18 / 3.0.111） | 当前 registry 可用的最新；API 名按已装 `.d.ts` 逐一核对 |
| 3 | `result.pipeUIMessageStreamTo(writer)` | 不存在于 v7 → `createUIMessageStream({ execute({ writer }) })`，工具内直接 `writer.write(data part)`，再循环转发 `result.toUIMessageStream()` | v7 结果对象没有该方法；`toUIMessageStreamResponse()` 存在但拿不到同一个 writer |
| 4 | 「data-stream 协议」 | UI message stream（`text-start/delta/end`、`tool-input-available`、`data-*`；头 `x-vercel-ai-ui-message-stream: v1`） | v5 起的现行协议，`useChat` 原生消费 |
| 5 | 请求 `{question, history}` | AI SDK UI chat request `{ messages }`（+ 兼容简单 `{role, content}`） | useChat 原生形态；问题 = 最后一条 user 消息 |
| 6 | Workers AI 模型 `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | `@cf/zai-org/glm-4.7-flash` | 前者已非 Cloudflare 主推；GLM 家族中文更好 |
| 7 | failover 触发「超时 / 5xx / 429」 | 首个内容事件之前的**任何**失败（含 401/403/404/408、网络错误、空回答） | 判定必须在 Response 创建前完成；此前的失败对客户端不可见，换下一家只会更好 |
| 8 | last-known-good 记「provider 下标」 | 记 provider **id** | 下标随「配了哪几把 Key」漂移 |
| 9 | （未写）关闭思维链 | 三个有 Key 的条目 + Workers AI 均关闭 | 不关则 `max_tokens` 被思维链吃光，首字十余秒甚至正文为空（2026-12-25 实测） |
| 10 | （未写）SDK 重试 | `maxRetries: 0`、`streamRetries: 0` | SDK 默认重试 2 次且遵守上游 `Retry-After`，会拖慢切换并把错误包成 `RetryError` |
| 11 | §1「循环 ≤2 轮」 vs §9 `stepCountIs(3)` | 3 次 LLM 调用上限，最后一步禁用工具 | 两者在 v7 下并不等价（last step 仍会执行普通工具） |
| 12 | 检索上下文「top 6 块」 | 检索内核按文档去重后的前 **6 条**（各取其最高分块） | 与 `/wiki/search` 共用同一内核，不另造一份按块检索 |
| 13 | 来源经 data parts（未定名/形状） | `data-wiki-sources` + 固定 `id: 'sources'`，形状见 4.1.4 | 同 id 原地覆盖，消息上恒为最新快照 |
| 14 | §1「检索结果不进历史」 | tool part 的 `output` 只有 `{query, hitCount}`；块正文只经 `toModelOutput` 给模型 | 落实「客户端只存摘要」 |
| 15 | 降级 JSON `{aiEnabled:false, results, total}` | 增加 `code: 'LLM_UNAVAILABLE'`；检索也失败时 503 `UNAVAILABLE` | 与错误码风格统一；全失败时不该静默返回空列表 |
| 16 | （未写）请求体上限 / 断开 | 32768 字符 → 413；客户端断开 → 499 | 滥用防护；不做无谓的上游调用 |
| 17 | §1「subrequest <10」 | 典型路径 ≤10（1 次检索 ≤8 + 2 次 LLM）；agent 退化路径 ≤5 次 LLM（首内容之前失败至多 2 次 + 步数用满 3 次）+ ≤3 次检索（24）；**作答步恢复再 +3 次 LLM（有 Key 的至多 2 次 + 1 次 Workers AI）**，至多 +1 次补检索（仅当 agent 一次都没检索过）→ 上界约 **≤32**；兜底/降级路径读全部命中块（≤20 次 R2 读） | 远低于免费层 50 上限，但**不恒 <10**，链变长后余量更小（真实流量下通常 ≤10） |
| 18 | Worker 包体（未提） | 37 KiB → 1854 KiB（gzip 9.75 → 326 KiB） | 引入 AI SDK 的实际代价；免费层上限 3 MB |
| 19 | （未写）首步是否必须调工具 | 第 1 步 `tool_choice: required`（provider 配置项 `forceFirstStepTool`） | 2026-12-25 线上实测：小模型会跳过工具直接作答；`required` 把「不检索就作答」变成 SDK 可判定的违规 |
| 20 | （未写）调工具前的过渡语 | agent 流第 1 步的 text 不下发 | 过渡语与违规直答都出在第 1 步；违规要到该步结束才判得出，那时字已经流出去了，只能不下发 |
| 21 | 「内容开始后不再切换」 | 提交后不换 provider 重跑 agent，但走**作答步恢复**（无工具作答，最多 3 次） | 线上实测：第二步 429 时用户只看到过渡语 +「回答生成中断」；检索已完成，答案不该跟着丢 |
| 22 | failover 判定把 reasoning part 算作内容 | 思维链不算内容、也不下发；首内容超时改为总时限 | 没真正关掉思维链的 provider 只会耗光预算，它在「想」不该被当成可用；逐 chunk 续命会让只吐思维链的慢流拖住看门狗 |
| 23 | （未写）`Content-Length` | 声明 > 128 KiB 直接 413、不读 body | 超大请求体不进内存；声明不可信时仍以读入后的字符数为准 |
| 24 | （未写）Workers 运行时依赖 | ai@7.1.18 在**每一次**模型调用里都会执行 `AbortSignal.any`（`mergeAbortSignals`，关掉 SDK 重试也会走）。2026-12-25 本地 workerd（1.20250718.0，`compatibility_date = "2024-01-01"`）实测可用，未改 compat date；dry-run 产物与单测的 320 条断言里 318 条已在本地 workerd 里跑通（另 2 条见 #25） | 「自己不用就没事」不成立：它是本功能的硬依赖。线上以 Phase 3 为准（缺失时表现为每家都 `fail reason=api_error`，一律降级）。**线上实测（2026-12-25，版本 e906dc2d / c6347832）**：20 个请求 SDK 全部正常执行，没有一条 `api_error` → 线上可用 |
| 25 | （未写）未处理 Promise 拒绝 | Node 下全程 0 条。本地 workerd 下，上游 **fetch 直接抛错**（约 4 条）与 **HTTP 200 之后流中途断开**（上百条）两种形态会触发 `unhandledrejection`——来自 SDK 流管道在 workerd 原生流里的错误传播，不经本模块代码；正常路径、超时/取消、429/5xx、空回答、违规均为 0。本地 workerd 不致命（响应与 Node 一致），线上是否被记成异常待 Phase 3 看 | 单测的「零未处理拒绝」护栏只在 Node 下成立（workerd 里 34h / Z2 两条不过）。**线上实测（2026-12-25）**：`wrangler tail` 的 11 个请求 `exceptions` 均为 0、`outcome=ok`，覆盖了首调 429 切换、作答步恢复、客户端断开取消各条路径；未碰到「HTTP 200 之后流中途断开」这种形态 |
| 26 | （未写）每请求 CPU 时间 | 本地估算（非线上）：AI SDK 流式管道约 50–300µs / SSE 事件，本模块自己每 chunk ≈ 1µs（空闲看门狗重武装）。workerd 不分片 64 / 256 / 512 / 1024 token ≈ 10 / 24 / 53 / 94 ms；Node 按 token 节奏 ≈ 36 / 99 / 190 / 310 ms（20 ms/token 节奏、1024 token ≈ 580 ms）。Cloudflare 文档：Free 10 ms CPU/请求、Paid 默认 30 s；本仓库 spec 记录过该账号实测触发过免费层资源限制 → 流式回答大概率超限（1102，流被截断） | **线上实测（2026-12-25，`wrangler tail` 的 `cpuTime`）**：11 个请求 CPU **35–298 ms**（agent 两步约 90–298 ms，Workers AI 兜底约 35–187 ms），全部 `outcome=ok`、`truncated=false`、含 300 个 `text-delta` 的长回答也完整收尾 → 当前套餐的 CPU 上限**不是** Free 的 10 ms（账号订阅信息用现有 Token 查不到，套餐名未直接确认；单请求成本按此估算约 0.1–0.3 CPU·s） |
| 27 | §3 SiliconFlow `baseURL:'https://api.siliconflow.cn/v1'` | **仍是国内站 `https://api.siliconflow.cn/v1`**（2026-12-25 曾因 Key 归属临时改成国际站 `.com`，12-26 换回） | 两站账号与 Key 不互通，域名必须跟 Key 走：12-25 用户的 Key 是国际站的（`.com/v1/models` 200、`.cn` 401，但余额不足、对话模型一律 402）；12-26 用户换成国内站 Key（`.cn` 200，91 个模型含 `Qwen/Qwen3-8B`；`.com` 401）。模型仍 `Qwen/Qwen3-8B`、`enable_thinking: false`（两站均实测生效） |
| 28 | （未写）SiliconFlow 余额不足 | 所有对话模型返回 HTTP 402 `{ code: 30001 }` → 归类 `http_402`，在首内容之前切下一家；**不做特殊处理** | 与 429/5xx 同属「首内容之前失败」，通用 failover 已经覆盖；加特判只会多一条要维护的分支。充值后自动恢复参与轮转（偶见 429：`50601` RPM / `50602` TPM） |
| 29 | 链里智谱只有 `glm-4.7-flash` | 其后新增 `glm-4.5-flash`（id `zhipu-4.5-flash`，与 `zhipu` 共用 `ZHIPU_API_KEY` 与地址）；规范顺序 SiliconFlow → `glm-4.7-flash` → `glm-4.5-flash` → Workers AI（2027-01-01 起链首换成 DeepSeek 官方，见 #37） | 2026-12-25 实测 `glm-4.7-flash` 首调 429 约五成，而 `glm-4.5-flash` 当晚每次都通；`tool_choice` 的 `required` / `none` 在两个模型上均实测支持。用户明确同意新增 |
| 30 | 作答步恢复「其它家 → 刚失败的那家 → Workers AI，再按 3 次截断」 | 有 Key 的候选最多占 `RECOVERY_MAX_ATTEMPTS - 1` = 2 个名额；**Workers AI 恒为最后一个候选且必选**；总数上限（3）不变 | 有 Key 的条目变成三个后，旧规则会把 Workers AI 截掉——而它是当晚兜底成功率最高的一家。被挤掉的是刚失败的那家（它刚刚才失败过） |
| 31 | （未写）模型把工具调用当正文写出来 | 最后一步的系统提示追加「检索已结束、直接作答」；`ToolCallLeakFilter` 流式过滤 `<tool_call>` / `<arg_key>` / `<arg_value>` 标记，命中即整段作废 → 作答步恢复（日志 `reason=empty detail=tool-call markup emitted as text`） | 2026-12-25 Phase 2 冒烟在线上抓到：最后一步（`tool_choice: none`）整段回答是一个 `<tool_call>…`，流正常收尾。只在提示词里制止不够——那是概率，标记漏到用户眼前是确定性损失，所以过滤是硬保证、指令是降低恢复率 |
| 32 | （未写）text part 的下发时机 | 每个 text part 开头 32 个字符暂扣；`text-start` 等到有正文可发才下发；整段只有空白的 text part 不下发 | 过渡语（「我再查一下：」）跟着其后的标记一起丢弃，不给用户留半句没下文的话；2026-12-25 线上实测模型在调工具前会先吐一个只含换行的 text part。首字延迟至多 32 字符（约 1 秒），相对上游首内容的秒级延迟可忽略 |
| 33 | §3「SiliconFlow 免费模型 `Qwen/Qwen3-8B`」的可用性前提 | 国内站免费对话模型只有四个可选：`Qwen/Qwen3-8B`（用）、`Qwen/Qwen3.5-4B`（不可用：8 次里 7 次 20s 内不出首内容）、`Qwen/Qwen2.5-7B-Instruct`（首内容 7–8s、20s 超时、拒答时自相矛盾）、`THUDM/GLM-4-9B-0414`（幻觉防线好，但 5 个请求里 2 个 HTTP 500、引用格式时有时无）。更大的 `Qwen3-14B/32B`、`Qwen3-30B-A3B-Instruct-2507` 等都是付费模型 | 2026-12-26 价格页（展开后 85 个模型、15 个免费）与真实检索数据实测。该账号有余额、付费模型也调得通，所以**不能拿「调得通」当免费**——评测只在这四个免费模型里做 |
| 34 | R3 幻觉防线只靠一句「不相关就说明未找到」 | 三处提示词写硬：agent 规则 3、无工具管线规则 2、最后一步指令——「先逐条核对检索结果是否真的能回答问题；不能就只答一句未找到，**即使你知道答案也绝不能作答**（点名通用编程题、常识、天气、菜谱）」 | 2026-12-26 线上真实检索数据实测：`Qwen/Qwen3-8B` 在 12 次站外提问里 4 次用站外知识作答（「用 Python 写快速排序」3/3 全中、「网站怎么部署到阿里云」1/3），还给无关来源挂 `[1]`；同一批题智谱 GLM 两个模型与 Workers AI 全部守住，说明是模型而不是提示词的系统性问题。写硬之后 `Qwen3-8B` 站外 12/12 拒答，站内 6 道（事实 / 综合 / 追问 / 仓库介绍 / 知识库 / 公司动态）仍全部作答带引用，没有过度拒答；智谱在写硬后的提示词下站内 3/3 作答、站外 2/2 拒答。单测 22e–22g 锁住三处提示词都必须带这条规则 |
| 35 | §3 / §6「SiliconFlow 免费模型作链首、零成本」 | **保持链首不变**，靠既有的「首内容之前 failover」兜住：429 在 0.2–1.0s 内切下一家；last-known-good 粘性让吃过亏的 isolate 之后直接从智谱起试，不会每次都先挨一刀。要让硅基流动稳定可用只能换付费模型（待用户决定，本任务不动） | 2026-12-26 实测：硅基流动对免费模型按**来源 IP** 限 RPM（`429 {"message":"RPM limit exceeded"}`，所有免费模型共用一个池）。本机直连冷却后 8/8 通过；从 Cloudflare 出口 IP 发同样的请求，静默 5 分钟后的第一个仍 429，8 分钟内每 20 秒一个的 24 个请求只有 10 个通过（42%，中午时段），与模型、请求形态都无关——Workers 用的是共享出口 IP，额度被其它租户占着。线上 5 个请求硅基流动接了 3 次、2 次 429，都自动切到了智谱；成功那次 1.9s 出内容并正确拒答站外题 |
| 36 | #35「要让硅基流动稳定可用只能换付费模型」 | **换付费模型不解决问题**：付费模型在 Workers 出口上同样被限。线上保持免费 `Qwen/Qwen3-8B` 在链首不动；去向待用户决定（Cloudflare 之外的转发层 / 智谱提到链首 / 维持现状） | 2026-12-27 用户要求换付费模型，实测结论：① 价格页 68 个对话模型，按每问约 1 万输入 + 1 千输出 token 估算，最便宜的是 `Pro/Qwen/Qwen2.5-7B-Instruct`（¥0.35 / ¥0.35，约 ¥0.004/问）与 `XingChenAGI/Xing4.1-Preview`（¥0.30 / ¥1.20，缓存命中 ¥0.015，约 ¥0.004/问）；② 7 个候选的功能探测全过（关思维链、`tool_choice` 的 `required` / `none`、流式）；③ 真实检索数据：`Pro/Qwen2.5-7B-Instruct` 对「用 Python 写快速排序」先说未找到、紧接着把代码写出来（幻觉防线没守住，与免费版同款），回答基本无引用 → 出局；`Xing4.1-Preview` 11 问每问主动检索 2 次、带日期 / 公司 / `[n]` 引用，站外 12/12 拒答 → 质量最好；④ 边缘限流对照：账号静默 45 秒后，边缘与本机同时打同一模型，边缘 16 个请求只过 1 个、本机 16/16——付费的 `Xing4.1-Preview`、`Qwen3-14B`、`Qwen3.5-35B-A3B` 与免费的 `Qwen3-8B` 一样 `429 RPM limit exceeded`（另有两轮各 12 个请求全 429）；⑤ 根因：Worker 访问另一个 Cloudflare 后面的站点时，对方看到的来源 IP 是平台固定伪 IP `2a06:98c0:3600::103`（远程开发会话实测 3/3），硅基流动自己在 Cloudflare 后面（响应头 `server: cloudflare`）且按来源 IP 限 RPM → 全平台所有 Worker 共用一个桶，重试与换模型都无效。官方文档只写「按账号 + 模型限、对话模型 RPM 1000–10000」，没有按 IP 的说明。⑥ 可行解验证：临时建一个只做固定上游转发的 Vercel 探测项目（不存密钥，测完即删），经它调硅基流动 **24/24 通过**（Node 与 Edge 运行时各 12/12，付费 `Xing4.1-Preview` 与免费 `Qwen3-8B` 都过；出口是 AWS 的 IP），同一时段 Cloudflare 出口是 1/16——「把这一跳放到 Cloudflare 之外」确实能绕开 |
| 37 | #36「链首去向待用户决定」 | **链首换成 DeepSeek 官方 `deepseek-flash`，硅基流动从链里移除**；规范顺序 DeepSeek → 智谱 `glm-4.7-flash` → 智谱 `glm-4.5-flash` → Workers AI，兜底与降级不变 | 2027-01-01 用户决定（先比了价：同一个模型 V4.1-Flash-1214，硅基流动每天 18 小时全价，DeepSeek 官方只在**工作日 9–12、14–18 点**全价、其余时段含周末半价——官方任何时刻都不更贵，工作日早晚与周末是一半）。选官方而非经转发用硅基流动的理由：① 官方接口不在 Cloudflare 后面（`server: openresty`），从 Cloudflare 网络（同一个出口伪 IP）连打 12 个请求全部 200；② 快：单次调用 0.5–0.8s，真实检索数据 11 问 1.8–8.4s 完成；③ 质量：7 道站内题（事实 / 综合 / 两问追问 / 仓库介绍 / 知识库 / 公司动态）全部作答，带日期与 `[n]` 引用，检索结果里没有的明细如实说明而不是编；4 道站外题 3 轮共 12 次全部以「未在站内内容中找到相关内容」作答（其中 2 次在后面多解释了一句站内只有什么，没有用站外知识作答）；④ 默认开思考（强度 high），`thinking.type=disabled` 关闭（`reasoning_tokens` 105 → 0）；`tool_choice` 的 required / none / 流式均生效，`required` 下一次并发 2 个检索调用（工具并行执行）。报错是 OpenAI 形态：模型名错误 → 400 `invalid_request_error`，Key 无效 → 401 `authentication_error`，都归通用 failover。费用护栏：按 IP 与每日上限仍是 isolate 内存级，并发下不生效，**余额是天然上限**（2027-01-01 余额 ¥21.17；按每问约 6 千输入 + 5 百输出估，全价约 ¥0.016、半价约 ¥0.008）。worker secret `SILICONFLOW_API_KEY` 自此不再使用。**上线（2027-01-01）**：版本 `0cd0cfa2`，线上 6 个请求全部 `provider=deepseek ok`、无失败与切换，总耗时 1.7–5.5s、CPU 147–718ms；浏览器里实测两路并发检索 → 10 条来源 → 带引用的长回答。随后删除 `SILICONFLOW_API_KEY`，当前版本 `64de1615`。单测 410 → 424（检查子代理补并发工具调用的 46n–46q、恢复流真实 429 路径的 56c）；10 项变异测试全部被抓住。两点修正：两路并发检索命中不同文档时会发**两张**来源快照（后一张是并集，符合 4.1.4），给模型的上下文可达 10 条来源（约 5000 字，高于 §5 的约 3000 字），每问输入 token 略高于上面的估算 |

