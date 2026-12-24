# 免费 LLM 平台调研（2026-12-25）

来源：web 检索（[awesome-free-llm-api](https://github.com/ma-pony/awesome-free-llm-api)、[SiliconFlow 官方文档](https://docs.siliconflow.com/quickstart/models)、[free-llm-intel](https://github.com/rockbenben/free-llm-intel)、[SiliconFlow 免费层指南](https://www.getmodelkey.com/zh/guides/siliconflow-api-free-tier-2026)）。免费平台政策变动频繁，额度数字以官方页为准。

## 平台对比

| 平台 | 免费内容 | 限额 | 中文质量 | 备注 |
|---|---|---|---|---|
| **智谱 open.bigmodel.cn** | **glm-4.7-flash**（文本）+ glm-4.6v-flash（视觉）——比旧 glm-4-flash 更新的免费模型 | 未公开具体 RPM；用户实测旧 flash「经常失败」 | 优 | 用户已有账号；**模型 id 升级到 4.7-flash 可能直接改善可靠性** |
| **SiliconFlow 硅基流动** | 16+ 免费模型：Qwen3-8B、GLM-4-9B、Hunyuan-MT 等（7B-9B 级开源为主）+ 免费 embedding/rerank | 固定限速（不可充值提升）；**需实名认证** | 良（Qwen 系） | OpenAI 兼容接口；国内访问稳；新用户送额度 |
| **OpenRouter** | 20–30 个 `:free` 模型（DeepSeek R1、Gemini 2.0、Llama 等） | 20 req/min；**50 req/天**（充 $10 → 1000/天） | 视模型 | 聚合网关一个 Key 多模型；免费模型可能收集数据 |
| **Google Gemini** | 2025-10 起免费层收紧至 Flash-Lite（约 20 次/天），免费层数据用于训练 | 每日太平洋时间午夜重置 | 良 | 服务端调用无墙问题（worker 在 CF 边缘），但日额度太紧 |
| **Groq** | 2026 收紧：~10 RPM/100 天，Llama 退出免费层 | 极快推理 | 中 | 已弱化，不作主力 |
| **Cloudflare Workers AI** | Neurons 免费日额（本项目 embed 已占用一部分） | 与 embed 共享日额 | 弱（中文） | 零依赖兜底（AI binding 已在），作末位 fallback |

## 结论：提供商故障转移链（而非单选）

「经常调用失败」的结构性解法 = **链式 failover**：主提供商失败（超时/5xx/限流）自动切下一个，记住 last-known-good。推荐链：

```
① SiliconFlow Qwen3-8B（免费、国内稳、OpenAI 兼容）   ← 需实名 + 建 Key
② 智谱 glm-4.7-flash（免费、用户已有账号）            ← 模型 id 从 4-flash 升级
③ Cloudflare Workers AI llama（零依赖兜底）           ← AI binding 已在，末位保底
```

- 三家接口全部 OpenAI-compatible（Workers AI 由 adapter 单独封装）——一个 adapter + 每家一个 baseURL/model/key 配置
- 全链失败 → 降级纯检索模式（页面可用性不依赖任何 LLM）
- 用户动作：注册硅基流动（实名）建 Key + 智谱确认 glm-4.7-flash 可用；两把 Key 都给主会话配 secret

## 范围升级带来的设计影响（12-24 任务 design.md 同步修订）

- **会话 + 上下文**：多轮对话进入首版——客户端持有 messages[]（不落服务端），每次请求全量携带；服务端按 token 预算裁剪（保留最近 N 轮 + 当前问题，超限丢最旧）
- **工具调用（轻量 agent）**：LLM 可调用 `site_search(query)` 工具（复用向量检索）——agent 循环 ≤2 轮（LLM 改写检索词 → 搜 → 综合），SSE 增 `tool` 事件（前端显示「正在检索：…」）
- **不存储对话历史** ✓：服务端无状态，会话只存在于浏览器（刷新即新会话）
