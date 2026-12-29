'use client';

/**
 * SiteSearchStep — agent 检索过程行（assistant 消息上的 tool-site_search part）。
 *
 * 三态：
 * - 进行中（input-streaming / input-available）：「正在检索：{query}」+ 细扫动线；query 可能还在流式拼接，
 *   有多少显示多少，让人看到 AI 在查什么。
 * - 完成（output-available）：「已检索 N 条」（N = output.hitCount）并弱化，查询词保留作上下文。
 * - 失败（output-error）：只把这一步标成「检索未完成」。服务端会把错误回喂模型、流照常继续
 *   （design §4.1.3），所以这里不展示 errorText——它和流级错误是同一句文案，当成消息错误会误导。
 */

import { Search } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';
import { SweepLine } from './Status';
import type { WikiSiteSearchPart } from './transport';

export default function SiteSearchStep({ part }: { part: WikiSiteSearchPart }) {
  const t = useTranslations('wiki');
  // input-streaming 时 input 是部分解析的 JSON，可能还没有 query
  const query = typeof part.input?.query === 'string' ? part.input.query : '';
  const running = part.state === 'input-streaming' || part.state === 'input-available';
  const failed = part.state === 'output-error';
  const hitCount = part.state === 'output-available' ? part.output?.hitCount : undefined;

  let label: string;
  if (running) label = query ? t('askSearching', { query }) : t('askSearchingBare');
  else if (failed) label = t('askToolFailed');
  else label = t('askSearched', { count: hitCount ?? 0 });

  // 完成后在「已检索 N 条」后面补上查询词，让过程行读起来是一句完整的话
  const trailing = !running && query ? (failed ? query : ` · ${query}`) : '';

  return (
    <div className={cn('flex flex-col gap-1.5', !running && 'text-muted-foreground/60')}>
      <div className="flex items-center gap-2">
        <Search
          className={cn('h-3.5 w-3.5 shrink-0', failed ? 'text-destructive/70' : running ? 'text-primary/80' : 'text-muted-foreground/50')}
          aria-hidden="true"
        />
        <span
          className={cn(
            'min-w-0 truncate font-mono text-[11px] uppercase tracking-[0.16em]',
            running ? 'text-muted-foreground' : failed ? 'text-destructive/85' : 'text-muted-foreground/70'
          )}
        >
          {label}
          {trailing}
        </span>
      </div>
      {running && <SweepLine className="ml-[22px]" />}
    </div>
  );
}
