'use client';

/**
 * 知识检索页视图：大搜索框 + 向量检索结果（/wiki 页专用，区别于 SearchDialog 的弹层形态）。
 * 复用 useWikiSearch（防竞态/防抖逻辑由调用方驱动）与端点返回的 url 直接跳转。
 */

import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { useRouter } from '@/i18n/navigation';
import { Loader2, Search } from 'lucide-react';
import { HighlightSnippet, useWikiSearch, type WikiSearchResultItem } from '@/components/search/WikiSearchResults';

const DEBOUNCE_MS = 300;

export default function WikiSearchView() {
  const t = useTranslations('wiki');
  const locale = useLocale();
  const router = useRouter();
  const { results, loading, error, search } = useWikiSearch(locale);
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');

  // 300ms 防抖（与 SearchDialog 同节奏）
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    search(debounced);
  }, [debounced, search]);

  const trimmed = debounced.trim();
  const isIdle = trimmed.length < 2;

  return (
    <div className="mx-auto max-w-3xl">
      {/* 大搜索框 */}
      <div className="relative">
        <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-muted-foreground/50" />
        <input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('searchPlaceholder')}
          className="w-full rounded-xl border border-border bg-card/60 py-3.5 pl-12 pr-4 text-base text-foreground placeholder:text-muted-foreground/50 transition-colors focus:border-primary/60 focus:outline-none"
        />
      </div>

      <div className="mt-6">
        {isIdle ? (
          <p className="py-10 text-center text-sm text-muted-foreground/60">{t('searchHint')}</p>
        ) : loading && results.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-10">
            <Loader2 className="h-4 w-4 animate-spin text-primary/70" />
            <span className="font-mono text-[11px] uppercase tracking-[0.22em] text-muted-foreground/70">
              {t('searchLoading')}
            </span>
          </div>
        ) : error ? (
          <p className="py-10 text-center text-sm text-muted-foreground/60">{t('searchError')}</p>
        ) : results.length === 0 ? (
          <p className="py-10 text-center text-sm text-muted-foreground/60">{t('searchEmpty')}</p>
        ) : (
          <ul className="overflow-hidden rounded-xl border border-border/80 bg-card/40">
            {results.map((result) => (
              <li key={result.url} className="border-b border-border/60 last:border-0">
                <button
                  onClick={() => router.push(result.url)}
                  className="group flex w-full items-start gap-3 px-4 py-3.5 text-left transition-colors hover:bg-muted/40"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      {/* type 徽标 + category（与 SearchDialog 分组同语言） */}
                      <span className="shrink-0 rounded-full border border-border/70 px-1.5 py-px font-mono text-[9px] uppercase leading-none tracking-[0.14em] text-muted-foreground/80">
                        {result.type === 'article' ? t('searchTypeArticle') : t('searchTypeWiki')}
                      </span>
                      <span className="truncate text-[15px] font-medium text-foreground group-hover:text-primary">
                        {result.title}
                      </span>
                      {result.category && (
                        <span className="shrink-0 truncate font-mono text-[10px] font-medium uppercase tracking-[0.18em] text-primary/90">
                          {result.category}
                        </span>
                      )}
                    </div>
                    {/* 命中位置：命中分块的标题链 */}
                    {'chunkHeading' in result && result.chunkHeading && (
                      <p className="mt-1 truncate font-mono text-[10px] uppercase tracking-[0.12em] text-primary/70">
                        ◎ {result.chunkHeading}
                      </p>
                    )}
                    {result.snippet && (
                      <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                        <HighlightSnippet text={result.snippet} query={trimmed} />
                      </p>
                    )}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/** 结果条目类型再导出（页面测试/调用方类型引用用） */
export type { WikiSearchResultItem };
