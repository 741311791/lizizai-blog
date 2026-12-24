/**
 * 全站语义搜索查询端点（worker 侧，R4；原 wiki 搜索的统一扩展）
 *
 * GET /wiki/search?q=&lang=zh（公开，无需 SYNC_TOKEN）：
 *   校验/限流 → embed(query) → Vectorize topK（混合语料 topK 20）
 *   → 按 metadata type 分流（article / 缺省=wiki，wiki 向量不迁移）
 *   → 合并为单一 results 按 score 降序（去重 key = type:slug，命名空间隔离）
 *   → R2 chunks.json 取片段（wiki 与 article 各自路径）→ {query, results[], total}
 *
 * 与 reindex（wiki-vector.ts）共享 binding 与向量契约：
 *   wiki： id = {nodeToken}#{chunkIdx}，metadata = {slug,title,path,nodeToken,chunkIdx}（path 为 " › " join 的字符串）
 *   article： id = article:{slug}#{chunkIdx}，metadata = {type:'article',slug,title,category}
 *
 * 线上未验证点（实现时保守处理，报告已标注）：
 *   - query + returnMetadata:'all' 的实际返回形状 → metadata 缺失时按 id 解析
 *     nodeToken/chunkIdx，从 wiki.json 重建 title/path/slug 兜底（单次 R2 读；
 *     仅 wiki 命名空间可重建，article 向量缺 metadata 时丢弃）。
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
const TOP_K = 20; // 混合语料（article+wiki）候选池（12-22 R4；免费层 query 维度月额充裕）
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

/** 命中来源类型：article / wiki（旧 wiki 向量 metadata 无 type，缺省判 wiki——wiki 不迁移） */
export type SearchHitType = 'article' | 'wiki';

export interface WikiSearchResult {
  slug: string;
  title: string;
  path: string; // " › " join 的面包屑字符串（wiki 契约）；article 无面包屑，置空串
  snippet: string; // 清洗后的命中分块正文（剥结构噪音）
  chunkHeading?: string; // 命中分块的标题链（如「今日概览 › 头部厂商动态」），前端展示命中位置
  score: number; // 保留 4 位小数
  url: string; // 按 type 路由：article → /{lang}/article/{slug}，wiki → /{lang}/wiki/{slug}
  type: SearchHitType;
  category?: string; // article 专用：分类 slug（前端分类徽标）；wiki 结果不带此字段
}

export interface WikiSearchResponse {
  query: string;
  results: WikiSearchResult[];
  total: number;
}

// ─── 分流 / 合并纯函数（导出供单测；R4 混排的核心规则收敛于此） ───

/** 按 type 生成跳转 url：article → /{lang}/article/{slug}，wiki → /{lang}/wiki/{slug} */
export function resultUrl(lang: string, type: SearchHitType, slug: string): string {
  return `/${lang}/${type === 'article' ? 'article' : 'wiki'}/${slug}`;
}

/** 去重 key：type:slug——article slug 与 wiki slug 可能撞名，必须按命名空间隔离 */
export function hitDedupeKey(type: SearchHitType, slug: string): string {
  return `${type}:${slug}`;
}

/** 从向量 id 尾段解析 chunk 下标（metadata 无 chunkIdx 时的兜底，article 契约即走此路径） */
export function chunkIdxFromId(id: string): number {
  const hashIdx = id.lastIndexOf('#');
  if (hashIdx <= 0) return -1;
  const idx = Number.parseInt(id.slice(hashIdx + 1), 10);
  return Number.isFinite(idx) ? idx : -1;
}

/** 解析后的单条命中（内部路由结构；导出供单测构造） */
export interface ResolvedHit {
  slug: string;
  title: string;
  path: string;
  nodeToken: string;
  chunkIdx: number;
  score: number;
  type: SearchHitType;
  category?: string;
}

/** 合并去重排序（纯函数）：按 type:slug 去重取最高分 → 单一列表按 score 降序（不分组） */
export function mergeDedupeHits(hits: ResolvedHit[]): ResolvedHit[] {
  const byKey = new Map<string, ResolvedHit>();
  for (const hit of hits) {
    const key = hitDedupeKey(hit.type, hit.slug);
    const prev = byKey.get(key);
    if (!prev || hit.score > prev.score) byKey.set(key, hit);
  }
  return Array.from(byKey.values()).sort((a, b) => b.score - a.score);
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

/**
 * 从单条命中解析出路由所需字段。metadata 优先（省 R2 读）；
 * metadata 缺失时按 id 尾段解析并从 wiki.json 兜底重建（仅 wiki 命名空间）。
 * type 分流（R4）：metadata.type === 'article' → article；其余（含无 metadata）→ wiki。
 */
async function resolveHit(
  match: { id: string; score: number; metadata?: Record<string, string | number | boolean> },
  wikiIndexKey: string,
  env: WikiSearchEnv
): Promise<ResolvedHit | null> {
  const score = typeof match.score === 'number' ? match.score : 0;
  const meta = match.metadata;
  const type: SearchHitType = meta?.type === 'article' ? 'article' : 'wiki';

  if (meta && typeof meta.slug === 'string' && meta.slug) {
    const hit: ResolvedHit = {
      slug: meta.slug,
      title: typeof meta.title === 'string' ? meta.title : meta.slug,
      path: typeof meta.path === 'string' ? meta.path : '',
      nodeToken: typeof meta.nodeToken === 'string' ? meta.nodeToken : '',
      chunkIdx: typeof meta.chunkIdx === 'number' ? meta.chunkIdx : -1,
      score,
      type,
    };
    if (type === 'article') {
      // article 契约：metadata = {type,slug,title,category}（无 chunkIdx/path/nodeToken）
      // chunkIdx 从向量 id `article:{slug}#{idx}` 兜底解析（snippet 定位用）
      hit.category = typeof meta.category === 'string' && meta.category ? meta.category : undefined;
      if (hit.chunkIdx < 0) hit.chunkIdx = chunkIdxFromId(match.id);
    }
    return hit;
  }

  // 兜底：id 解析 + wiki.json 重建（nodeToken → 节点）。
  // article 向量缺 metadata 时 nodeToken 解析出 "article:xxx"，wiki.json 查不到 → 丢弃
  const hashIdx = match.id.lastIndexOf('#');
  if (hashIdx <= 0) return null;
  const nodeToken = match.id.slice(0, hashIdx);
  const chunkIdx = chunkIdxFromId(match.id);
  if (chunkIdx < 0) return null;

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
    type: 'wiki',
  };
}

/**
 * 清洗 chunk 文本为可读 snippet：剥掉标题前缀行（「…」）、分隔线（三个 - / 星 / 下划线）、
 * 行首 markdown 标记（#/＞），压缩空白后取前 SNIPPET_LEN 字符。
 * 块文本带 `「标题链」\n` 前缀（分块契约），直接切片会全是结构噪音（线上实测教训）。
 */
function cleanChunkSnippet(text: string): string {
  const lines = text
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0)
    .filter(l => !/^[-*_]{3,}$/.test(l))                // 分隔线
    .filter((l, i, arr) => !(i === 0 && /^「.*」$/.test(l))); // 首行标题前缀
  return lines
    .map(l => l.replace(/^#+\s*/, '').replace(/^[>*)\s]+/, ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SNIPPET_LEN);
}

/** 从 chunk 文本解析标题链（与分块前缀「A › B」同构），供前端展示命中位置 */
function chunkHeadingOf(text: string): string {
  const m = text.match(/^「([^」]+)」/);
  return m ? m[1].trim() : '';
}

/**
 * 读 chunks.json 取目标块（命中分块优先，缺失退首块）→ {snippet(清洗后正文), chunkHeading(标题链)}；
 * 失败返回空串（不阻塞结果）。路径按 type 分流：wiki → wiki/{slug}/，article → articles/{category}/{slug}/
 * （路径含 category 段；category 缺失无法定位，置空）。
 */
async function fetchSnippet(env: WikiSearchEnv, base: string, hit: ResolvedHit): Promise<{ snippet: string; chunkHeading: string }> {
  try {
    const key = hit.type === 'article'
      ? (hit.category ? `${base}/articles/${hit.category}/${hit.slug}/chunks.json` : '')
      : `${base}/wiki/${hit.slug}/chunks.json`;
    if (!key) return { snippet: '', chunkHeading: '' };
    const data = await readR2Json<{ chunks?: WikiChunk[] }>(env.R2, key);
    const chunks = data?.chunks ?? [];
    const chunk = (hit.chunkIdx >= 0 ? chunks.find(c => c.idx === hit.chunkIdx) : undefined) ?? chunks[0];
    if (!chunk?.text) return { snippet: '', chunkHeading: '' };
    return { snippet: cleanChunkSnippet(chunk.text), chunkHeading: chunkHeadingOf(chunk.text) };
  } catch {
    return { snippet: '', chunkHeading: '' };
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

  // 合并混排（R4）：article + wiki 单一列表按 score 降序（不分组）；
  // 去重 key = type:slug（article 与 wiki slug 可能撞名）
  const deduped = mergeDedupeHits(filtered);

  // 全被过滤 → 空数组（不为凑数放宽）
  if (deduped.length === 0) {
    return json({ query: q, results: [], total: 0 } satisfies WikiSearchResponse, 200, cors);
  }

  // 片段并行组装（按 type 各自路径取 chunks.json；单个失败 snippet 置空，不阻塞）
  const snippetResults = await Promise.allSettled(
    deduped.map(hit => fetchSnippet(env, base, hit))
  );

  const results: WikiSearchResult[] = deduped.map((hit, i) => {
    const { snippet, chunkHeading } = snippetResults[i].status === 'fulfilled'
      ? (snippetResults[i] as PromiseFulfilledResult<{ snippet: string; chunkHeading: string }>).value
      : { snippet: '', chunkHeading: '' };
    const item: WikiSearchResult = {
      slug: hit.slug,
      title: hit.title,
      path: hit.path,
      snippet,
      score: Math.round(hit.score * 10000) / 10000,
      url: resultUrl(lang, hit.type, hit.slug),
      type: hit.type,
    };
    // chunkHeading = 命中分块的标题链（如「今日概览 › 头部厂商动态」），前端展示命中位置
    if (chunkHeading) item.chunkHeading = chunkHeading;
    // category 仅 article 结果携带（wiki 结果不出现该字段）
    if (hit.type === 'article' && hit.category) item.category = hit.category;
    return item;
  });

  return json({ query: q, results, total: results.length } satisfies WikiSearchResponse, 200, cors);
}
