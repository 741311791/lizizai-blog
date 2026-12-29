/**
 * 站内链接判定（回答正文里的链接用；纯函数，不依赖 React，可在 Node 里直接测）。
 *
 * 回答来自外部模型，按不可信文本处理：链接要么是站内相对地址（走客户端路由），要么一律当外链
 * （新标签 + noopener/noreferrer，见 ChatMarkdown 的 MarkdownLink）。判错的代价是把外链当成站内链接：
 * 既没有 noopener/noreferrer，点击走的又是 router.push。
 *
 * 不能只看「以 / 开头且不是 // 开头」：浏览器解析 URL 时会把 \ 当作 /，并直接忽略 tab / CR / LF
 * （WHATWG URL 实测：`new URL('/\\evil.com', origin)`、`new URL('/\t/evil.com', origin)` 都得到
 * https://evil.com/）。react-markdown 的 urlTransform 只拦协议，这类相对写法会原样放行。
 * 所以先按同样的规则归一，再要求开头恰好是一个 /。
 */
export function isSitePath(href: string): boolean {
  return /^\/(?![/\\])/.test(href.replace(/[\t\n\r]/g, ''));
}
