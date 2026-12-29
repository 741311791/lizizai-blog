'use client';

/**
 * DegradedResults — AI 不可用时的那一轮：一行提示 + 纯检索结果列表（data-wiki-degraded part）。
 *
 * 结果行沿用改造前 /wiki 页的检索结果行样式（type 徽标 / category / ◎ chunkHeading / snippet 关键词高亮），
 * 用户从「问答」退回「检索」时视觉不跳变。snippet 高亮用的关键词是这一轮的提问。
 */

import { CircleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { HighlightSnippet, type WikiSearchResultItem } from '@/components/search/WikiSearchResults';
import { CategoryLabel, ChunkHeading, SiteLink, TypeBadge } from './shared';

export default function DegradedResults({ results, question }: { results: WikiSearchResultItem[]; question: string }) {
  const t = useTranslations('wiki');

  return (
    <div>
      <p role="status" className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.18em] text-muted-foreground/80">
        <CircleAlert className="h-3.5 w-3.5 shrink-0 text-primary/80" aria-hidden="true" />
        {t('askDegraded')}
      </p>
      {results.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground/60">{t('searchEmpty')}</p>
      ) : (
        <ul className="mt-3 overflow-hidden rounded-xl border border-border/80 bg-card/40">
          {results.map((result, index) => (
            // 同一 url 理论上可重复出现（slug 跨分类撞名），key 带上下标
            <li key={`${index}-${result.url}`} className="border-b border-border/60 last:border-0">
              <SiteLink
                href={result.url}
                className="group flex w-full items-start gap-3 px-4 py-3.5 text-left transition-colors hover:bg-muted/40"
              >
                <span className="block min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <TypeBadge type={result.type} />
                    <span className="truncate text-[15px] font-medium text-foreground group-hover:text-primary">
                      {result.title}
                    </span>
                    {result.category && <CategoryLabel>{result.category}</CategoryLabel>}
                  </span>
                  <ChunkHeading>{result.chunkHeading}</ChunkHeading>
                  {result.snippet && (
                    <span className="mt-1 line-clamp-2 block text-xs leading-relaxed text-muted-foreground">
                      <HighlightSnippet text={result.snippet} query={question} />
                    </span>
                  )}
                </span>
              </SiteLink>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
