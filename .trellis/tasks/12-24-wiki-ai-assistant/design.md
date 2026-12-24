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

## 2. Agent 框架选型：**无框架，手写轻量循环**（明确决策）

**选型结论**：不引入 LangChain / Vercel AI SDK / Cloudflare Agents 等任何 Agent 框架，agent 循环以约 100 行手写代码实现在 `wiki-ask.ts`。

**理由（本场景的四个特殊性使框架成为负资产）**：
1. **运行时**：Cloudflare Workers 边缘运行时——LangChain.js 等依赖 Node API 的框架兼容性差、bundle 膨胀；项目既有 worker 零新依赖是既定约束
2. **Agent 形态极简**：单一工具（`site_search`）+ ≤2 轮循环 + 无状态——框架的核心价值（多工具编排、复杂状态机、记忆管理）在此无处发挥
3. **职责已有对应物**：工具注册=OpenAI function calling 原生协议（SiliconFlow/智谱原生支持 function calling）；provider 抽象=自研 failover adapter（三平台统一 OpenAI 兼容形态）；记忆=客户端携带（服务端无状态是硬需求，框架的 memory 抽象反而冲突）
4. **SSE 协议自有**：meta/tool/delta/done 事件是本站自定义协议（含来源与检索过程可见性），框架的流式事件模型需要适配而非直接用

**若未来需要框架**（工具增多/多轮编排复杂化/需要人审节点）：优先评估 **Vercel AI SDK**（`ai` 包，edge 兼容、TS 原生、provider 生态最全，可在 Workers 运行时使用）；LangChain.js 不推荐（重且边缘兼容差）。届时替换范围收敛在 `wiki-ask.ts` 单文件。

**手写循环的职责清单**（实现对照）：工具 schema 注册=OpenAI `tools:[{type:'function',...}]` 原生格式；循环控制=≤2 轮 + 块数预算；工具执行=`site_search(query)` 调用 §检索函数；failover=llm-providers.ts 链式切换 + last-known-good 粘性；会话裁剪=§4 预算规则。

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

## 4. SSE 事件协议（`POST /wiki/ask`，text/event-stream）

```
data: {"type":"meta","aiEnabled":true,"provider":"siliconflow","sources":[...]}   ← 首事件
data: {"type":"tool","query":"AI Agent 落地 实践"}                                  ← agent 触发检索时（前端显示检索过程）
data: {"type":"delta","text":"…"}                                                  ← N 次（增量回答文本）
data: {"type":"done","sources":[...]}                                              ← 收尾（完整来源列表）
data: {"type":"error","message":"…","fallback":{检索结果JSON}}                      ← 异常/降级（附检索结果）
```

- 降级模式（全链失败或无任何 Key）：非 SSE JSON `{aiEnabled:false, results:[检索结果]}`——前端回退纯检索列表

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

- `WikiSearchView` → 会话视图：消息列表（用户气泡右 / AI 气泡左带「AI」标）、输入框 + 发送、新会话按钮
- 流式：fetch ReadableStream 逐事件处理（meta→来源预置、tool→检索过程行、delta→追加文本、done→来源定稿）
- 引用来源卡片：回答下方网格（[n] 编号、type 徽标、title、◎ chunkHeading、点击跳 url）
- 降级：aiEnabled:false → 回退纯检索列表交互 + 提示
- 「正在检索：{query}」过程行：agent 工具调用透明化（用户看到 AI 在查什么）

## 8. 兼容 / 回滚

- `/wiki/search` 端点零改动；`/wiki/ask` 纯新增
- 回滚：前端回退提交即可；worker 端点保留（有限流兜底）
- Key 轮换：`wrangler secret put` 一步

## 9. 权衡记录

| 决策 | 备选 | 理由 |
|---|---|---|
| 提供商故障转移链 | 单选某个免费平台 | 用户实测 glm-4-flash 常失败；免费平台各有配额风险，failover 是可靠性问题的结构性解法 |
| 客户端携带历史 | 服务端 KV 存会话 | 「不存储对话历史」硬需求；无状态 worker 最简；代价：每请求多传上下文（≤3000 字，可接受） |
| 工具循环 ≤2 轮 | 不限制 | 防失控成本；RAG 场景 1 次改写检索 + 1 次回答足够 |
| Workers AI 作末位兜底 | 只用外部平台 | 零 Key 可用性保证；中文弱但聊胜于无（或直接降级检索） |
| function calling 统一 OpenAI 形态 | 自定义协议 | SiliconFlow/智谱原生兼容，一套代码三家通吃 |

## 10. 风险与验证点

- 免费层限流突发（三家叠加日额度）→ failover 链 + 每日软上限 + 降级模式三层兜底；Phase 3 实测对账
- Workers AI 兜底线的 tools 支持缺失 → 检测 provider==workers-ai 时不传 tools，改为「先检索后回答」固定管线
- 智谱 glm-4.7-flash 可用性未验证 → 用户确认或 SiliconFlow 作绝对主力
- SSE 断连（用户中途关闭）→ Workers 连接断开即终止，无残留成本；前端已收内容保留
