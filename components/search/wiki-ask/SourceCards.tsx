'use client';

/**
 * SourceCards — 回答的引用来源卡片（data-wiki-sources part）。
 *
 * 服务端在正文之前就把来源快照发过来，所以卡片总是先于回答出现（顺序见 AssistantMessage）。
 * 每行可点，跳到原文（url 已含 /{lang}/ 段，站内相对地址）；行上的 id 供正文里的 [n] 引用滚动定位。
 * 卡片行沿用结果条的视觉语言：[n] 编号、type 徽标、标题、category（仅 article）、◎ chunkHeading（为空不显示）。
 */

import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';
import { CategoryLabel, ChunkHeading, SiteLink, TypeBadge } from './shared';
import type { WikiSourceEntry } from './transport';

/** 来源卡片行的 DOM id：正文引用按钮与卡片的对位约定 */
export const sourceDomId = (messageId: string, n: number) => `wiki-source-${messageId}-${n}`;

export default function SourceCards({
  messageId,
  sources,
  highlight,
}: {
  messageId: string;
  sources: WikiSourceEntry[];
  /** 正被正文引用高亮的编号 */
  highlight: number | null;
}) {
  const t = useTranslations('wiki');
  const headingId = `wiki-sources-${messageId}`;

  return (
    <section aria-labelledby={headingId}>
      {/* 标行：与 SearchDialog「全站语义」分组标行同款 mono 语言 */}
      <div className="flex items-center justify-between px-1 pb-2">
        <p id={headingId} className="font-mono text-[10px] font-medium uppercase tracking-[0.26em] text-primary">
          {t('askSources')}
        </p>
        <p className="font-mono text-[10px] uppercase tracking-[0.22em] text-muted-foreground/60">{sources.length}</p>
      </div>
      <ul className="overflow-hidden rounded-lg border border-border/80 bg-card/40">
        {sources.map((source) => (
          <li key={source.n} className="border-b border-border/60 last:border-0">
            <SiteLink
              id={sourceDomId(messageId, source.n)}
              href={source.url}
              className={cn(
                'group flex w-full items-start gap-3 px-4 py-3 transition-colors duration-300 hover:bg-muted/40',
                highlight === source.n && 'bg-primary/10'
              )}
            >
              <span className="w-8 shrink-0 pt-px font-mono text-[11px] leading-5 text-primary/80">[{source.n}]</span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <TypeBadge type={source.type} />
                  <span className="truncate text-[15px] font-medium text-foreground group-hover:text-primary">
                    {source.title}
                  </span>
                  {source.category && <CategoryLabel>{source.category}</CategoryLabel>}
                </span>
                <ChunkHeading>{source.chunkHeading}</ChunkHeading>
              </span>
            </SiteLink>
          </li>
        ))}
      </ul>
    </section>
  );
}
