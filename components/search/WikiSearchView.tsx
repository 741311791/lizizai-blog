'use client';

/**
 * 知识检索页视图：AI 问答会话（/wiki 页专用，区别于 SearchDialog 的弹层检索）。
 *
 * - 消息列表与流式状态由 @ai-sdk/react 的 useChat 托管，纯内存：刷新即新会话，不做任何持久化；
 * - transport 是自定义的（wiki-ask/transport.ts）：端点在 AI 不可用时返回 200 JSON，SDK 默认 transport
 *   会把它当 SSE 解析后静默结束；
 * - 沿用页面的文档流滚动：有会话时输入条 sticky 在视口底部、会话区把页面撑到视口底；空态时输入框
 *   居中 + 一行提示。输入条始终是同一个 DOM 节点（只切外层类名），发出第一条提问后不丢焦点；
 * - 自动跟随：内容增长时滚到底；用户往上翻看后不再打扰，滚回底部恢复；发起提问 / 重试时恢复跟随；
 * - 提问 2–200 字符；流级错误给一句提示 + 重试；AI 不可用的那一轮回退成纯检索结果（降级 part）。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useChat } from '@ai-sdk/react';
import { useLocale, useTranslations } from 'next-intl';
import { SYNC_BASE } from '@/components/search/WikiSearchResults';
import { cn } from '@/lib/utils';
import AskComposer, { MAX_QUESTION_CHARS, MIN_QUESTION_CHARS } from './wiki-ask/AskComposer';
import AssistantMessage from './wiki-ask/AssistantMessage';
import { AskErrorNotice, ThinkingIndicator } from './wiki-ask/Status';
import { createWikiAskTransport, type WikiAskMessage, type WikiTextPart } from './wiki-ask/transport';

/** 离底部多少像素以内算「贴底」（容忍惯性滚动的抖动） */
const FOLLOW_SLACK = 24;

/** 一条消息的纯文本（text part 以换行拼接，与服务端取问题的口径一致） */
function messageText(message: WikiAskMessage): string {
  return message.parts
    .filter((part): part is WikiTextPart => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

/** 第 index 条消息所属这一轮的提问：从它往回找最近的一条 user 消息 */
function questionBefore(messages: WikiAskMessage[], index: number): string {
  for (let i = index; i >= 0; i--) {
    if (messages[i].role !== 'assistant') return messageText(messages[i]);
  }
  return '';
}

export default function WikiSearchView() {
  const t = useTranslations('wiki');
  const locale = useLocale();
  const transport = useMemo(
    () => createWikiAskTransport({ api: `${SYNC_BASE}/wiki/ask?lang=${locale}` }),
    [locale]
  );
  const { messages, status, error, sendMessage, stop, setMessages, clearError } = useChat<WikiAskMessage>({
    transport,
  });

  const [input, setInput] = useState('');
  const busy = status === 'submitted' || status === 'streaming';
  const hasMessages = messages.length > 0;

  const rootRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  // 是否跟随到底部；只由用户的滚动方向改写，见下方 scroll 监听
  const followRef = useRef(true);

  const submit = useCallback(() => {
    const text = input.trim();
    if (busy || text.length < MIN_QUESTION_CHARS || text.length > MAX_QUESTION_CHARS) return;
    setInput('');
    // 在上方翻看时发起提问 = 要看这一轮：恢复跟随，新提问与回答才会出现在视口里
    followRef.current = true;
    void sendMessage({ text });
  }, [input, busy, sendMessage]);

  // 重试 = 原样重发最后一条提问。sendMessage 带 messageId 是 SDK 的「截断重发」：截掉这条提问之后的
  // 半截回答与失败状态，不产生重复提问，两种失败形态（请求被拒 / 流中途断）都适用
  const retry = useCallback(() => {
    const question = [...messages].reverse().find((m) => m.role !== 'assistant');
    const text = question ? messageText(question).trim() : '';
    if (busy || text.length < MIN_QUESTION_CHARS || text.length > MAX_QUESTION_CHARS) return;
    // 重试入口在会话末尾的错误提示里：重试后同样要跟着看
    followRef.current = true;
    void sendMessage({ text, messageId: question?.id });
  }, [messages, busy, sendMessage]);

  // 新会话：先 stop（入口就同步置 abort 标志），否则在途的流会把消息再写回来。
  // 清空后页面高度骤缩，浏览器会把滚动位置钳在一个偏下的值——主动回到顶部，空态才是完整的
  const reset = useCallback(() => {
    void stop();
    clearError();
    setMessages([]);
    setInput('');
    followRef.current = true;
    window.scrollTo(0, 0);
  }, [stop, clearError, setMessages]);

  // 版面测量直接写 style，不进 React 状态：这些是布局数据，落成 state 只会多一轮渲染
  // 1) 会话区撑到视口底——sticky 输入条需要一块贴到视口底的容器才会吸在底部；量文档坐标，不受滚动影响
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const fit = () => {
      const top = root.getBoundingClientRect().top + window.scrollY;
      root.style.minHeight = `${Math.max(window.innerHeight - top, 0)}px`;
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, []);

  // 2) iOS 的软键盘不改变布局视口，贴底的输入条会被键盘盖住：按 visualViewport 的可见底边把它抬上来。
  //    桌面端与 Android 上 innerHeight === visualViewport.height，偏移恒为 0
  useLayoutEffect(() => {
    const composer = composerRef.current;
    const viewport = window.visualViewport;
    if (!composer || !viewport) return;
    const lift = () => {
      const offset = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
      composer.style.bottom = offset > 0 ? `${offset}px` : '';
    };
    viewport.addEventListener('resize', lift);
    viewport.addEventListener('scroll', lift);
    return () => {
      viewport.removeEventListener('resize', lift);
      viewport.removeEventListener('scroll', lift);
    };
  }, []);

  /** 跟随时调用：把「会话末尾」滚到输入条上沿 */
  const keepInPlace = useCallback(() => {
    const end = endRef.current?.getBoundingClientRect();
    const composer = composerRef.current?.getBoundingClientRect();
    if (!end || !composer) return;
    // 输入条吸在底部时它的上沿就是可见区底边；会话短、输入条没吸底时以视口底为准
    const visibleBottom = Math.min(composer.top, window.innerHeight);
    const overshoot = end.bottom - visibleBottom;
    if (overshoot > 0) window.scrollBy({ top: overshoot });
  }, []);

  useEffect(() => {
    let lastY = window.scrollY;
    const atEnd = () => {
      const end = endRef.current?.getBoundingClientRect();
      const composer = composerRef.current?.getBoundingClientRect();
      if (!end || !composer) return true;
      // 会话末尾就在输入条上方（或离它很近）才算贴底
      return end.bottom <= composer.top + FOLLOW_SLACK;
    };
    const onScroll = () => {
      const y = window.scrollY;
      const wentUp = y < lastY - 1;
      lastY = y;
      // 跟随中的下滚是程序自己滚的，不重新判定（否则一次大块内容到达会被误判成用户离开）；
      // 只有用户上滚、或本来就没跟随时，才看是否贴底
      if (wentUp || !followRef.current) followRef.current = atEnd();
    };
    const onResize = () => {
      if (followRef.current) keepInPlace();
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
    };
  }, [keepInPlace]);

  // 消息每更新一次（流式输出的每个 chunk）都尝试跟随
  useEffect(() => {
    if (followRef.current) keepInPlace();
  }, [messages, status, hasMessages, keepInPlace]);

  const last = messages[messages.length - 1];
  const lastParts = last?.role === 'assistant' ? last.parts : undefined;
  // 回答正文已经开始（首个 text-delta 到达）
  const answerStarted = lastParts?.some((part) => part.type === 'text' && part.text.length > 0) ?? false;
  // 检索行自己在动（带扫动线）时不叠加等待指示
  const toolRunning =
    lastParts?.some(
      (part) =>
        part.type === 'tool-site_search' &&
        (part.state === 'input-streaming' || part.state === 'input-available')
    ) ?? false;
  // 已提交、正文还没开始：要等检索 + 模型首内容（实测几秒到几十秒），用持续指示让人看得出在等。
  // 两段文案不同——还没有任何可见 part 时是「思考中」，检索行 / 来源已经出来之后是「正在生成回答」
  const showThinking = busy && !answerStarted && !toolRunning;
  const thinkingPhase =
    lastParts?.some((part) => part.type !== 'step-start') === true ? 'answering' : 'thinking';

  return (
    <div ref={rootRef} className="mx-auto flex max-w-3xl flex-col">
      {hasMessages && (
        <div className="flex flex-col gap-8 pb-3">
          {messages.map((message, index) =>
            message.role !== 'assistant' ? (
              <div key={message.id} className="flex justify-end">
                <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-lg rounded-br-sm border border-primary/20 bg-primary/10 px-4 py-2.5 text-[15px] leading-relaxed">
                  {messageText(message)}
                </p>
              </div>
            ) : (
              <AssistantMessage
                key={message.id}
                message={message}
                question={questionBefore(messages, index)}
                streaming={busy && message.id === last?.id}
              />
            )
          )}
          {showThinking && <ThinkingIndicator phase={thinkingPhase} />}
          {status === 'error' && error && <AskErrorNotice error={error} onRetry={retry} />}
        </div>
      )}

      {/* 自动跟随的锚点：会话末尾 */}
      <div ref={endRef} aria-hidden="true" />

      <div
        ref={composerRef}
        className={cn(
          'flex flex-col',
          hasMessages ? 'sticky bottom-0 z-10 bg-background/95 pb-4 pt-1' : 'flex-1 justify-center pb-8'
        )}
      >
        {/* 吸底时上方的一小段渐隐，让消息滑入输入条底下的过渡不生硬 */}
        {hasMessages && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 -top-10 h-10 bg-gradient-to-t from-background to-transparent"
          />
        )}
        <AskComposer
          value={input}
          onChange={setInput}
          onSubmit={submit}
          onStop={() => void stop()}
          onReset={hasMessages ? reset : undefined}
          busy={busy}
        />
      </div>

      {!hasMessages && (
        <p className="py-10 text-center text-sm text-muted-foreground/60">{t('askHint')}</p>
      )}
    </div>
  );
}
