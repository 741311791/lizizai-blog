/**
 * 公开端点的 CORS 白名单（/wiki/search 与 /wiki/ask 共用）
 *
 * 两个公开端点用同一套 Origin 白名单语义，抽成共享 helper 而不是各抄一份——
 * 两份白名单迟早会分叉（一个加了域名另一个没加），浏览器侧表现为「某个端点莫名跨域失败」。
 * 全局 `*` 的 CORS（index.ts）只给 SYNC_TOKEN 鉴权端点用，不走这里。
 */

/** CORS 白名单：生产域精确匹配 + 本地 dev 主机名不限端口（dev server 端口可能漂移，如 3001） */
const CORS_ORIGINS = new Set([
  'https://lizizai.xyz',
  'https://www.lizizai.xyz',
]);
const CORS_LOCAL_HOSTS = new Set(['localhost', 'cover.localhost', '127.0.0.1']);

/** 类型谓词：返回 true 时 origin 必为非空字符串（调用方可直接回显） */
export function isAllowedOrigin(origin: string | null | undefined): origin is string {
  if (!origin) return false;
  if (CORS_ORIGINS.has(origin)) return true;
  try {
    const u = new URL(origin);
    return u.protocol === 'http:' && CORS_LOCAL_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/**
 * 按请求 Origin 解析 CORS 头：白名单命中回显 origin；无 Origin（curl/SSR）不下发 ACAO。
 * `methods` 由各端点给（/wiki/search = 'GET, OPTIONS'，/wiki/ask = 'POST, OPTIONS'）。
 * 允许的请求头只放 Content-Type——浏览器端 useChat / fetch 只发这个；要加头必须两处同步评估。
 */
export function corsHeadersFor(request: Request, methods: string): Record<string, string> {
  const origin = request.headers.get('Origin');
  if (!isAllowedOrigin(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}
