/**
 * Wiki 知识库数据访问层（从 R2 读取，与 lib/blog-data.ts 同构）
 *
 * 数据源（飞书同步器写入）：
 *   blog-data/wiki.json            全量索引（spaceId/syncedAt/nodes）
 *   blog-data/wiki/{slug}/meta.json    单页元数据（索引条目超集）
 *   blog-data/wiki/{slug}/content.md   正文 Markdown
 *
 * 与文章管线的差异：wiki 是新数据面，构建期拉不到数据时返回 null（页面渲染空态 +
 * console.warn）而非抛错——wiki 上线初期允许空站起步，不为同步时序阻塞 build。
 */

import { cache } from 'react';
import { renderMarkdown } from '@/lib/markdown';
import { extractHeadings, type Heading } from '@/lib/utils/heading';
import { R2_BASE } from './blog-data-utils';

/** fetchWithRetry：对齐 lib/blog-data.ts（5 次尝试、500ms 起指数退避、20s 超时） */
async function fetchWithRetry(
  url: string,
  init?: Parameters<typeof fetch>[1],
  retries = 4
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
      if ((res.status >= 500 || res.status === 429) && attempt < retries) {
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        continue;
      }
      return res;
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        continue;
      }
    }
  }
  throw lastError;
}

/** wiki.json 条目（飞书同步器写入的结构，与 workers wiki-sync.ts WikiNodeMeta 对应） */
export interface WikiNodeMeta {
  nodeToken: string;
  objToken: string;
  objType: string; // 'docx' 才有正文；其余仅导航
  title: string;
  slug: string; // 非 docx 为空串
  path: string[]; // 祖先 title 链
  hasChild: boolean;
  objEditTime: string;
  checkpoint: string;
  chunkCount?: number;
}

/** blog-data/wiki.json 顶层结构 */
export interface WikiIndex {
  spaceId: string;
  syncedAt: string;
  nodes: WikiNodeMeta[];
}

/** 单篇 wiki 页（正文已服务端渲染；原始 markdown 仅服务端消费，不下传 client） */
export interface WikiPage {
  meta: WikiNodeMeta;
  markdown: string;
  renderedContent: string;
  headings: Heading[];
}

/**
 * 容错解码 URL slug。对齐 lib/blog-data.ts decodeSlug：
 * Next.js 16 Turbopack dev 偶发向 page 组件传入未解码的百分号编码中文路由段。
 */
function decodeSlug(slug: string): string {
  try {
    return slug.includes('%') ? decodeURIComponent(slug) : slug;
  } catch {
    return slug;
  }
}

/**
 * 获取 wiki 全量索引（同一请求内缓存）。
 * 失败返回 null 并 console.warn：列表页/静态参数生成渲染空态，build 不阻塞。
 */
export const getWikiIndex = cache(async (): Promise<WikiIndex | null> => {
  try {
    const res = await fetchWithRetry(`${R2_BASE}/blog-data/wiki.json`, {
      next: { revalidate: 3600 },
    });
    if (!res.ok) {
      console.warn(`[wiki-data] wiki.json fetch failed: ${res.status}`);
      return null;
    }
    const data = await res.json();
    if (!data || !Array.isArray(data.nodes)) {
      console.warn('[wiki-data] wiki.json 结构异常（缺 nodes）');
      return null;
    }
    return data as WikiIndex;
  } catch (err) {
    console.warn('[wiki-data] wiki.json unreachable:', err);
    return null;
  }
});

/**
 * 根据 slug 获取单篇 wiki 页（meta + 正文并行拉取，服务端渲染 markdown + 提取标题目录）。
 * 节点不存在（meta 404）返回 null → 页面 notFound()。
 */
export const getWikiPage = cache(async function getWikiPage(slug: string): Promise<WikiPage | null> {
  slug = decodeSlug(slug);

  const [metaRes, contentRes] = await Promise.all([
    (async () => {
      try {
        return await fetchWithRetry(
          `${R2_BASE}/blog-data/wiki/${encodeURIComponent(slug)}/meta.json`,
          { next: { revalidate: 3600 } }
        );
      } catch (err) {
        console.warn(`[wiki-data] wiki/${slug}/meta.json unreachable:`, err);
        return null;
      }
    })(),
    (async () => {
      try {
        return await fetchWithRetry(
          `${R2_BASE}/blog-data/wiki/${encodeURIComponent(slug)}/content.md`,
          { next: { revalidate: 3600 } }
        );
      } catch (err) {
        console.warn(`[wiki-data] wiki/${slug}/content.md unreachable:`, err);
        return null;
      }
    })(),
  ]);

  // meta 404 = 节点确不存在（其余失败视为数据源不可用，同样返回 null 由页面兜底）
  if (!metaRes || !metaRes.ok) return null;

  let meta: WikiNodeMeta;
  try {
    meta = (await metaRes.json()) as WikiNodeMeta;
  } catch {
    console.warn(`[wiki-data] wiki/${slug}/meta.json 解析失败`);
    return null;
  }

  // 正文 404/缺失 = 空 docx 或尚未同步，合法空；其余状态留空渲染
  let markdown = '';
  if (contentRes && contentRes.ok) {
    markdown = await contentRes.text();
  }

  const renderedContent = markdown ? await renderMarkdown(markdown) : '';
  const headings = markdown ? extractHeadings(markdown) : [];

  return { meta, markdown, renderedContent, headings };
});

/** docx 节点（有 slug 可路由的）过滤 */
export function getDocxNodes(nodes: WikiNodeMeta[]): WikiNodeMeta[] {
  return nodes.filter((n) => n.objType === 'docx' && n.slug);
}

/** 从 markdown 剥出纯文本前 N 字（generateMetadata description 用） */
export function plainExcerpt(markdown: string, maxLen = 120): string {
  const plain = markdown
    .replace(/```[\s\S]*?```/g, ' ') // 围栏代码块
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // 链接留文字
    .replace(/[#>*`~_\-]+/g, ' ') // markdown 标记
    .replace(/\s+/g, ' ')
    .trim();
  return plain.slice(0, maxLen);
}

/** 所有 docx slug（generateStaticParams 用）；索引不可用返回 []（build 通过） */
export async function getAllWikiSlugs(): Promise<string[]> {
  const index = await getWikiIndex();
  if (!index) return [];
  return getDocxNodes(index.nodes).map((n) => n.slug);
}
