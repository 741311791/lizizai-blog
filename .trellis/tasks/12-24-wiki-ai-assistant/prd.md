# 知识检索页升级 AI 问答助手（RAG）

## Goal

把 `/wiki` 知识检索页升级为 **AI 问答助手**：用户提问 → 向量检索全站语料（259 篇文章 + Wiki）→ LLM 基于**检索到的内容**生成流式回答，并展示**引用来源**（可点击跳转原文）。即站点自有的 RAG 问答。

## 用户决策（已确认）

| 决策点 | 结论 |
|---|---|
| 功能形态 | 知识检索页变成 **AI 问答助手（轻量 agent）**：会话 + 上下文 + 工具调用 + 检索回答（2026-12-25 范围升级） |
| 单独建任务规划（含技术栈） | 是（本任务） |
| LLM 提供方 | **提供商故障转移链**（用户反馈 glm-4-flash 经常失败 → 结构性解法）：① **DeepSeek 官方 `deepseek-flash`（付费；2027-01-01 用户决定替换硅基流动）** → ② 智谱 `glm-4.7-flash`（免费）→ ②′ 智谱 `glm-4.5-flash`（免费）→ ③ Workers AI（AI binding 零依赖兜底）→ 全链失败降级纯检索模式。**修订记录**：原链首是硅基流动 `Qwen/Qwen3-8B`（免费），2026-12-27 实测它从 Workers 出口被按来源 IP 限流（付费模型同样被限，换模型无效），故移除；DeepSeek 官方接口不在 Cloudflare 后面、按账号并发限流，Worker 可直连。调研依据见 `research-free-llm-platforms.md`（2026-12-25） |
| 对话形态 | **多轮会话进入首版**：客户端持有 messages[]（不落服务端），每次请求携带；服务端按 token 预算裁剪。**不存储对话历史**（刷新即新会话） |

## 用户前置准备（Phase 0，一次性）

1. ~~注册硅基流动（需实名认证）→ 创建 API Key~~（2026-12-25 的前置；2027-01-01 起硅基流动移出链，由第 5 条取代）
2. 智谱控制台确认 glm-4.7-flash 可用（用已有账号）
3. 两把 Key 交主会话（或写入 `~/.zshrc`）→ 主会话配 `SILICONFLOW_API_KEY` / `ZHIPU_API_KEY` secret（`SILICONFLOW_API_KEY` 已于 2027-01-01 停用并从 worker 删除）
4. 兜底：全部 Key 未到位期间端点降级纯检索模式（页面可用性不依赖）
5. （2027-01-01 新增）DeepSeek 官方账号的 Key 写入 `~/.zshrc`（`DEEPSEEK_API_KEY`）→ 主会话配 worker secret `DEEPSEEK_API_KEY`；硅基流动从链里移除

## 已确认事实（仓库/环境证据）

### 复用面（上一任务已上线并验证）
- 向量检索端点：worker `/wiki/search`（topK、type 分流、snippet 清洗、chunkHeading 已上线）
- 语料：Vectorize 17,253 向量（259 篇文章 + wiki），chunks.json 含块级 text + heading
- 前端：`WikiSearchView`（搜索框 + 结果列表）、`useWikiSearch` hook（防竞态）、`HighlightSnippet`
- worker 已有 bindings：`AI`（Workers AI）、`R2`；secret：SYNC_TOKEN；CORS 白名单/限流模式成熟

### LLM 候选（待用户拍板，见 Open Questions）
| 选项 | 成本 | 中文质量 | 依赖 |
|---|---|---|---|
| 智谱 GLM-4-Flash | **免费**（bigmodel 开放平台） | 好 | 用户需创建智谱 API Key（已有 bigmodel 账号） |
| Cloudflare Workers AI（llama 类） | 免费（Neurons 额度） | 中文偏弱 | 零新增（AI binding 已在） |
| 智谱 GLM-4 旗舰 | 付费（~元级/百万token） | 最好 | 同 Flash，需 Key |

## Requirements

- **R1 问答端点**：worker 新增 `POST /wiki/ask`（SSE 流式）——接收 `{question, history[]}`（history 由客户端携带，服务端零存储）→ 按预算裁剪历史 → **轻量 agent 循环**：LLM 可调用 `site_search(query)` 工具（复用向量检索；循环 ≤2 轮）→ 流式输出回答 + 引用来源列表（type/title/url/chunkHeading）
- **R2 提供商故障转移链**：DeepSeek 官方 `deepseek-flash` → 智谱 `glm-4.7-flash` → 智谱 `glm-4.5-flash` → Workers AI → 全链失败降级纯检索模式（`aiEnabled:false`）；失败自动切换并记住 last-known-good（isolate 内存）
- **R3 提示词**：系统提示约束「仅依据检索内容回答，引用标注 [n]，检索不到明确说明」——防幻觉
- **R4 成本与滥用防护**：限流 5 次/分钟/IP + 单问题 ≤200 字符 + 历史裁剪预算 + LLM max_tokens + 每日全局软上限
- **R5 前端会话 UI**：知识检索页改造为对话式——消息列表（用户/AI 气泡）、流式渲染、「正在检索：{改写后的查询}」工具调用过程可见、引用来源卡片（[n] 对应、点击跳原文）、新会话按钮；降级时回退纯检索模式
- **R6 语言**：跟随站点 zh/en

## Acceptance Criteria（草案）

- [ ] 提问后流式输出回答，引用来源可点击跳转对应原文段落位置（含 ◎ chunkHeading 位置）
- [ ] 检索不到相关内容时，AI 明确回答「未在站内内容中找到」而非编造
- [ ] 多轮会话：追问能利用上文（如「再详细说说第 2 点」）；刷新页面会话重置（无持久化）
- [ ] 工具调用可见：agent 触发检索时前端显示检索过程（改写后的查询）
- [ ] 主提供商模拟故障时自动切换备用提供商（failover 单测 + 实测注入）
- [ ] 限流/额度生效（超限友好提示）；凭证零泄漏
- [ ] 中文问答质量验收（3 个预置测试问题人工评审）
- [ ] build/lint/测试全绿

## Out of Scope

- 对话历史持久化（服务端/数据库存储）——会话仅存在于浏览器内存
- 跨设备会话同步
- 非站内内容的网络搜索
- 除 `site_search` 外的其他工具（计算器、代码执行等）

## Open Questions（已清空）

技术栈选型已定（提供商故障转移链，见 research-free-llm-platforms.md）。
