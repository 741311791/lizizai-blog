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

    // 2. 逐篇消费内嵌 texts：分批 embed（复用 ≤64/批 + 重试）→ 组装向量 → 分批 upsert（≤500/批）
    for (const u of upserts) {
      const texts = Array.isArray(u.texts) ? u.texts : [];
      const vectors: VectorizeVector[] = [];
      for (let i = 0; i < texts.length; i += EMBED_BATCH) {
        const batch = texts.slice(i, i + EMBED_BATCH);
        const embeddings = await embedBatch(env.AI, batch);
        batch.forEach((_, j) => {
          vectors.push({
            id: `article:${u.slug}#${i + j}`, // idx 为全篇块序号，与删除 id 段 0..n-1 对齐
            values: embeddings[j],
            metadata: {
              type: 'article',
              slug: u.slug,
              title: u.title,
              category: u.category,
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
    // 部分失败（含 embed 批次中途遇 50-subrequest 上限类错误）：保留 delta 下轮继续，报告进度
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
  console.log(`[article-reindex] 完成: upserts=${upserts.length} docs / ${processed.upsertedVectors} vectors, deletes=${deletes.length} entries / ${processed.deletedIds} ids`);
  return { ok: true, upserts: upserts.length, deletes: deletes.length, vectors: processed.upsertedVectors };
}
