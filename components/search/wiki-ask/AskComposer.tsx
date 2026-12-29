'use client';

/**
 * AskComposer — 提问输入区。
 *
 * - textarea 自动增高（到上限后内部滚动）；
 * - Enter 发送、Shift+Enter 换行；输入法组合中按 Enter 不发送：compositionstart 到 compositionend 之间
 *   composingRef 保持 true，兼容 Safari「确认候选词的那次 Enter 先触发 keydown、isComposing 已是 false」的时序；
 * - 问题 2–200 字符（与服务端一致，按 trim 后的 JS 字符串长度）：接近上限显示字数，超限禁发；
 * - 生成中按钮变成「停止」（useChat 的 stop() 会中止 fetch，服务端据此停止生成）。
 * 视觉沿用改造前的大搜索框（左图标、rounded-xl、card 底）；外层布局由父组件切换，本组件的 DOM 节点不动，
 * 发出第一条提问后不丢焦点。
 * 占位文案强制单行：textarea 的 ::placeholder 默认 pre-wrap，折到第二行会被单行高度的输入框裁掉。
 * Chrome 只认 white-space、不认 placeholder 的 text-overflow（放不下时是硬裁），所以文案本身控制在
 * 320px 宽的手机上也放得下（实测 Noto Sans SC 16px：中 176px / 英 174px，可用 184px），nowrap 只是安全网。
 */

import { useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowUp, Plus, Search, Square } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** 与服务端一致（design §4.1.1 / §4.1.5） */
export const MIN_QUESTION_CHARS = 2;
export const MAX_QUESTION_CHARS = 200;
/** 从这个长度起显示字数 */
const COUNT_FROM = 180;
/** 输入框最大高度，超过后内部滚动 */
const MAX_HEIGHT = 192;

export default function AskComposer({
  value,
  onChange,
  onSubmit,
  onStop,
  onReset,
  busy,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onStop: () => void;
  /** 传入即显示「新会话」按钮 */
  onReset?: () => void;
  busy: boolean;
}) {
  const t = useTranslations('wiki');
  const ref = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);

  const length = value.trim().length;
  const overLimit = length > MAX_QUESTION_CHARS;
  const canSend = !busy && length >= MIN_QUESTION_CHARS && !overLimit;
  const showCount = length >= COUNT_FROM;

  // 自动增高：先回到 auto，scrollHeight 才会随删行回缩
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
    el.style.overflowY = el.scrollHeight > MAX_HEIGHT ? 'auto' : 'hidden';
  }, [value]);

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (canSend) onSubmit();
  };

  return (
    <div>
      <div className="relative">
        <Search className="pointer-events-none absolute left-4 top-[15px] h-5 w-5 text-muted-foreground/50" aria-hidden="true" />
        <label htmlFor="wiki-ask-input" className="sr-only">
          {t('askLabel')}
        </label>
        <textarea
          ref={ref}
          id="wiki-ask-input"
          autoFocus
          rows={1}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          placeholder={t('askPlaceholder')}
          aria-describedby={showCount ? 'wiki-ask-count' : undefined}
          className="block max-h-48 w-full resize-none rounded-xl border border-border bg-card/60 py-3.5 pl-12 pr-14 text-base leading-6 text-foreground transition-colors placeholder:whitespace-nowrap placeholder:overflow-hidden placeholder:text-ellipsis placeholder:text-muted-foreground/50 focus:border-primary/60 focus:outline-none"
        />
        <div className="absolute bottom-1.5 right-1.5">
          {busy ? (
            <Button type="button" size="icon" variant="secondary" onClick={onStop} aria-label={t('askStop')} title={t('askStop')}>
              <Square className="size-3.5 fill-current" aria-hidden="true" />
            </Button>
          ) : (
            <Button type="button" size="icon" onClick={onSubmit} disabled={!canSend} aria-label={t('askSend')} title={t('askSend')}>
              <ArrowUp aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>

      <div className="mt-2 flex min-h-8 items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          {showCount && (
            <p
              id="wiki-ask-count"
              className={cn('font-mono text-[11px] tabular-nums', overLimit ? 'text-destructive' : 'text-muted-foreground/70')}
            >
              {t('askCharCount', { count: length })}
              {overLimit && ` · ${t('askCharOver')}`}
            </p>
          )}
          {onReset && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onReset}
              className="-ml-2 gap-1.5 font-mono text-[11px] uppercase tracking-[0.18em] text-muted-foreground hover:text-foreground"
            >
              <Plus aria-hidden="true" />
              {t('askNewSession')}
            </Button>
          )}
        </div>
        {/* 快捷键提示只在大屏显示：右下角悬浮的「回到顶部」按钮在窄屏会压住这一行 */}
        <p className="hidden font-mono text-[10px] uppercase tracking-[0.18em] text-muted-foreground/50 lg:block">
          {t('askKeyHint')}
        </p>
      </div>
    </div>
  );
}
