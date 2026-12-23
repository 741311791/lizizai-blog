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

/** reindexArticleVectors 结果（与 ReindexResult 同形：/wiki/reindex 分侧合并响应） */
export type ArticleReindexResult = ReindexResult;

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
 * 消费 article-vector-delta.json：先删后插 → 全部成功删 delta 返回计数；任何失败保留
 * delta 返回 ok:false（HTTP 侧映射 500），processed 带已完成进度。重跑同一 delta 幂等。
 *
 * embed 采用「跨篇聚合 + 全局分批 + 受限并发」——首轮线上实测教训：初版逐篇 embed，
 * 259 篇 = 259 次 AI.run 子请求，① 超免费层 50 subrequest 上限中途报错，② 串行墙钟
 * 130s+ 撞 Actions curl --max-time 120（curl (28) timeout）。正确形态：
 * - 循环前把全部 upserts 的 texts 顺序拼接为 allTexts，并以 docSpans 记录每篇的全局区间
 *   {u, start, count}——批次数按总块数算（≤64/批，1500 块 ≈ 24 批），与篇数无关
 * - 并发 3 worker 池消费批次（cursor 领取 + Promise.all；JS 单线程无竞态）：子请求总数
 *   不变，墙钟 ÷3
 * - 向量组装：全局序号 g → 批次 floor(g/EMBED_BATCH) / 批内 g%EMBED_BATCH 映射回
 *   embedding；向量 id 用篇内序号 j（article:{slug}#{j}，与 delete id 段 0..n-1 对齐不变）
 * - 内存核算：1500 chunks × 1024 floats ≈ JS 数组 ~12MB × 2（batchEmbeddings + vectors）
 *   ≈ 25MB < 128MB worker 内存 ✓
 * - wiki 线保持逐篇模式不动（wiki 文档小、量少，无此问题）
 *
 * 与 reindexWikiVectors 的差异：
 * - upsert 文本直接取 delta 内嵌 texts，不读 chunks.json（Actions 侧已内嵌——免费层
 *   50 subrequest/请求约束的解法：全量首轮 257 篇 ≈ 1500 块 → ~24 embed 批 + ~3 upsert 批
 *   + 2 次 R2 读写 ≈ 30 subrequests）
 * - 向量 id 加 `article:` 命名空间前缀（`article:{slug}#{idx}`，slug 已 slugify 不含 `#`，
 *   与 wiki `{nodeToken}#{idx}` 隔离；wiki 向量不迁移，搜索端按 metadata type 分流、缺省判 wiki）
 * - metadata = {type:'article', slug, title, category}（搜索响应透传 category 做分类徽标）
 */
export async function reindexArticleVectors(env: ReindexEnv): Promise<ArticleReindexResult> {
  const base = env.R2_BASE_PATH || 'blog-data';
  const deltaKey = `${base}/article-vector-delta.json`;

  let delta: ArticleVectorDeltaFile | null;
  try {
    delta = await loadDelta<ArticleVectorDeltaFile>(env.R2, deltaKey);
  } catch (err) {
    return { ok: false, error: `article delta 读取/解析失败（保留待排查）: ${err}`, upserts: 0, deletes: 0, vectors: 0 };
  }
  if (!delta) return { ok: true, upserts: 0, deletes: 0, vectors: 0 };

  const upserts = delta.upserts ?? [];
  const deletes = delta.deletes ?? [];
  if (upserts.length === 0 && deletes.length === 0) {
    await env.R2.delete(deltaKey); // 空 delta 是脏文件：顺手清掉（同 wiki 语义）
    return { ok: true, upserts: 0, deletes: 0, vectors: 0 };
  }

  // 删除尖峰保险丝：超限拒绝消费（delta 保留，wiki 消费不受影响）
  if (deletes.length > ARTICLE_DELETE_SPIKE) {
    return {
      ok: false,
      error: `article delta deletes=${deletes.length} 超过删除尖峰保险丝（>${ARTICLE_DELETE_SPIKE}），疑似语料/state 异常，拒绝消费；delta 保留待人工确认`,
      upserts: upserts.length,
      deletes: deletes.length,
      vectors: 0,
    };
  }

  const processed = { upsertedDocs: 0, upsertedVectors: 0, deletedIds: 0 };
  // 跨篇聚合结构声明在 try 外（catch 报告进度用；错误早于聚合时保持空数组）
  const docSpans: Array<{ u: (typeof upserts)[number]; start: number; count: number }> = [];
  const allTexts: string[] = [];

  try {
    // 1. 先删后插（顺序契约同 wiki：缩容剪枝的旧 id 段与同文章新 id 段重叠，先插后删会误删新向量）
    for (const d of deletes) {
      const ids = chunkIds(`article:${d.slug}`, d.chunkCount);
      for (let i = 0; i < ids.length; i += DELETE_BATCH) {
        const batch = ids.slice(i, i + DELETE_BATCH);
        await env.VECTORIZE.deleteByIds(batch);
        processed.deletedIds += batch.length;
      }
    }

    // 2. 跨篇聚合 texts：全部 upserts 的 texts 顺序拼接 + 每篇的全局区间
    //    （逐篇 embed 是首轮线上实测的翻车点，见函数头注释）
    let spanCursor = 0;
    for (const u of upserts) {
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
          id: `article:${span.u.slug}#${j}`,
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
    processed.upsertedDocs = upserts.length;
  } catch (err) {
    // 部分失败（含 embed 批次中途遇 50-subrequest 上限类错误）：保留 delta 下轮继续。
    // embed 阶段失败 → 本轮 0 向量入库；upsert 阶段失败 → 已写批次保留（幂等覆盖同 id）。
    // upsertedDocs = 区间被已写向量完全覆盖的篇数（向量按文档序组装，可用全局计数推断）
    const upsertedDocs = docSpans.filter(s => s.start + s.count <= processed.upsertedVectors).length;
    return {
      ok: false,
      error: String(err),
      upserts: upserts.length,
      deletes: deletes.length,
      vectors: processed.upsertedVectors,
      processed: { upsertedDocs, upsertedVectors: processed.upsertedVectors, deletedIds: processed.deletedIds },
    };
  }

  // 6. 全部成功：消费完毕，清空 delta
  await env.R2.delete(deltaKey);
  console.log(`[article-reindex] 完成: upserts=${upserts.length} docs / ${processed.upsertedVectors} vectors (embed ${Math.ceil(allTexts.length / EMBED_BATCH)} 批 × 并发${EMBED_CONCURRENCY}), deletes=${deletes.length} entries / ${processed.deletedIds} ids`);
  return { ok: true, upserts: upserts.length, deletes: deletes.length, vectors: processed.upsertedVectors };
}
