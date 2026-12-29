'use client';

/**
 * 问答里的状态件：细扫动线、思考中指示、流级错误提示。
 *
 * 动效克制（DESIGN.md）：等待时只有一条 2px 的金色短线在轨道上往复，
 * 系统开启「减弱动态效果」时由 globals.css 里的 media query 停掉。
 * 等待分两段，各有持续指示（实测从几秒到几十秒不等，一次性淡入会让人以为卡住了）：
 * 提交后到首个 part 到达（思考中），以及检索完成后到回答正文开始（正在生成回答）。
 */

import { CircleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';
import { getWikiAskErrorCode, WikiAskApiError } from './transport';

export function SweepLine({ className }: { className?: string }) {
  return (
    <span
      className={cn('relative block h-[2px] w-24 overflow-hidden rounded-full bg-border/80', className)}
      aria-hidden="true"
    >
      <span className="animate-wiki-ask-sweep absolute inset-y-0 left-0 w-1/3 rounded-full bg-primary/90" />
    </span>
  );
}

/** 等待指示。phase：thinking = 提交后还没有任何可见的 part；answering = 检索已完成、回答正文还没开始 */
export function ThinkingIndicator({ phase = 'thinking' }: { phase?: 'thinking' | 'answering' }) {
  const t = useTranslations('wiki');
  return (
    <div role="status" className="flex items-center gap-3 py-1">
      <SweepLine />
      <span className="font-mono text-[11px] uppercase tracking-[0.22em] text-muted-foreground/80">
        {t(phase === 'answering' ? 'askAnswering' : 'askThinking')}
      </span>
    </div>
  );
}

/** 有专属文案的端点错误码（messages 的 wiki.askError.*）；其余 code 一律按回答中断处理 */
const ASK_ERROR_CODES = new Set<string>([
  'INVALID_REQUEST',
  'QUESTION_INVALID',
  'PAYLOAD_TOO_LARGE',
  'RATE_LIMITED',
  'DAILY_CAP',
  'UNAVAILABLE',
]);

/**
 * useChat 的 error → wiki 命名空间下的文案键。
 * 端点错误按 code（design §4.1.5）给文案；解析不出 code 的 5xx / 4xx 归到服务不可用 / 请求无效；
 * fetch 自身抛的 TypeError 是网络错误；其余（流级 error chunk、截断 / 坏流补的 error chunk）按回答中断处理。
 * 服务端的流级文案是固定中文，这里一律换成跟随站点语言的文案，不直接展示 error.message。
 */
export function askErrorKey(error: Error): string {
  if (error instanceof WikiAskApiError) {
    const code = getWikiAskErrorCode(error) ?? (error.statusCode >= 500 ? 'UNAVAILABLE' : 'INVALID_REQUEST');
    if (ASK_ERROR_CODES.has(code)) return `askError.${code}`;
  }
  return error instanceof TypeError ? 'askError.network' : 'askError.interrupted';
}

/** 流级错误：一句提示 + 重试。只由 useChat 的 error 触发，工具 part 上的 errorText 不走这里。 */
export function AskErrorNotice({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const t = useTranslations('wiki');
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-destructive/25 bg-destructive/5 px-4 py-3 text-sm"
    >
      <CircleAlert className="h-4 w-4 shrink-0 text-destructive/80" aria-hidden="true" />
      <span className="min-w-0 flex-1 text-muted-foreground">{t(askErrorKey(error))}</span>
      <button
        type="button"
        onClick={onRetry}
        className="rounded-sm font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-primary transition-colors hover:text-primary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        {t('askRetry')}
      </button>
    </div>
  );
}
