'use client';

/**
 * AssistantMessage — 一条 assistant 消息的 parts 渲染。
 *
 * 不依赖 parts 的到达顺序（来源 data part 与 tool-input-available 的先后取决于上游流式时序，
 * design §4.1.3），而是按语义固定分组：检索过程行 → 引用来源 → 正文（或降级结果）。
 * 服务端保证正文只出现在最后一步，所以这个顺序与真实顺序一致，又不会随分片时序抖动。
 * - step-start 忽略；text part 可能有多个（作答步恢复 / 兜底文案），按顺序全部渲染；
 * - 流式中的最后一个 text part 尾部带光标（wiki-ask-streaming，见 globals.css）；
 * - 正文里的 [n] 引用可点：滚到对应来源卡片并高亮一下。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import type { WikiSearchResultItem } from '@/components/search/WikiSearchResults';
import ChatMarkdown from './ChatMarkdown';
import DegradedResults from './DegradedResults';
import SiteSearchStep from './SiteSearchStep';
import SourceCards, { sourceDomId } from './SourceCards';
import type { WikiAskMessage, WikiSiteSearchPart, WikiSourceEntry, WikiTextPart } from './transport';

/** 引用高亮停留时长 */
const FLASH_MS = 1600;

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export default function AssistantMessage({
  message,
  question,
  streaming,
}: {
  message: WikiAskMessage;
  /** 这一轮的提问（降级结果的 snippet 高亮用） */
  question: string;
  /** 它是最后一条消息且仍在生成 */
  streaming: boolean;
}) {
  const t = useTranslations('wiki');
  const [flash, setFlash] = useState<number | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (flashTimer.current) clearTimeout(flashTimer.current);
    },
    []
  );

  const jumpToSource = useCallback(
    (n: number) => {
      const el = document.getElementById(sourceDomId(message.id, n));
      if (!el) return;
      el.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' });
      setFlash(n);
      if (flashTimer.current) clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setFlash(null), FLASH_MS);
    },
    [message.id]
  );

  const steps: WikiSiteSearchPart[] = [];
  const texts: WikiTextPart[] = [];
  let sources: WikiSourceEntry[] = [];
  let degradedResults: WikiSearchResultItem[] | null = null;
  for (const part of message.parts) {
    if (part.type === 'tool-site_search') steps.push(part);
    else if (part.type === 'text') texts.push(part);
    // 来源快照同 id 原地覆盖，消息上只会有一份；取最后到达的
    else if (part.type === 'data-wiki-sources' && Array.isArray(part.data)) sources = part.data;
    else if (part.type === 'data-wiki-degraded' && Array.isArray(part.data)) degradedResults = part.data;
  }

  if (steps.length === 0 && sources.length === 0 && !degradedResults && texts.length === 0) return null;

  const lastTextIndex = texts.length - 1;

  return (
    <article className="flex flex-col gap-3" aria-label={t('askAnswerLabel')}>
      {/* mono 标识行：一眼区分提问与回答 */}
      <p className="font-mono text-[10px] font-medium uppercase tracking-[0.26em] text-primary/80" aria-hidden="true">
        AI
      </p>
      {steps.map((step) => (
        <SiteSearchStep key={step.toolCallId} part={step} />
      ))}
      {sources.length > 0 && <SourceCards messageId={message.id} sources={sources} highlight={flash} />}
      {degradedResults && <DegradedResults results={degradedResults} question={question} />}
      {texts.length > 0 && (
        <div className="text-[15px] leading-[1.7] text-foreground/90" aria-live="polite">
          {texts.map((text, index) => (
            <ChatMarkdown
              key={index}
              text={text.text}
              sourceCount={sources.length}
              streaming={streaming && index === lastTextIndex && text.state === 'streaming'}
              onCitation={jumpToSource}
            />
          ))}
        </div>
      )}
    </article>
  );
}
