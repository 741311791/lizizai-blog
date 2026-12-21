/**
 * Wiki 语义搜索查询端点（worker 侧，R5，Phase 3）
 *
 * GET /wiki/search?q=&lang=zh（公开，无需 SYNC_TOKEN）：
 *   校验/限流 → embed(query) → Vectorize topK → 按 slug 去重取最高分块
 *   → R2 chunks.json 取片段 → {query, results[], total}
 *
 * 与 reindex（wiki-vector.ts）共享 binding 与向量契约：
 *   向量 id = {nodeToken}#{chunkIdx}，metadata = {slug,title,path,nodeToken,chunkIdx}（path 为 " › " join 的字符串）。
 *
 * 线上未验证点（实现时保守处理，报告已标注）：
 *   - query + returnMetadata:'all' 的实际返回形状 → metadata 缺失时按 id 解析
 *     nodeToken/chunkIdx，从 wiki.json 重建 title/path/slug 兜底（单次 R2 读）。
 *
 * CORS：白名单（生产域 + 本地 dev），预检 OPTIONS 204。
 * 限流：per-IP 内存令牌桶（isolate 级，简单防刷；重启/换 isolate 即重置——MVP 可接受）。
 */

import { type R2Bucket } from './sync';
import { type AiBinding, type VectorizeBinding, type WikiChunk } from './wiki-vector';

export interface WikiSearchEnv {
  R2: R2Bucket;
  AI: AiBinding;
  VECTORIZE: VectorizeBinding;
  R2_BASE_PATH: string;
}

// ─── 常量 ───

const EMBED_MODEL = '@cf/baai/bge-m3';
const TOP_K = 8;
const MIN_SCORE = 0.2; // 低分过滤：防无关命中；全被过滤则返回空数组（不为凑数放宽）
const SNIPPET_LEN = 120;
const MIN_QUERY_LEN = 2;
const LANG_WHITELIST = ['zh', 'en'] as const;

/** CORS 白名单：生产域精确匹配 + 本地 dev 主机名不限端口（dev server 端口可能漂移，如 3001） */
const CORS_ORIGINS = new Set([
  'https://lizizai.xyz',
  'https://www.lizizai.xyz',
]);
const CORS_LOCAL_HOSTS = new Set(['localhost', 'cover.localhost', '127.0.0.1']);

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return false;
  if (CORS_ORIGINS.has(origin)) return true;
  try {
    const u = new URL(origin);
    return u.protocol === 'http:' && CORS_LOCAL_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/** 令牌桶：10 次/分钟/IP */
const RATE_LIMIT = 10;
const RATE_WINDOW_MS = 60_000;
const RATE_BUCKETS_MAX = 5_000; // 超过则清理满桶，防 Map 无界增长

// ─── 限流（isolate 内存，简单令牌桶） ───

const rateBuckets = new Map<string, { tokens: number; updated: number }>();

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const refillPerMs = RATE_LIMIT / RATE_WINDOW_MS;

  if (rateBuckets.size > RATE_BUCKETS_MAX) {
    for (const [key, b] of rateBuckets) {
      if (b.tokens >= RATE_LIMIT && now - b.updated > RATE_WINDOW_MS) rateBuckets.delete(key);
    }
  }

  const bucket = rateBuckets.get(ip);
  if (!bucket) {
    // 首次访问消耗 1 个令牌
    rateBuckets.set(ip, { tokens: RATE_LIMIT - 1, updated: now });
    return true;
  }
  bucket.tokens = Math.min(RATE_LIMIT, bucket.tokens + (now - bucket.updated) * refillPerMs);
  bucket.updated = now;
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

// ─── 响应契约 ───

export interface WikiSearchResult {
  slug: string;
  title: string;
  path: string; // " › " join 的面包屑字符串（与向量 metadata 契约一致）
  snippet: string;
  score: number; // 保留 4 位小数
  url: string; // /{lang}/wiki/{slug}
}

export interface WikiSearchResponse {
  query: string;
  results: WikiSearchResult[];
  total: number;
}

// ─── 内部工具 ───

/** 按请求 Origin 解析 CORS 头：白名单命中回显 origin；无 Origin（curl/SSR）不下发 ACAO */
function corsHeadersFor(request: Request): Record<string, string> {
  const origin = request.headers.get('Origin');
  if (!isAllowedOrigin(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

function json(body: unknown, status: number, cors: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...cors },
  });
}

async function readR2Json<T>(r2: WikiSearchEnv['R2'], key: string): Promise<T | null> {
  const obj = await r2.get(key);
  if (!obj) return null;
  return JSON.parse(new TextDecoder().decode(await obj.arrayBuffer())) as T;
}

/** embed 单条查询，取 bge-m3 返回的 [0].data[0]（1024 维；线上已验证扁平 number[]） */
async function embedQuery(ai: AiBinding, q: string): Promise<number[]> {
  const res = await ai.run(EMBED_MODEL, { text: [q] });
  const vector = res?.data?.[0];
  if (!Array.isArray(vector) || vector.length === 0) {
    throw new Error(`embed 返回异常: data[0] ${vector ? '非数组/空' : '缺失'}`);
  }
  return vector;
}

interface ResolvedHit {
  slug: string;
  title: string;
  path: string;
  nodeToken: string;
  chunkIdx: number;
  score: number;
}

/**
 * 从单条命中解析出路由所需字段。metadata 优先（省 R2 读）；
 * metadata 缺失时按 id `{nodeToken}#{chunkIdx}` 解析并从 wiki.json 兜底重建。
 */
async function resolveHit(
  match: { id: string; score: number; metadata?: Record<string, string | number | boolean> },
  wikiIndexKey: string,
  env: WikiSearchEnv
): Promise<ResolvedHit | null> {
  const score = typeof match.score === 'number' ? match.score : 0;
  const meta = match.metadata;

  if (meta && typeof meta.slug === 'string' && meta.slug) {
    return {
      slug: meta.slug,
      title: typeof meta.title === 'string' ? meta.title : meta.slug,
      path: typeof meta.path === 'string' ? meta.path : '',
      nodeToken: typeof meta.nodeToken === 'string' ? meta.nodeToken : '',
      chunkIdx: typeof meta.chunkIdx === 'number' ? meta.chunkIdx : -1,
      score,
    };
  }

  // 兜底：id 解析 + wiki.json 重建（nodeToken → 节点）
  const hashIdx = match.id.lastIndexOf('#');
  if (hashIdx <= 0) return null;
  const nodeToken = match.id.slice(0, hashIdx);
  const chunkIdx = Number.parseInt(match.id.slice(hashIdx + 1), 10);
  if (!Number.isFinite(chunkIdx)) return null;

  let index: { nodes?: Array<{ nodeToken: string; slug: string; title: string; path?: string[] }> } | null;
  try {
    index = await readR2Json(env.R2, wikiIndexKey);
  } catch {
    return null; // 无 metadata 又重建失败：无法路由，丢弃该命中
  }
  const node = index?.nodes?.find(n => n.nodeToken === nodeToken);
  if (!node?.slug) return null;

  return {
    slug: node.slug,
    title: node.title,
    path: (node.path ?? []).join(' › '),
    nodeToken,
    chunkIdx,
    score,
  };
}

/** 读 chunks.json 取目标块文本前 ~120 字；失败返回空串（不阻塞结果） */
async function fetchSnippet(env: WikiSearchEnv, base: string, slug: string, chunkIdx: number): Promise<string> {
  try {
    const data = await readR2Json<{ chunks?: WikiChunk[] }>(env.R2, `${base}/wiki/${slug}/chunks.json`);
    const chunks = data?.chunks ?? [];
    const chunk = (chunkIdx >= 0 ? chunks.find(c => c.idx === chunkIdx) : undefined) ?? chunks[0];
    if (!chunk?.text) return '';
    return chunk.text.slice(0, SNIPPET_LEN);
  } catch {
    return '';
  }
}

// ─── 主处理 ───

export async function handleWikiSearch(request: Request, env: WikiSearchEnv): Promise<Response> {
  const cors = corsHeadersFor(request);

  // 预检：白名单 CORS + 204（置于本路由内，避免吃全局 '*' 预检）
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors });
  }
  if (request.method !== 'GET') {
    return json({ error: 'Method Not Allowed' }, 405, cors);
  }

  const url = new URL(request.url);

  // 校验：q trim ≥2 字符；lang 白名单（缺省 zh）
  const q = (url.searchParams.get('q') ?? '').trim();
  if (q.length < MIN_QUERY_LEN) {
    return json({ error: 'query too short (min 2 chars)' }, 400, cors);
  }
  const rawLang = url.searchParams.get('lang') ?? 'zh';
  const lang = (LANG_WHITELIST as readonly string[]).includes(rawLang) ? rawLang : 'zh';

  // 限流：per-IP 10 次/分钟
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  if (!checkRateLimit(ip)) {
    return json({ error: 'rate limited (10 req/min)' }, 429, { ...cors, 'Retry-After': '60' });
  }

  const base = env.R2_BASE_PATH || 'blog-data';

  // embed query（失败 500）
  let vector: number[];
  try {
    vector = await embedQuery(env.AI, q);
  } catch (err) {
    console.error(`[wiki-search] embed 失败: ${err}`);
    return json({ error: 'embedding failed' }, 500, cors);
  }

  // Vectorize 查询（失败 500）：binding 签名 query(vector, options)——vector 首参、选项次参
  // （线上实测 2026-12-20：单对象入参会报 "expected 1024 dimensions, got 0"）
  let matches: Array<{ id: string; score: number; metadata?: Record<string, string | number | boolean> }>;
  try {
    const res = await env.VECTORIZE.query(vector, {
      topK: TOP_K,
      returnValues: false,
      returnMetadata: 'all',
    });
    matches = res?.matches ?? [];
  } catch (err) {
    console.error(`[wiki-search] vectorize query 失败: ${err}`);
    return json({ error: 'vector search failed' }, 500, cors);
  }

  if (matches.length === 0) {
    return json({ query: q, results: [], total: 0 } satisfies WikiSearchResponse, 200, cors);
  }

  // 解析命中（metadata 优先，缺失兜底 wiki.json），低分过滤
  const wikiIndexKey = `${base}/wiki.json`;
  const resolved = await Promise.all(matches.map(m => resolveHit(m, wikiIndexKey, env)));
  const filtered = resolved
    .filter((h): h is ResolvedHit => h !== null && h.score >= MIN_SCORE);

  // 按 slug 去重取最高分（一篇文档只出一条）
  const bySlug = new Map<string, ResolvedHit>();
  for (const hit of filtered) {
    const prev = bySlug.get(hit.slug);
    if (!prev || hit.score > prev.score) bySlug.set(hit.slug, hit);
  }
  const deduped = Array.from(bySlug.values()).sort((a, b) => b.score - a.score);

  // 全被过滤 → 空数组（不为凑数放宽）
  if (deduped.length === 0) {
    return json({ query: q, results: [], total: 0 } satisfies WikiSearchResponse, 200, cors);
  }

  // 片段并行组装（单个失败 snippet 置空，不阻塞）
  const snippetResults = await Promise.allSettled(
    deduped.map(hit => fetchSnippet(env, base, hit.slug, hit.chunkIdx))
  );

  const results: WikiSearchResult[] = deduped.map((hit, i) => ({
    slug: hit.slug,
    title: hit.title,
    path: hit.path,
    snippet: snippetResults[i].status === 'fulfilled' ? (snippetResults[i] as PromiseFulfilledResult<string>).value : '',
    score: Math.round(hit.score * 10000) / 10000,
    url: `/${lang}/wiki/${hit.slug}`,
  }));

  return json({ query: q, results, total: results.length } satisfies WikiSearchResponse, 200, cors);
}
