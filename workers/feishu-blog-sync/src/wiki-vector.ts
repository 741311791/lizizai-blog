/**
 * 向量 reindex（worker 侧，R3）：wiki 与 article 双 delta 消费
 *
 * Actions 同步器把本轮变更写成 delta 文件，本模块消费它们：
 * - blog-data/wiki-vector-delta.json（wiki-sync.ts 产出）：逐文档读 wiki/{slug}/chunks.json
 *   → Workers AI bge-m3 批量 embed → Vectorize upsert / deleteByIds → 成功后删除 delta。
 * - blog-data/article-vector-delta.json（article-vector.ts 产出，texts 内嵌）：免读
 *   chunks.json 直接分批 embed → 向量 id 加 `article:` 命名空间前缀（reindexArticleVectors）。
 *
 * 幂等性：upsert 同 id 覆盖、deleteByIds 对不存在的 id 为 no-op（官方语义，待线上
 * 复核）——因此部分失败保留 delta 文件，下轮重跑同一 delta 收敛到同一结果。
 *
 * 顺序契约：两条线都必须先执行全部 deletes 再执行 upserts——缩容文档（重拉后块数
 * 变少）的剪枝删除 id 段与同文档新向量 id 段重叠，先插后删会误删新向量。
 *
 * 配置：wrangler.toml [ai] binding=AI + [vectorize] binding=VECTORIZE（index
 * lizizai-wiki，1024d/cosine）；零新增 secret、零新 npm 依赖（binding 类型为本地
 * 最小手写声明，只声明用到的面）。
 */

import { type R2Bucket } from './sync';
import { type ArticleVectorDeltaFile } from './article-vector';

// ─── binding 最小类型（手写声明，避免对 @cloudflare/workers-types 版本的泛型面依赖） ───

/** Workers AI binding：只需 run() 的 bge-m3 输入/输出形状 */
export interface AiBinding {
  run(model: string, input: { text: string[] }): Promise<{ data?: number[][] }>;
}

export interface VectorizeVector {
  id: string;
  values: number[];
  metadata?: Record<string, string | number | boolean>;
}

/** query 单条命中（Phase 3 /wiki/search 用；returnMetadata:'all' 时 metadata 为全量） */
export interface VectorizeMatch {
  id: string;
  score: number;
  metadata?: Record<string, string | number | boolean>;
}

/** Vectorize binding：只需 upsert / deleteByIds / describe / query（describe 返回形状待线上复核） */
export interface VectorizeBinding {
  upsert(vectors: VectorizeVector[]): Promise<{ mutationId?: string }>;
  deleteByIds(ids: string[]): Promise<{ mutationId?: string }>;
  describe(): Promise<{ dimensions: number; vectorCount: number; processedUpToDatetime?: string; processedUpToMutation?: string; vectorType?: string }>;
  // Phase 3 查询面（仅类型声明，reindex/debug 路径不调用，行为零变更）
  // binding 签名：vector 首参、选项次参（线上实测单对象入参报 0 dimensions）
  query(
    vector: number[],
    options?: { topK?: number; returnValues?: boolean; returnMetadata?: 'none' | 'all' | 'indexed' }
  ): Promise<{ matches?: VectorizeMatch[]; count?: number }>;
}

// ─── 数据契约（与 wiki-sync.ts 的 delta 落盘 / chunks.json 对应） ───

/** wiki-vector-delta.json（Actions 侧 performWikiSync 写入，消费成功即删除） */
export interface WikiVectorDelta {
  generatedAt: string;
  upserts: Array<{ nodeToken: string; slug: string; title: string; chunkCount: number; path: string[] }>;
  deletes: Array<{ nodeToken: string; slug: string; title: string; chunkCount: number }>;
}

/** chunks.json 条目（Actions 侧 chunkMarkdown 输出） */
export interface WikiChunk {
  idx: number;
  text: string;
  heading: string;
}

export interface ReindexEnv {
  R2: R2Bucket;
  AI: AiBinding;
  VECTORIZE: VectorizeBinding;
  R2_BASE_PATH: string;
}

export interface ReindexResult {
  ok: boolean;
  upserts: number; // 消费的 upsert 文档数
  deletes: number; // 消费的 delete 条目数
  vectors: number; // 本轮实际 upsert 的向量总数
  error?: string;
  processed?: { upsertedDocs: number; upsertedVectors: number; deletedIds: number };
}

/**
 * reindexArticleVectors 结果（分片消费协议）：ok=true 仅代表「本片成功」，
 * remaining>0 表示 delta 已回写为剩余部分、待下一次 /wiki/reindex 继续消费。
 */
export interface ArticleReindexResult extends ReindexResult {
  /** 本片写入向量数（=vectors；workflow 循环与对账用的显式字段） */
  consumedVectors: number;
  /** 剩余未消费 upsert 篇数（0 = delta 已全部消费并删除） */
  remaining: number;
}

// 批量上限（官方建议值/保守值；Workers AI 单请求批量与 Vectorize 单次 upsert 上限
// 待线上实测确认后可调大，见任务 research §7 与 design.md §9）：
// - embed 单请求 64 条
// - upsert 单请求 500 条（官方建议 ≤1000）
// - deleteByIds 单请求 1000 条
const EMBED_BATCH = 64;
const UPSERT_BATCH = 500;
const DELETE_BATCH = 1000;
// embed 聚合批次的消费并发度：子请求总数不变（仍等于批次数），只压墙钟——首轮线上实测
// 串行 130s+ 撞 Actions curl --max-time 120（curl (28) timeout）。3 为保守值，过高怕触发
// Workers AI 每分钟限流
const EMBED_CONCURRENCY = 3;
const EMBED_MODEL = '@cf/baai/bge-m3';

/** 按块数生成该文档的全部向量 id：{nodeToken}#{0..n-1}（n≤0 → 空数组） */
export function chunkIds(nodeToken: string, chunkCount: number): string[] {
  const n = Number.isFinite(chunkCount) && chunkCount > 0 ? Math.floor(chunkCount) : 0;
  return Array.from({ length: n }, (_, i) => `${nodeToken}#${i}`);
}

/** 批量 embed：失败重试 1 次；返回条数必须与输入一致（不一致视为失败进入重试） */
async function embedBatch(ai: AiBinding, texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) { // 首次 + 重试 1 次
    try {
      const res = await ai.run(EMBED_MODEL, { text: texts });
      if (!res?.data || !Array.isArray(res.data) || res.data.length !== texts.length) {
        throw new Error(`embed 返回条数异常: 期望 ${texts.length}，实际 ${res?.data?.length ?? 'null'}`);
      }
      return res.data;
    } catch (err) {
      lastErr = err;
      if (attempt === 1) console.warn(`[wiki-reindex] embed 失败，重试 1 次: ${err}`);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** 读并解析 delta 文件；不存在返回 null（无待处理变更）。解析失败抛错由调用方兜底 */
async function loadDelta<T>(r2: R2Bucket, key: string): Promise<T | null> {
  const obj = await r2.get(key);
  if (!obj) return null;
  return JSON.parse(new TextDecoder().decode(await obj.arrayBuffer())) as T;
}

/**
 * 消费 wiki-vector-delta.json：先删后插 → 全部成功删 delta 返回计数；
 * 任何失败保留 delta 返回 ok:false（HTTP 侧映射 500），processed 带已完成进度。
 * 重跑同一 delta 幂等：upsert 覆盖同 id、delete 缺 id 为 no-op。
 */
export async function reindexWikiVectors(env: ReindexEnv): Promise<ReindexResult> {
  const base = env.R2_BASE_PATH || 'blog-data';
  const deltaKey = `${base}/wiki-vector-delta.json`;

  let delta: WikiVectorDelta | null;
  try {
    delta = await loadDelta<WikiVectorDelta>(env.R2, deltaKey);
  } catch (err) {
    return { ok: false, error: `delta 读取/解析失败（保留待排查）: ${err}`, upserts: 0, deletes: 0, vectors: 0 };
  }
  if (!delta) return { ok: true, upserts: 0, deletes: 0, vectors: 0 };

  const upserts = delta.upserts ?? [];
  const deletes = delta.deletes ?? [];
  if (upserts.length === 0 && deletes.length === 0) {
    await env.R2.delete(deltaKey); // 空 delta 是脏文件：顺手清掉
    return { ok: true, upserts: 0, deletes: 0, vectors: 0 };
  }

  const processed = { upsertedDocs: 0, upsertedVectors: 0, deletedIds: 0 };

  try {
    // 1. 先删后插（顺序契约见文件头）
    for (const d of deletes) {
      const ids = chunkIds(d.nodeToken, d.chunkCount);
      for (let i = 0; i < ids.length; i += DELETE_BATCH) {
        const batch = ids.slice(i, i + DELETE_BATCH);
        await env.VECTORIZE.deleteByIds(batch);
        processed.deletedIds += batch.length;
      }
    }

    // 2. 逐文档读 chunks → 分批 embed → 分批 upsert
    for (const u of upserts) {
      const obj = await env.R2.get(`${base}/wiki/${u.slug}/chunks.json`);
      if (!obj) throw new Error(`chunks.json 不存在: wiki/${u.slug}/chunks.json（nodeToken=${u.nodeToken}）`);
      const parsed = JSON.parse(new TextDecoder().decode(await obj.arrayBuffer())) as { chunks?: WikiChunk[] };
      const chunks = parsed.chunks ?? [];

      const vectors: VectorizeVector[] = [];
      for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
        const batch = chunks.slice(i, i + EMBED_BATCH);
        const embeddings = await embedBatch(env.AI, batch.map(c => c.text));
        batch.forEach((c, j) => {
          vectors.push({
            id: `${u.nodeToken}#${c.idx}`,
            values: embeddings[j],
            metadata: {
              slug: u.slug,
              title: u.title,
              path: (u.path ?? []).join(' › '), // Phase 3 查询响应与前端面包屑直接可用
              nodeToken: u.nodeToken,
              chunkIdx: c.idx,
            },
          });
        });
      }

      for (let i = 0; i < vectors.length; i += UPSERT_BATCH) {
        await env.VECTORIZE.upsert(vectors.slice(i, i + UPSERT_BATCH));
      }
      processed.upsertedDocs++;
      processed.upsertedVectors += vectors.length;
    }
  } catch (err) {
    // 部分失败：保留 delta（下轮重试幂等），报告已完成进度
    return {
      ok: false,
      error: String(err),
      upserts: upserts.length,
      deletes: deletes.length,
      vectors: processed.upsertedVectors,
      processed,
    };
  }

  // 3. 全部成功：消费完毕，清空 delta
  await env.R2.delete(deltaKey);
  console.log(`[wiki-reindex] 完成: upserts=${upserts.length} docs / ${processed.upsertedVectors} vectors, deletes=${deletes.length} entries / ${processed.deletedIds} ids`);
  return { ok: true, upserts: upserts.length, deletes: deletes.length, vectors: processed.upsertedVectors };
}

// ─── article 向量消费（12-22 全站向量化 R3：消费 article-vector-delta.json，texts 内嵌） ───

/**
 * article delta 删除尖峰保险丝（防御纵深，Actions 侧 50% 断路器之外的第二道闸）：
 * 257 篇总量下单轮正常删除不可能超过该值；超过视为语料/state 异常（如 articles.json
 * 读取损坏被按空语料误判全量消失），拒绝消费 article 部分，delta 保留待人工确认。
 * 与 wiki 消费互不影响（分侧独立成功态）。
 */
const ARTICLE_DELETE_SPIKE = 300;

/**
 * 分片块数预算（游标续传协议）：每次 /wiki/reindex 只消费「一片」upserts，按块数从
 * 顺序取整篇入片。300 块 → embed ceil(300/64)=5 批 + upsert 1 批 + 固定开销 ~5
 * ≈ 11 子请求，且单片 CPU/内存轻量。
 * 线上实测依据（两轮教训）：① 259 篇长日报实际 ≈ 3100+ 块，逐篇 embed = 259 子请求
 * 破 50 上限；② 聚合修复后单片 1500 块（24 embed 批 + 2.5MB JSON 解析 + 大数组组装）
 * 又触发免费层 CPU/资源 503——单片必须足够轻，靠 workflow 循环调用补量
 * （feishu-sync.yml reindex 步骤按 .articles.remaining 驱动，上限 40 轮）。
 */
const SLICE_CHUNK_BUDGET = 300;

// ─── article 向量 id（线上 40008 实测教训：Vectorize id 上限 64 字节，UTF-8 口径） ───

/**
 * slug 部分的字节预算：'article:'(8) + slug + '#'(1) + idx(≤4 位) ≤ 64 → slug ≤ 51 字节，
 * 取 40 留余量。slugifyWiki 保留中文（UTF-8 每汉字 3 字节），长标题文章的 slug 轻松超限
 * ——线上实测 VECTOR_UPSERT_ERROR (40008) id too long; max is 64 bytes, got 72 bytes，
 * 剩余 20 篇长 slug 文档 upsert 恒失败 → delta 卡死。
 */
const ARTICLE_ID_SLUG_MAX_BYTES = 40;

/** FNV-1a 32 位（指定种子，按 UTF-8 字节迭代）：纯同步、无 crypto 依赖（worker 与 tsx 测试环境均可运行） */
function fnv1a32(s: string, seed: number): number {
  let h = seed >>> 0;
  for (const b of new TextEncoder().encode(s)) {
    h ^= b;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * slug → 13 位小写十六进制确定性短哈希（两个不同种子的 FNV-1a 32 位拼接取前 13 字符
 * = 52bit）：259 篇碰撞概率 ≈ 7e-12 ≈ 0，1 万篇 ≈ 1e-8。同 slug 恒得同 hash
 * （幂等覆盖与删除对齐的前提）。
 */
export function articleIdHash(slug: string): string {
  const a = fnv1a32(slug, 0x811c9dc5);
  const b = fnv1a32(slug, 0xdeadbeef);
  return (a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0')).slice(0, 13);
}

/**
 * article 向量 id 前缀（upsert 与 delete 段共用同一函数——对齐由构造保证）：
 * - slug ≤ 40 字节 → `article:{slug}`：与存量已入库向量 id 形态完全一致（短 slug 的
 *   已入库向量零迁移，后续更新/剪枝照常按同 id 覆盖与摘除，不产生孤儿向量）
 * - slug 超 40 字节 → `article:{hash}`：完整 id 最长 8+13+1+4 = 26 字节 ✓
 * metadata.slug 恒为真实 slug（搜索路由/分类徽标/前端跳转不受 id 形态影响）。
 */
export function articleVectorPrefix(slug: string): string {
  return new TextEncoder().encode(slug).length <= ARTICLE_ID_SLUG_MAX_BYTES
    ? `article:${slug}`
    : `article:${articleIdHash(slug)}`;
}

/**
 * 消费 article-vector-delta.json（分片消费 + 游标续传协议）。
 * 线上实测依据：语料 259 篇长日报实际 ≈ 3100+ 块，聚合修复（全局分批 + 并发 3）后仍
 * Too many subrequests（processed 0 死在 embed 阶段）——免费层 50 subrequest/请求下
 * 任何单次调用式方案都无解，故每次调用只消费「一片」（SLICE_CHUNK_BUDGET 预算切片），
 * 成功后把剩余部分重写回 delta（游标续传），由 workflow 循环调用直到 remaining=0。
 *
 * 单次调用流程：
 * 0. 分片：从 upserts 顺序取整篇直到再加一篇超预算；单篇超预算独占一片（其块数有限，
 *    本片 embed 批次 = ceil(单篇块数/64)，仍远低于上限）
 * 1. deletes 先行一次性全消费（先删后插顺序契约同 wiki；量小，Actions 断路器保证占比安全）
 * 2. 本片 texts 跨篇聚合（docSpans 记录每篇全局区间 {u, start, count}，批次数按块数算
 *    与篇数无关——首轮线上教训：逐篇 embed 259 篇 = 259 次子请求）
 * 3. 全局 ≤64/批分批 → 并发 3 worker 池（cursor 领取 + Promise.all；子请求总数不变，
 *    墙钟 ÷3——二轮线上教训：串行墙钟撞 Actions curl 超时）
 * 4. 向量组装：全局序号 g → 批次 floor(g/EMBED_BATCH) / 批内 g%EMBED_BATCH 映射回
 *    embedding；向量 id 用篇内序号 j（{前缀}#{j}，前缀 = articleVectorPrefix(slug)，
 *    与 delete id 段 0..n-1 对齐不变）
 * 5. ≤500/批 upsert
 * 6. 游标续传：全部消费完 → 删 delta（remaining=0）；否则重写 delta 为剩余部分
 *    （deletes 已全消费置空）→ remaining=rest.length，ok=true
 * 7. 本片失败 → delta 重写为「本片未完成篇 + 未消费 rest」（已成功篇摘除，幂等重跑不
 *    重复）→ ok:false 保留待续；回写自身失败也 ok:false（delta 原样保留，下轮整片重试）
 * - 内存核算（单片 1500 块）：× 1024 floats ≈ JS 数组 ~12MB × 2（batchEmbeddings +
 *   vectors）≈ 25MB < 128MB worker 内存 ✓
 * - wiki 线保持逐篇模式不动（wiki 文档小、量少，无此问题）
 *
 * 幂等性：upsert 同 id 覆盖、deleteByIds 对不存在的 id 为 no-op——任何中断重跑收敛。
 *
 * 与 reindexWikiVectors 的差异：
 * - upsert 文本直接取 delta 内嵌 texts，不读 chunks.json（Actions 侧已内嵌）
 * - 向量 id 加 `article:` 命名空间前缀（`{前缀}#{idx}`，前缀 = articleVectorPrefix(slug)：
 *   短 slug（≤40 字节）用原 slug——与存量已入库向量 id 形态一致、零迁移；超限 slug 用
 *   13 位确定性短哈希（线上 40008 实测：Vectorize id 上限 64 字节，中文 slug UTF-8 膨胀）。
 *   slug 已 slugify 不含 `#`；与 wiki `{nodeToken}#{idx}` 隔离；搜索端按 metadata type
 *   分流、缺省判 wiki）
 * - metadata = {type:'article', slug, title, category}（搜索响应透传 category 做分类徽标）
 */
export async function reindexArticleVectors(env: ReindexEnv): Promise<ArticleReindexResult> {
  const base = env.R2_BASE_PATH || 'blog-data';
  const deltaKey = `${base}/article-vector-delta.json`;

  let delta: ArticleVectorDeltaFile | null;
  try {
    delta = await loadDelta<ArticleVectorDeltaFile>(env.R2, deltaKey);
  } catch (err) {
    return { ok: false, error: `article delta 读取/解析失败（保留待排查）: ${err}`, upserts: 0, deletes: 0, vectors: 0, consumedVectors: 0, remaining: 0 };
  }
  if (!delta) return { ok: true, upserts: 0, deletes: 0, vectors: 0, consumedVectors: 0, remaining: 0 };

  const upserts = delta.upserts ?? [];
  const deletes = delta.deletes ?? [];
  if (upserts.length === 0 && deletes.length === 0) {
    await env.R2.delete(deltaKey); // 空 delta 是脏文件：顺手清掉（同 wiki 语义）
    return { ok: true, upserts: 0, deletes: 0, vectors: 0, consumedVectors: 0, remaining: 0 };
  }

  // 删除尖峰保险丝：超限拒绝消费（delta 原样保留，wiki 消费不受影响）
  if (deletes.length > ARTICLE_DELETE_SPIKE) {
    return {
      ok: false,
      error: `article delta deletes=${deletes.length} 超过删除尖峰保险丝（>${ARTICLE_DELETE_SPIKE}），疑似语料/state 异常，拒绝消费；delta 保留待人工确认`,
      upserts: upserts.length,
      deletes: deletes.length,
      vectors: 0,
      consumedVectors: 0,
      remaining: upserts.length, // 未消费任何 upsert
    };
  }

  // 0. 分片切片：从 upserts 顺序取整篇直到再加一篇超块数预算；单篇超预算独占一片
  //    （本片 embed 批次 = ceil(本片块数/64)，与篇数无关，见 SLICE_CHUNK_BUDGET 注释）
  let sliceEnd = 0;
  let sliceChunks = 0;
  for (let i = 0; i < upserts.length; i++) {
    const n = Array.isArray(upserts[i].texts) ? upserts[i].texts.length : 0;
    if (sliceEnd > 0 && sliceChunks + n > SLICE_CHUNK_BUDGET) break;
    sliceEnd = i + 1;
    sliceChunks += n;
  }
  const slice = upserts.slice(0, sliceEnd);
  const rest = upserts.slice(sliceEnd); // 游标续传：本轮不消费，成功后回写 delta

  const processed = { upsertedDocs: 0, upsertedVectors: 0, deletedIds: 0 };
  // 聚合结构声明在 try 外（catch 报告进度/游标用；错误早于聚合时保持空数组）
  const docSpans: Array<{ u: (typeof upserts)[number]; start: number; count: number }> = [];
  const allTexts: string[] = [];
  let deletesFullyConsumed = false; // 失败回写游标时决定 deletes 是否保留（未全消费则原样保留）

  try {
    // 1. deletes 先行一次性全消费（先删后插顺序契约同 wiki：缩容剪枝的旧 id 段与同文章
    //    新 id 段重叠，先插后删会误删新向量；量小，一次性全消费不占分片预算）
    for (const d of deletes) {
      const ids = chunkIds(articleVectorPrefix(d.slug), d.chunkCount);
      for (let i = 0; i < ids.length; i += DELETE_BATCH) {
        const batch = ids.slice(i, i + DELETE_BATCH);
        await env.VECTORIZE.deleteByIds(batch);
        processed.deletedIds += batch.length;
      }
    }
    deletesFullyConsumed = true;

    // 2. 本片跨篇聚合 texts：顺序拼接 + 每篇的全局区间
    //    （逐篇 embed 是首轮线上实测的翻车点，见函数头注释）
    let spanCursor = 0;
    for (const u of slice) {
      const texts = Array.isArray(u.texts) ? u.texts : [];
      docSpans.push({ u, start: spanCursor, count: texts.length });
      for (const t of texts) allTexts.push(t);
      spanCursor += texts.length;
    }

    // 3. 全局分批（≤64/批）→ 并发 3 worker 池消费：cursor 领取 + Promise.all；
    //    JS 单线程 cursor++ 无竞态。embed 全部成功才进入 upsert——embed 失败则本轮 0 向量入库
    const batches: string[][] = [];
    for (let i = 0; i < allTexts.length; i += EMBED_BATCH) {
      batches.push(allTexts.slice(i, i + EMBED_BATCH));
    }
    const batchEmbeddings: number[][][] = new Array(batches.length);
    let batchCursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(EMBED_CONCURRENCY, batches.length) }, async () => {
        while (batchCursor < batches.length) {
          const i = batchCursor++;
          batchEmbeddings[i] = await embedBatch(env.AI, batches[i]);
        }
      })
    );

    // 4. 组装向量：全局序号 g → 批次 floor(g/EMBED_BATCH)/批内 g%EMBED_BATCH 映射回
    //    embedding；id 用篇内序号 j（与删除 id 段 0..n-1 对齐），metadata 契约不变
    const vectors: VectorizeVector[] = [];
    for (const span of docSpans) {
      for (let j = 0; j < span.count; j++) {
        const g = span.start + j;
        vectors.push({
          id: `${articleVectorPrefix(span.u.slug)}#${j}`,
          values: batchEmbeddings[Math.floor(g / EMBED_BATCH)][g % EMBED_BATCH],
          metadata: {
            type: 'article',
            slug: span.u.slug,
            title: span.u.title,
            category: span.u.category,
          },
        });
      }
    }

    // 5. 全量向量数组 ≤500/批 upsert（进度随批累计：upsert 阶段失败时已写批次保留，重跑幂等）
    for (let i = 0; i < vectors.length; i += UPSERT_BATCH) {
      const batch = vectors.slice(i, i + UPSERT_BATCH);
      await env.VECTORIZE.upsert(batch);
      processed.upsertedVectors += batch.length;
    }
    processed.upsertedDocs = slice.length;
  } catch (err) {
    // 部分失败（含 embed 批次中途遇 50-subrequest 上限类错误）→ 游标回写后 ok:false 保留待续。
    // embed 阶段失败 → 本轮 0 向量入库（聚合语义：embed 全部完成才 upsert）；upsert 阶段
    // 失败 → 已写批次保留（幂等覆盖同 id）。delta 重写为「本片未完成篇 + 未消费 rest」
    // （已成功篇摘除——重跑不重复消费）；deletes 未全消费则原样保留（全消费则摘除）。
    const undoneDocs = docSpans.filter(s => s.start + s.count > processed.upsertedVectors).map(s => s.u);
    const carryUpserts = [...undoneDocs, ...rest];
    const carryDeletes = deletesFullyConsumed ? [] : deletes;
    let rewriteNote = '';
    try {
      await env.R2.put(
        deltaKey,
        JSON.stringify({ generatedAt: delta.generatedAt, upserts: carryUpserts, deletes: carryDeletes }, null, 2),
        { httpMetadata: { contentType: 'application/json' } },
      );
    } catch (putErr) {
      // 回写失败：delta 原样保留 → 下轮整片重试（upsert 同 id 覆盖，幂等无害）
      rewriteNote = `；游标回写失败（delta 原样保留，下轮整片重试幂等）: ${putErr}`;
    }
    const upsertedDocs = docSpans.filter(s => s.start + s.count <= processed.upsertedVectors).length;
    return {
      ok: false,
      error: `${String(err)}${rewriteNote}`,
      upserts: slice.length,
      deletes: deletes.length,
      vectors: processed.upsertedVectors,
      consumedVectors: processed.upsertedVectors,
      remaining: carryUpserts.length,
      processed: { upsertedDocs, upsertedVectors: processed.upsertedVectors, deletedIds: processed.deletedIds },
    };
  }

  // 6. 游标续传：全部消费完 → 删 delta（remaining=0）；否则重写 delta 为剩余部分
  //    （deletes 已全消费置空），workflow 循环按 remaining 驱动下一片
  if (rest.length === 0) {
    await env.R2.delete(deltaKey);
  } else {
    await env.R2.put(
      deltaKey,
      JSON.stringify({ generatedAt: delta.generatedAt, upserts: rest, deletes: [] }, null, 2),
      { httpMetadata: { contentType: 'application/json' } },
    );
  }
  console.log(`[article-reindex] 片消费完成: 本片 ${slice.length} 篇 / ${sliceChunks} 块 (embed ${Math.ceil(sliceChunks / EMBED_BATCH)} 批 × 并发${EMBED_CONCURRENCY}), deletes=${deletes.length} entries / ${processed.deletedIds} ids, 剩余 ${rest.length} 篇`);
  return {
    ok: true,
    upserts: slice.length,
    deletes: deletes.length,
    vectors: processed.upsertedVectors,
    consumedVectors: processed.upsertedVectors,
    remaining: rest.length,
  };
}
