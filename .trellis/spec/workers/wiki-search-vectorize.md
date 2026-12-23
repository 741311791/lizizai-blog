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
