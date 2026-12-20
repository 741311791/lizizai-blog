/**
 * Wiki 向量 reindex（worker 侧，R3）
 *
 * Actions 同步器（wiki-sync.ts）把本轮变更写成 blog-data/wiki-vector-delta.json；
 * 本模块消费它：逐文档读 wiki/{slug}/chunks.json → Workers AI bge-m3 批量 embed
 * → Vectorize upsert / deleteByIds → 全部成功后删除 delta 文件。
 *
 * 幂等性：upsert 同 id 覆盖、deleteByIds 对不存在的 id 为 no-op（官方语义，待线上
 * 复核）——因此部分失败保留 delta 文件，下轮重跑同一 delta 收敛到同一结果。
 *
 * 顺序契约：必须先执行全部 deletes 再执行 upserts——缩容文档（重拉后块数变少）的
 * 剪枝删除 id 段与同文档新向量 id 段重叠，先插后删会误删新向量。
 *
 * 配置：wrangler.toml [ai] binding=AI + [vectorize] binding=VECTORIZE（index
 * lizizai-wiki，1024d/cosine）；零新增 secret、零新 npm 依赖（binding 类型为本地
 * 最小手写声明，只声明用到的面）。
 */

import { type R2Bucket } from './sync';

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
async function loadDelta(r2: R2Bucket, key: string): Promise<WikiVectorDelta | null> {
  const obj = await r2.get(key);
  if (!obj) return null;
  return JSON.parse(new TextDecoder().decode(await obj.arrayBuffer())) as WikiVectorDelta;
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
    delta = await loadDelta(env.R2, deltaKey);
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
