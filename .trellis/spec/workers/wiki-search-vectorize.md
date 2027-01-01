# Wiki 语义检索契约：同步落盘 / 向量化 / 搜索端点

来源：2026-12-20 任务 `12-20-feishu-wiki-semantic-search`（Phase 0–3 全链路实现与线上实测）。

## 1. Scope / Trigger

`workers/feishu-blog-sync` 三条 wiki 管线：① Actions 同步落盘（wiki-sync.ts）② worker 向量化 reindex（wiki-vector.ts）③ worker 语义搜索（wiki-search.ts）。涉及飞书 wiki API、Workers AI embedding、Cloudflare Vectorize、R2 数据契约，属基础设施与跨层契约。

## 2. Signatures

- 同步：`performWikiSync(env, forceSync, only)` → `{nodeCount, synced, skipped, deleted}`（wiki-sync.ts）；`FEISHU_WIKI_SPACE_ID` 空 → 直接跳过（上线开关）
- 飞书：`listWikiNodes(spaceId, parentNodeToken?)` — `GET /wiki/v2/spaces/:space_id/nodes`，page_size=50 循环；**空 items 但 has_more=true 必须续翻**（权限过滤语义）
- delta：`computeWikiDelta(tree, existingMap, forceSync, only)` → `{upserts, unchanged, deletes, …}`；**tree 节点必须带 `objEditTimeIso`**（collectWikiTree 内一次性 `msToIso(obj_edit_time)` 转换）
- reindex：`POST /wiki/reindex`（SYNC_TOKEN）→ `{ok, upserts, deletes, vectors}`；`GET /debug/wiki`（SYNC_TOKEN）→ `{indexNodes, chunkTotal, vectorCount, describeRaw?}`
- search：`GET /wiki/search?q=&lang=zh`（公开，限流 10/min/IP 软限制）→ `{query, results:[{slug,title,path,snippet,score,url}], total}`
- embed：`env.AI.run("@cf/baai/bge-m3", { text: string[] })` → `[0].data[0]`（1024d）；Vectorize binding `query(vector, options)` **双参**

## 3. Contracts

- **R2 布局**：`blog-data/wiki.json`（`{spaceId, syncedAt, nodes:[WikiNodeMeta]}`）、`blog-data/wiki/{slug}/{content.md, meta.json, chunks.json}`、`blog-data/wiki-vector-delta.json`（`{generatedAt, upserts:[{nodeToken,slug,title,chunkCount,path}], deletes:[{nodeToken,slug,title,chunkCount}]}`）
- **WikiNodeMeta**：`{nodeToken, objToken, objType, title, slug, path:string[], hasChild, objEditTime, checkpoint, chunkCount?}`；slug 按 nodeToken 持久化（冲突 -2/-3，改名不改 slug）
- **向量 id**：`{nodeToken}#{idx}`（0..chunkCount-1）；metadata `{slug,title,path(" › " join),nodeToken,chunkIdx}`——**不放原文**（原文在 chunks.json）
- **delta 消费语义**：worker 成功后删除 delta 文件；部分失败保留（重试幂等）；Actions 侧「本轮无变更且旧 delta 未消费 → 不覆盖」
- **时间戳**：wiki v2 `obj_edit_time/obj_create_time` 是**秒级**字符串（实测 1775987351 = 2026-04-12T09:49Z）；msToIso 必须 ×1000
- **describe() 实测形状**：`{dimensions, vectorCount, processedUpToDatetime, processedUpToMutation}`——字段名 **vectorCount**（vectorsCount 为 undefined）
- **环境**：worker bindings `AI` / `VECTORIZE` / `R2`；vars `FEISHU_WIKI_SPACE_ID`；`wrangler deploy` 需 `CLOUDFLARE_ACCOUNT_ID` env（当前 token 缺 /memberships 权限）；wrangler.toml 的 Vectorize 必须写 `[[vectorize]]` 数组表头（`[vectorize]` 单数报错）
- **分批常量**：embed ≤64 / upsert ≤500 / deleteByIds ≤1000（64 与 5 向量场景线上实测；上限未探边，被拒只调常量）

## 4. Validation & Error Matrix

| 条件 | 行为 |
|------|------|
| `obj_edit_time` 缺失/非法 | epoch 0（有缓存 → skip；无缓存 → !cached 需同步） |
| 同步循环被杀（≥10 节点有快照） | delta 先于 wiki.json 落盘 → checkpoint 旧 + delta 新 → 下轮重判重拉自愈（**顺序不能反**） |
| 缩容文档（重拉后块数变少） | 剪枝 deletes 记**旧块数**，worker 先删后插收敛；中途快照也含剪枝条目 |
| delta 部分消费失败 | worker 返回 ok:false 且不删 delta → 下轮重跑同一 delta 幂等收敛 |
| search q trim <2 字符 | 400 |
| search 非白名单 Origin | 不回 ACAO 头（浏览器拦截；OPTIONS 204） |
| score < 0.2 | 丢弃；全被滤 → 200 空数组（不放宽） |
| worker 端点无/错 SYNC_TOKEN | 401 |
| reindex 空 delta | `{ok:true, upserts:0, deletes:0}` 近零成本 |

## 5. Good/Base/Bad Cases

- Good：增量轮全 `[skip]` 秒级完成；向量数 == chunkTotal（/debug/wiki 三数对账）
- Base：`--only <标题>` 定向强制重拉（wiki 路径复用 isForcedTarget）；改名不改 slug 不破外链
- Bad（历史教训，勿重犯）：
  1. msToIso 未 ×1000 → 时间戳落 1970（真实 API 才暴露，mock 同单位值测不出）
  2. `Date.parse("1775987351")` = **NaN** → 比较恒 false 永不重拉；秒串必须先转 ISO 再比较
  3. 分块不感知 ``` 围栏 → 围栏内 `#` 注释被误判标题（丢行 + heading 污染）
  4. delta 只在末尾写、中途快照先推进 checkpoint → 被杀丢向量更新（本项目 35 天停更事故同型）

## 6. Tests Required

`workers/feishu-blog-sync/src/__tests__/`（`npx tsx` 直跑）：
- `wiki-sync.test.ts`（107 断言）：slug 冲突/改名、增量四态、**单位锁定（5c: 1775987351→2026-04-12T09:49:11Z）**、围栏回归（5k/5l/5m）、树 path、空页续翻、崩溃模拟 14 系列（delta 先落盘 + checkpoint 未推进的自愈语义）
- `wiki-vector.test.ts`（37 断言）：先删后插顺序、64/64/2 分批、metadata 契约、部分失败保留 delta、空/脏 delta 分支
- 真实验证门：Actions 触发后 /debug/wiki 三数一致（indexNodes/chunkTotal/vectorCount）；单元测试 mock 同单位值测不出单位错，**新增时间相关逻辑必须跑一轮真实同步**

## 7. Wrong vs Correct

### Wrong

```ts
// 1. 秒串直接当 Date 解析（V8 → NaN → 永不重拉）
const changed = isoToMs(node.obj_edit_time) > isoToMs(cached.checkpoint);
// 2. 先写 wiki.json 再写 delta（被杀窗口 = checkpoint 新 + delta 缺 = 永久丢向量）
await putWikiJson(); await putDelta();
// 3. 分块行循环不跟踪围栏
if (HEADING_RE.test(line)) startNewSection(line);
```

### Correct

```ts
// 1. 树构建期一次性转 ISO，下游统一 ISO 比较
result.push({ ...node, path, objEditTimeIso: msToIso(node.obj_edit_time) });
const changed = !cached || isoToMs(node.objEditTimeIso) > isoToMs(cached.checkpoint);
// 2. delta 先落盘（被杀窗口 = checkpoint 旧 + delta 新 = 下轮重拉自愈）
if (snapshotDue) { await putDelta(); await putWikiJson(); }
// 3. 围栏状态机：开栏行记录字符/长度，围栏内行不进 HEADING_RE
```

## 8. 已知边界（记录即可）

- search 限流为 isolate 级软限制（多 isolate 各自计数；精确配额需 Durable Object）
- 快照 block 内两条 R2 put 非事务（毫秒窗口残余，delta 先行已使失败模式自愈）
- 面包屑/树 key 按 title 匹配，同名 title 理论错链（展示层问题，非数据层）
- 非 docx 节点（sheet/bitable）仅进导航树不索引正文（PRD Out of Scope）

## 9. Article 线契约（12-22 任务增补，2026-12-23 线上实测）

### Scope
R2 文章库（articles.json 全量语料）向量化 + 搜索统一混排。独立文件 `article-vector.ts`（Actions）/ `wiki-vector.ts` 扩展（worker）/ `wiki-search.ts` 统一混排。

### Signatures & Contracts
- **向量 id**：`article:{slug}#{idx}`，但 slug **字节预算分流**——`articleVectorPrefix(slug)`：UTF-8 ≤40 字节保留原 slug；超限用 `articleIdHash`（FNV-1a 双种子 13 hex，52bit）——Vectorize id 上限 **64 字节**（40008 实测：中文 slug 每汉字 3 字节，长标题 slug 72 字节超限）。metadata.slug 恒为真实 slug；删除段与 upsert 段共用同一前缀函数（对齐由构造保证）。**改 id 形态必须考虑存量向量孤儿问题**（分流使存量零迁移）
- **article delta（texts 内嵌）**：`{generatedAt, upserts:[{slug,title,category,chunkCount,texts:string[]}], deletes:[{slug,chunkCount}]}`——texts 内嵌使 worker 免逐篇读 R2（50 subrequest 约束）
- **分片消费协议（游标续传）**：`SLICE_CHUNK_BUDGET=300` 块/片——单片 1500 块实测触发免费层资源 503（24 embed 批 + 2.5MB JSON 解析 + 大数组组装超免费 CPU/资源）；300 块/片 ≈ 11 子请求且轻量。worker 单次只消费一片 → 重写 delta 为剩余（游标）→ 响应 `articles.remaining`；workflow reindex 步骤循环调用（80 轮上限 + 连败 10 次熔断 + 瞬时失败 sleep 重试）直到 remaining=0
- **聚合 embed**：跨篇聚合 texts → 全局 ≤64/批 → 并发 3 worker 池 → 按全局序号映射回 id（`g=floor(g/64)*64 + g%64` 对位测试锁定）。embed 阶段失败 = 本轮 0 向量入库；upsert 阶段部分失败 = 已写批次保留（幂等覆盖）
- **删除风暴断路器（Actions 侧）**：articles.json 读取失败（3 次重试后）→ 空语料会全量 deletes → 断路器：deletes > 存量 50% 且非 forceSync → 拒绝删除（否则文章本体被整目录销毁且不可自愈）。worker 侧防御纵深：article delta deletes > 300（ARTICLE_DELETE_SPIKE）拒绝消费
- **搜索统一混排**：topK 20 单次 query → 按 `m.type ?? 'wiki'` 分流 → 合并单列 score 降序；去重 key `type:slug`（slug 跨分类可撞名）；url 按 type 生成；article snippet 路径 `articles/{category}/{slug}/chunks.json`

### Gotchas（线上实测教训）
> **Warning**: Vectorize `describe().vectorCount` 反映的是**异步处理队列**的已消化数——大规模 upsert 后立即对账会偏小（实测 414 差值，数分钟后收敛），对账前先看 `processedUpToDatetime`。
> **Warning**: 实测规模估算必须以真实语料为准——「日报文章短」的直觉错了一倍以上（259 篇 = 17,248 块，平均 66 块/篇）。分块数 = embed 批次数 = subrequest 主导项。
> **Warning**: slug 跨分类撞名真实存在（`ai-fast-learning-2026-11-28` 双篇，源头标题日期错位）——以 slug 为唯一键的任何 state/去重都要预设撞名行为。

### Tests Required
`wiki-vector.test.ts` 20 系列（259×12 = 3108 块线上同构回归锚）、23 系列（id 字节边界）、16 系列（embed/upsert 两阶段部分失败）；`article-vector.test.ts`（四态/剪枝/断路器/崩溃自愈）。

## 10. `/wiki/ask` AI 问答端点契约（12-24 任务增补，2026-12-25 线上实测；2027-01-01 链首改为 DeepSeek 官方）

### Scope / Trigger
`workers/feishu-blog-sync` 的公开 POST 端点 `/wiki/ask`：RAG 问答（agent 调用 `site_search` 工具 → 流式回答 + 引用来源）。涉及第三方 LLM（OpenAI-compatible）、Workers AI binding、可选 secret、AI SDK（`ai@7`）UI message stream——属基础设施与跨层契约。完整的线上契约表（chunk 表、日志形态、偏差表）在任务工件 `.trellis/tasks/**/12-24-wiki-ai-assistant/design.md` 的 §4.1，本节只记**必须遵守的硬规则与教训**。

### Signatures
- `POST /wiki/ask?lang=zh|en`（公开，无需 SYNC_TOKEN；`lang` 缺省 zh）——请求体 `{ messages }`：AI SDK UI chat request（`useChat` 原生）或简单 `{ role, content }`；问题 = 最后一条 user 消息的文本，2–200 字符
- 响应二态，客户端看 `Content-Type`：`text/event-stream`（AI SDK UI message stream，头 `x-vercel-ai-ui-message-stream: v1`）｜`application/json`（降级 `{ aiEnabled:false, results, total, code:'LLM_UNAVAILABLE' }` 或错误 `{ error, code }`）
- `searchSite(env, query, lang, { maxChunks? }): Promise<SiteHit[]>`（`wiki-search.ts`）——`/wiki/search` 与 agent 工具共用的检索内核，返回已解析命中 + 原始块文本；`/wiki/search` 对外输出继续套自己的 snippet 清洗（逐字节不变）
- `handleWikiAsk(request, env, options?)`（`wiki-ask.ts`）；provider 链与 failover 判定在 `llm-providers.ts`（`KEYED_PROVIDERS`、`openStreamAttempt`、`orderFromLastKnownGood`）；CORS 与令牌桶抽在 `src/lib/cors.ts`、`src/lib/token-bucket.ts`
- env：`DEEPSEEK_API_KEY?`、`ZHIPU_API_KEY?`（都可缺；缺 Key 的 provider 直接跳过）；`AI` binding 作零 Key 兜底。Key 在 `~/.zshrc` 里是 `DEEPSEEK_API_KEY` / `ZHIPU_API_TOKEN`（变量名不一致，取值时注意），worker secret 名以 `KEYED_PROVIDERS[].apiKeyEnv` 为准

### Contracts
- **provider 链**（2027-01-01 起）：① DeepSeek 官方 `deepseek-flash`（`https://api.deepseek.com`，OpenAI 兼容、路径**无 `/v1`**；付费；接口不在 Cloudflare 后面，Worker 可直连）→ ② 智谱 `glm-4.7-flash` → ②′ 智谱 `glm-4.5-flash`（id `zhipu-4.5-flash`，与 ② 同一把 `ZHIPU_API_KEY`，缺 Key 时两条一起跳过）（三家经 `@ai-sdk/openai-compatible`，带工具的 agent）→ ③ Workers AI `@cf/zai-org/glm-4.7-flash`（无工具：原始问题预检索 → 上下文进系统提示）→ 全失败降级纯检索 JSON。从 last-known-good（isolate 内存，记 provider **id** 而非下标）起尝试；记了已不在链里的 id（如旧 isolate 里的 `siliconflow`）按没记住处理、从规范顺序起。此前的链首硅基流动已整体移除，原因见下方 Warning
- **混合思维链模型默认开思维链，必须显式关**：DeepSeek 与智谱都是 `thinking:{type:'disabled'}`、Workers AI `chat_template_kwargs:{enable_thinking:false}`（旧链首硅基流动是 `enable_thinking:false`）。两家外部 provider 的私有参数经 `transformRequestBody` 透传（`@ai-sdk/openai-compatible@3` 的 `providerOptions` 是封闭 zod schema，未知键被剥掉）。不关则 `max_tokens` 被思维链吃光：`finish_reason:length`、正文为空、首字 13s（实测）
- **failover 只能在 Response 创建前判定**：每次尝试先等到「首个内容事件」（text / tool 类 part；reasoning 不算）才建 Response；此前出现 401/403/404/408/429/5xx、网络错误、首内容超时（20s 总时限，不续命）、流结束无内容、模型无视 `tool_choice` → `AbortController` 取消上游、换下一家。SDK 自带重试必须关（`maxRetries: 0`、`streamRetries: 0`），否则 429 会先原地退避
- **提交后失败 → 作答步恢复**：Response 已发出后不能换 provider 重跑 agent；用本请求已检索到的上下文另起一条无工具作答流（有 Key 的候选最多占 2 个名额：其它有 Key 的 → 刚失败的那家一次；**Workers AI 恒为最后一个候选且必选**——它是实测最稳的一家，不能被候选上限截掉；总数上限 3 次），答案作为新的 text part 接在同一条流里，全部失败才发流级 `error`。提交后另有 45s 空闲看门狗
- **每步 `tool_choice`**：第 1 步 `required`（不检索就不能作答；小模型会跳过工具直接作答）→ 中间 `auto` → 最后一步 `none`（ai@7 的 last step 不阻止普通工具，不拦会以空回答收尾）。agent 流第 1 步的 text 不下发（只可能是调工具前的过渡语或违规直答）。**最后一步 `none` 时 tools 仍留在请求里**（SDK 不会摘），模型会照着对话历史里的调用格式把 `<tool_call>site_search<arg_key>…</arg_value></tool_call>` 当正文写出来（线上抓到过，偶发）——所以最后一步的系统提示追加「检索阶段已经结束：已完成 N 次检索，直接作答」，同时由 `ToolCallLeakFilter` 对每个 text part 做流式过滤（标记跨增量也不漏；命中即整段作废 → 作答步恢复，日志 `reason=empty detail=tool-call markup emitted as text`）。每个 text part **开头 32 个字符暂扣**、`text-start` 等到有正文可发才下发：调工具前的过渡语（「我再查一下：」）跟标记一起丢弃，整段只有空白的 text part 不下发，断流时不足 32 字符的半截正文也不下发
- **来源**：data part `data-wiki-sources`、固定 `id:'sources'`、每次发完整快照（客户端按 `(type,id)` 原地覆盖）；条目 `{ n, type, title, path, chunkHeading, url, category? }`；编号与模型看到的编号取自同一张来源表（按 `type:slug` 去重，上限 10）。**必须排在流的 `start` 之后**——客户端状态机（`readUIMessageStream`）在 `start` 前不初始化 message，早到的 data part 被静默丢弃（线上实测：兜底线曾把来源排在 `start` 前，最终消息里没有来源）
- 检索到的块正文只经工具的 `toModelOutput` 给模型；浏览器拿到的 tool part `output` 只有 `{ query, hitCount }`（不随历史回传）
- 护栏：per-IP 5 次/分钟（独立桶）+ 每 isolate 每日 300 次 + 问题 ≤200 字符 + 历史最近 ≤6 条且 ≤3000 字符 + 请求体 ≤32768 字符（`Content-Length` 声明 >131072 字节时不读 body 直接 413）+ `max_tokens 1024`。链首是付费模型：按 IP 与每日上限都是 isolate 内存级、并发下不生效，**账户余额是唯一可靠的费用上限**
- 日志前缀 `[wiki-ask]`：`stage=<agent|workers-ai|recover|degrade> provider=<id> <ok|fail|interrupted> reason=<http_<码>|timeout|empty|aborted|tool_choice|api_error> …`；不含上游原文与 Key（`tool=site_search query="…"` 一行会带模型改写后的查询，是唯一含用户问题片段的日志）
- 依赖：`ai@^7.1.18`、`@ai-sdk/openai-compatible@^3.0.110`、`workers-ai-provider@^4.0.1`（旧名 `workers-ai` 已是空壳；官方替代 `agents` 包依赖极重，不引入）、`zod@^4`。包体 37 KiB → 约 1856 KiB（gzip 326 KiB）

### Validation & Error Matrix

| 条件 | 行为 |
|------|------|
| 请求体非 JSON / 非对象 / `messages` 缺失或为空 | 400 `INVALID_REQUEST` |
| 无 user 消息 / 问题 <2 或 >200 字符 | 400 `QUESTION_INVALID` |
| 请求体 >32768 字符（或 `Content-Length` 声明 >131072 字节） | 413 `PAYLOAD_TOO_LARGE` |
| 非 `POST`/`OPTIONS` | 405 `METHOD_NOT_ALLOWED` |
| 同 IP >5 次/分钟 | 429 `RATE_LIMITED` + `Retry-After: 60`（**真实流量下基本不生效**，见下） |
| 每 isolate 当日 >300 次 | 429 `DAILY_CAP` + `Retry-After: <距下一 UTC 零点秒数>` |
| 有 Key 的 provider 全失败 / 全缺，Workers AI 也失败，检索成功 | 200 降级 JSON（`LLM_UNAVAILABLE`） |
| 以上情形且预检索也失败 | 503 `UNAVAILABLE`（不硬答：空上下文硬答只会得到误导性的「未找到」） |
| 检索服务在工具内失败 | 工具回喂模型一句「检索服务暂时不可用」，不回喂正文；流继续 |
| 恢复前的补检索失败 | 不恢复，客户端收到流级 `error` |
| 链首 DeepSeek 401（Key 无效）/ 402（余额不足）/ 400（模型名错误）/ 429 / 5xx | 首内容之前按 `http_<码>` 切下一家（通用 failover，不特判；粘性让该 isolate 之后从智谱起试） |
| 模型把工具调用标记当正文写出（`<tool_call>…`） | 标记不出站；该 text part 整段作废，按「正常收尾但无正文」走作答步恢复 |
| 客户端断开（`request.signal`） | 立即停止：取消在途上游、不切换、不恢复 |

> **Warning**: isolate 级限流在并发下无效——同 IP 并发 9 个请求全部 200（桶在 isolate 内存，并发请求被分发到不同 isolate）。真限流需 Cloudflare Rate Limiting rule、Workers Rate Limiting binding（需 Paid）或 Durable Object。
> **Warning**: ai@7 每次模型调用都会执行 `AbortSignal.any`；2026-12-25 线上（`compatibility_date = "2024-01-01"`）实测可用。单请求 CPU 实测 35–298 ms，全部 `outcome=ok`——当前套餐的 CPU 上限不是 Free 的 10 ms。
> **Warning**: 智谱 `glm-4.7-flash` 的 429 很常见（1305「访问量过大」与 1302「账户速率限制」都是切换信号）；2026-12-25 晚实测首调 429 约五成，靠兜底线接住——所以链里加了 `glm-4.5-flash`（当晚每次都通）。智谱模型有冷启动：首次内容可达 6–10s，同一 isolate 的后续请求 <1s；上游出字也可能整体变慢（实测一次 40s 才答完，期间无失败）。
> **Warning**: 硅基流动已于 2027-01-01 从链里整体移除，不要再加回来当链首。教训（2026-12-25 ～ 12-27）：① 分国内站（`api.siliconflow.cn`）与国际站（`.com`），账号与 Key 不互通，调错域名只得到 `30014 Token is invalid` / 401，不要据此判断 Key 无效；② 它按**来源 IP** 限 RPM（`429 {"data":null,"message":"RPM limit exceeded"}`），免费和付费模型都一样，而 Worker 访问另一个 Cloudflare 后面的站点时对方看到的来源 IP 是平台固定伪 IP `2a06:98c0:3600::103`——全平台所有 Worker 共用一个限流桶，所以**在 Worker 里换模型、加重试、换付费都无效**；③ 「调得通」不等于「免费」，账号有余额时付费模型照样 200。要稳定用它只能让这一跳从 Cloudflare 之外发出（经 Vercel 函数转发实测可行），或换一家接口不在 Cloudflare 后面的供应商（DeepSeek 官方即此）。**通用教训**：给 Worker 选第三方接口前先看响应头 `server`——是 `cloudflare` 的站点，按 IP 限流的规则会把所有 Worker 当成同一个客户端；本机测试通过不代表线上可用，结论要从边缘网络测（`wrangler dev --remote` 起无绑定的临时探测 worker，测完关掉），并与本机直连做同时刻对照、排除自己并发流量的干扰。
> **Warning**: 链首 DeepSeek 官方的要点（2027-01-01 实测）：接口不在 Cloudflare 后面（`server: openresty`），从 Cloudflare 网络连打 12/12 通过；限流按账号并发（`deepseek-flash` 2500），没有按 IP 的一说。`deepseek-flash` **默认开思考**（强度 high）——带 `tools` 的请求必须回传全部历史 `reasoning_content`，否则 400；本模块不回传 reasoning，所以链首必须保持 `thinking.type=disabled`，不要改成开。报错是 OpenAI 形态（嵌套 `error` 对象）：模型名错误 → 400 `invalid_request_error`、Key 无效 → 401 `authentication_error`、余额不足 → 402；归类只看状态码，都走通用 failover。`required` 下它会一次并发 2 个工具调用（工具并行执行，来源合并只发一次快照）。计费（官方价格页，¥/百万 token）：工作日 9–12、14–18 点全价（输入 ¥2 / 输出 ¥8 / 缓存命中 ¥0.04），其余时段含周末半价（¥1 / ¥4 / ¥0.02）；每问约 6 千输入 + 5 百输出 → 全价约 ¥0.016、半价约 ¥0.008。余额查询 `GET https://api.deepseek.com/user/balance`。真实检索数据上：站内题带日期与 `[n]` 引用作答，检索片段里没有的明细会如实说明；站外题 3 轮 12/12 以「未在站内内容中找到」作答。
> **Warning**: pnpm 11 默认 `minimumReleaseAge` = 1440 分钟；AI SDK 发布频繁，`pnpm add` 会提议往 `pnpm-workspace.yaml` 写 `minimumReleaseAgeExclude`（放宽供应链防护）。改用过门槛的版本，不要加放行清单。

### Good/Base/Bad Cases

- Good：问题 → 首步工具调用（`required`，无过渡语；DeepSeek 常一次并发两路检索）→ `data-wiki-sources` → 带 `[n]` 引用的流式回答 → `finish`；线上 1.7–5.5 s（2027-01-01 DeepSeek 作链首后实测 6 个请求，CPU 147–718 ms）
- Base：第二步 429 → `stage=agent … interrupted reason=http_429 → recover` → 用已检索的上下文由下一家补答，客户端只看到完整回答
- Bad（历史教训，勿重犯）：
  1. 没关思维链 → 正文为空 / 首字十几秒
  2. 来源 data part 排在 `start` 前 → 客户端丢来源
  3. 提交后失败直接报错 → 用户看到半句 +「回答生成中断」（现走作答步恢复）
  4. 不强制首步调工具 → 模型跳过检索直接作答（无据）
  5. SDK 自带重试没关 → 429 时原地退避数秒才切换，抛的还是 `RetryError`
  6. 把 reasoning part 当「已确认内容」→ 没关掉思维链的 provider 在第一条 reasoning 处被锁死
  7. 最后一步禁用工具后不过滤正文 → 模型把 `<tool_call>…` 当回答写出来，流正常收尾，用户看到一串标记（指令只能降概率，过滤才是保证）
  8. 幻觉防线只写一句「不相关就说明未找到」→ 免费小模型（Qwen3-8B）对「用 Python 写快速排序」3/3 用站外知识作答并给无关来源挂 `[1]`；必须写硬成「先逐条核对，不能回答就只答未找到，知道答案也不能答」（2026-12-26 真实检索数据实测；写硬后站外 12/12 拒答、站内 6/6 仍作答，智谱无副作用）
  9. 把 Workers 出口上的 429 当成「免费模型额度小」→ 换付费模型白折腾：限流按来源 IP，付费免费一样；Worker 访问 Cloudflare 后面的站点共用伪 IP `2a06:98c0:3600::103`。先在边缘与本机做同时刻对照再下结论（2026-12-27）

### Tests Required

`src/__tests__/wiki-ask.test.ts`（`npx tsx` 直跑，424 断言）。**判定通过 = 退出码 0 且输出有「通过/失败」汇总行**——无框架时用例悬挂或 `main()` 抛异常会以退出码 0 结束，骨架里要有 `main().catch → 退出码 1` 与「确实跑完」核对。覆盖：provider 规范顺序与各自请求的 `model` / 主机、failover 顺序与粘性（含 400 / 401 / 402 / 429）、首内容超时、提交后恢复（顺序 / 上限 / Workers AI 必选 / 全失败 / 断开 / 补检索）、每步 `tool_choice`（含最后一步追加的指令与仍在请求里的 tools）、幻觉防线硬规则三处提示词都必须带（22e–22g）、DeepSeek 官方主机与路径（`https://api.deepseek.com/chat/completions`，无 `/v1`）及请求体带 `thinking:{type:'disabled'}` 且不含 `enable_thinking`（21a / 21b / 42l / 46c4）、400 / 401 / 402 / 429 的切换（46a–46c8）、`required` 下一次并发两个工具调用（46c5 / 46c6；46n–46q：两路命中**不同**文档时发两张来源快照且后一张是并集、同一查询只检索一次、`arguments` 跨增量能拼回、一路检索失败不影响另一路也不触发恢复）、last-known-good 记了已移除的 `siliconflow` 时回落规范顺序（17i / 17j）、恢复流里真实的 429 路径（56c）、工具调用标记过滤（`ToolCallLeakFilter` 单测：跨增量 / 孤立闭合标记 / 暂扣窗口；集成：三步后泄漏 → 恢复补答、恢复流泄漏 → 下一位候选、过渡语与空白段不下发、断流半截正文）、思维链不判定不下发、历史裁剪、限流与日上限、降级与 503、两种请求形态；全程全局 fetch 哨兵（断言零真实网络调用，并结算「找不到 handler 的上游调用」）。**流结构必须用 ai@7 真实的 `readUIMessageStream` 重放验证**（`terminateOnError: true`）——`data-wiki-sources` 的顺序（晚于 `start`）只有在真实状态机上才测得出来。

### Wrong vs Correct

#### Wrong

```ts
// 1. 流一建立就把来源写出去（早于 start → 客户端状态机丢弃）
execute({ writer }) { writer.write(sourcesChunk(sources)); pump(writer, attempt); }
// 2. 把 reasoning 当作「这家可用」，之后正文为空也切不走
const DECISIVE = new Set(['text-start', 'reasoning-start', 'tool-call']);
// 3. 靠 SDK 重试扛 429（原地退避、抛 RetryError，切换被拖慢）
streamText({ model, messages, tools }); // maxRetries 默认 2
// 4. 用 providerOptions 传厂商私有参数（openai-compatible@3 会剥掉未知键）
streamText({ …, providerOptions: { zhipu: { thinking: { type: 'disabled' } } } });
```

#### Correct

```ts
// 1. 来源在 start 之后、正文之前
if (chunk.type === 'start') { writer.write(chunk); opts.afterStart?.(); }
// 2. 只有 text / tool 类 part 才算已确认内容
const DECISIVE_PART_TYPES = new Set(['text-start', 'text-delta', 'tool-input-start', 'tool-call', /* … */]);
// 3. 关掉 SDK 重试，失败判定与切换全由自己负责
streamText({ model, messages, tools, maxRetries: 0, streamRetries: 0, onError: () => undefined });
// 4. 厂商私有参数经 transformRequestBody 透传进最终请求体
createOpenAICompatible({ name, baseURL, apiKey, transformRequestBody: body => ({ ...body, thinking: { type: 'disabled' } }) });
```
