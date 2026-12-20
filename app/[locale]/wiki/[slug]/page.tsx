import { getWikiPage, getWikiIndex, plainExcerpt } from '@/lib/wiki-data';
import { notFound } from 'next/navigation';
import { Link } from '@/i18n/navigation';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { Home, ChevronRight, BookOpen } from 'lucide-react';
import type { Metadata } from 'next';
import type { WikiNodeMeta } from '@/lib/wiki-data';

// 代码块/公式样式与文章页同一份 CSS（ArticleContent 在文章路由的引入等价物）
import 'highlight.js/styles/github-dark-dimmed.css';
import 'katex/dist/katex.min.css';

export const revalidate = 3600; // ISR: 每小时重新验证

// 生成静态路径：构建时从 wiki.json 取全量 docx slug（索引不可用返回 []，build 通过）
export async function generateStaticParams() {
  const index = await getWikiIndex();
  if (!index) return [];
  return index.nodes
    .filter((n) => n.objType === 'docx' && n.slug)
    .map((n) => ({ slug: n.slug }));
}

// 生成 SEO 元数据
export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const page = await getWikiPage(slug);

  if (!page) {
    return { title: 'Wiki Not Found' };
  }

  return {
    title: page.meta.title,
    description: plainExcerpt(page.markdown) || page.meta.title,
  };
}

/** 面包屑祖先链：能从索引解析出 slug 的祖先节点可点击 */
function BreadcrumbChain({
  meta,
  nodes,
  homeLabel,
  wikiLabel,
  ariaLabel,
}: {
  meta: WikiNodeMeta;
  nodes: WikiNodeMeta[];
  homeLabel: string;
  wikiLabel: string;
  ariaLabel: string;
}) {
  return (
    <nav aria-label={ariaLabel} className="mb-6 flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
      <span className="flex items-center gap-1.5">
        <Link href="/" className="hover:text-foreground transition-colors">
          <Home className="size-3.5" aria-label={homeLabel} />
        </Link>
        <ChevronRight className="size-3" />
      </span>
      <span className="flex items-center gap-1.5">
        <Link href="/wiki" className="hover:text-foreground transition-colors">
          {wikiLabel}
        </Link>
        <ChevronRight className="size-3" />
      </span>
      {meta.path.map((ancestorTitle) => {
        const ancestor = nodes.find((n) => n.title === ancestorTitle && n.objType === 'docx' && n.slug);
        return (
          <span key={ancestorTitle} className="flex items-center gap-1.5">
            {ancestor ? (
              <Link href={`/wiki/${ancestor.slug}`} className="hover:text-foreground transition-colors">
                {ancestorTitle}
              </Link>
            ) : (
              <span>{ancestorTitle}</span>
            )}
            <ChevronRight className="size-3" />
          </span>
        );
      })}
      <span className="text-foreground truncate min-w-0 flex-1">{meta.title}</span>
    </nav>
  );
}

export default async function WikiDetailPage({
  params,
}: {
  params: Promise<{ locale: string; slug: string }>;
}) {
  const { locale, slug } = await params;
  setRequestLocale(locale);
  const t = await getTranslations('wiki');

  const page = await getWikiPage(slug);
  if (!page) {
    notFound();
  }
  const { meta, renderedContent } = page;

  // 祖先可点击性需要索引（getWikiIndex 有 React.cache，与列表页/静态参数共享同一次拉取）
  const index = await getWikiIndex();

  return (
    <div className="container mx-auto max-w-7xl px-4 py-8">
      <BreadcrumbChain
        meta={meta}
        nodes={index?.nodes ?? []}
        homeLabel={t('breadcrumbHome')}
        wikiLabel={t('title')}
        ariaLabel={t('breadcrumbLabel')}
      />
      <article className="max-w-3xl">
        {/* 页头：mono 类型标 + 标题（对齐文章页头部结构） */}
        <header className="mb-8 space-y-4">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/50 bg-primary/[0.08] px-3 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.18em] text-primary">
              <BookOpen className="h-3 w-3" aria-hidden="true" />
              Wiki
            </span>
            {meta.path.length > 0 && (
              <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-muted-foreground/60">
                {meta.path.join(' › ')}
              </span>
            )}
          </div>
          <h1 className="text-3xl font-bold tracking-tight lg:text-4xl text-balance">{meta.title}</h1>
        </header>

        {/* 正文：服务端渲染 HTML + 文章页同款 .article-content 排版样式 */}
        <div className="article-content max-w-none">
          {renderedContent ? (
            <div dangerouslySetInnerHTML={{ __html: renderedContent }} />
          ) : (
            <p className="text-muted-foreground">{t('emptyDesc')}</p>
          )}
        </div>
      </article>
    </div>
  );
}

// 允许动态参数（同步新增的节点无需重新构建即可访问）
export const dynamicParams = true;
