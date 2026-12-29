'use client';

/**
 * ChatMarkdown — 问答回答的轻量 Markdown 渲染（约 15px / 1.7，间距比文章正文紧凑）。
 *
 * 回答来自外部模型，按不可信文本处理：
 * - 只用 react-markdown + remark-gfm，不接 rehype-raw 或任何把输出当 HTML 解析的插件
 *   （原始 HTML 节点会被 react-markdown 直接丢弃）；
 * - 不加载输出里的图片（外链图片有追踪 / 混载风险），降级成一个链接；
 * - 外链新标签打开并带 noopener/noreferrer；站内相对地址走客户端路由。
 * 代码块只有 <pre><code>、不做语法高亮（体积大，聊天场景收益低）。
 * 不复用 components/article/MarkdownContent.tsx：它带 hljs / mermaid / katex，太重。
 *
 * 正文里的 [n] 引用标记先被改写成内部链接（linkifyCitations），再渲染成可点的小徽标，
 * 点击滚动到对应来源卡片。
 */

import { useMemo, type CSSProperties, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslations } from 'next-intl';
import { useRouter } from '@/i18n/navigation';
import { isSitePath } from './site-path';

/** 来源卡片链接的 href 约定：linkifyCitations 生成，下方 a 组件识别 */
const CITATION_HREF = /^#wiki-source-(\d{1,2})$/;

/** 代码段：围栏代码块（未闭合时到文末为止，流式输出中很常见）或行内代码 */
const CODE_RE = /(`{3,})[\s\S]*?(?:\1|$)|(`+)[^`]*?(?:\2|$)/g;

/**
 * [n] 引用标记：后面不能是 ( 或 :（排除 [1](url) 链接与 [1]: url 引用定义）。
 * 前一个字符在替换回调里手工检查（见 linkifyCitations），不用后行断言 `(?<!…)`——
 * Safari 16.4 之前把它当语法错误，会让整个模块解析失败。
 */
const CITATION_RE = /\[(\d{1,2})\](?!\(|:)/g;

/** 引用标记前面不允许出现的字符：标识符字符 / ) / ! / \ */
const CITATION_BLOCKER = /[\w)!\\]/;

/** 把正文里的 [n] 改写成指向来源卡片的内部链接；超出实际来源数量的编号保持原样 */
export function linkifyCitations(markdown: string, sourceCount: number): string {
  if (sourceCount < 1 || !markdown.includes('[')) return markdown;

  const linkify = (text: string) =>
    text.replace(CITATION_RE, (whole, n: string, offset: number) => {
      // 前面不能是标识符字符 / ) / ! / \：排除 arr[1]、foo()[1]、![1](…)、转义的 \[1]。
      // JS 的 \w 不含汉字，所以「融资[1]」能命中；不排除 ]，「[1][2]」这种相邻引用两个都能识别
      // （代价：没放进反引号的 m[0][2] 里的 [2] 会被当成引用）
      const before = offset > 0 ? text[offset - 1] : '';
      if (before && CITATION_BLOCKER.test(before)) return whole;
      const num = Number(n);
      return num >= 1 && num <= sourceCount ? `[[${num}]](#wiki-source-${num})` : whole;
    });

  // 代码段原样保留，只处理代码之间的文本
  let out = '';
  let last = 0;
  for (const match of markdown.matchAll(CODE_RE)) {
    const start = match.index;
    out += linkify(markdown.slice(last, start)) + match[0];
    last = start + match[0].length;
  }
  return out + linkify(markdown.slice(last));
}

const LINK_CLASS =
  'rounded-xs text-primary underline decoration-primary/40 underline-offset-4 transition-colors hover:decoration-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50';

function Heading({ children }: { children?: ReactNode }) {
  // 用 <p> 承载：globals.css 给 h1–h3 指定了衬线字体，聊天里的标题保持无衬线
  return <p className="mb-2 mt-5 font-semibold text-foreground first:mt-0">{children}</p>;
}

/** 普通链接：站内走客户端路由，其余新标签打开（判定的依据见 site-path.ts——不能只看是不是 // 开头） */
function MarkdownLink({ href, children }: { href: string; children?: ReactNode }) {
  const router = useRouter();
  const internal = isSitePath(href);
  if (internal) {
    return (
      <a
        href={href}
        className={LINK_CLASS}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
          e.preventDefault();
          router.push(href);
        }}
      >
        {children}
      </a>
    );
  }
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
      {children}
    </a>
  );
}

function Cell({ children, style, heading }: { children?: ReactNode; style?: CSSProperties; heading?: boolean }) {
  return heading ? (
    <th style={style} className="border-b border-border px-2.5 py-1.5 text-left font-semibold text-foreground">
      {children}
    </th>
  ) : (
    <td style={style} className="border-b border-border/60 px-2.5 py-1.5 align-top">
      {children}
    </td>
  );
}

const STATIC_COMPONENTS: Components = {
  p: ({ children }) => <p className="my-2.5 first:mt-0 last:mb-0">{children}</p>,
  h1: Heading,
  h2: Heading,
  h3: Heading,
  h4: Heading,
  h5: Heading,
  h6: Heading,
  ul: ({ children, className }) => (
    <ul className={className?.includes('contains-task-list') ? 'my-2.5 space-y-1 pl-1' : 'my-2.5 list-disc space-y-1 pl-5'}>
      {children}
    </ul>
  ),
  ol: ({ children }) => <ol className="my-2.5 list-decimal space-y-1 pl-5">{children}</ol>,
  li: ({ children, className }) => (
    <li className={className?.includes('task-list-item') ? 'flex list-none items-start gap-2' : 'pl-1'}>{children}</li>
  ),
  input: ({ checked }) => (
    <input type="checkbox" checked={checked} readOnly className="mt-[3px] size-3.5 shrink-0 accent-primary" />
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-3 border-l-2 border-primary/50 pl-4 text-muted-foreground">{children}</blockquote>
  ),
  // 代码块：pre 负责外观，内部的 code 去掉行内样式（[&_code] 选择器覆盖）
  pre: ({ children }) => (
    <pre className="my-3 overflow-x-auto rounded-lg border border-border/70 bg-muted/50 p-3.5 text-[13px] leading-[1.7] text-foreground [&_code]:rounded-none [&_code]:bg-transparent [&_code]:px-0 [&_code]:py-0 [&_code]:text-[13px] [&_code]:text-foreground">
      {children}
    </pre>
  ),
  code: ({ children }) => (
    <code className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-[13px] text-foreground/90">{children}</code>
  ),
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto">
      <table className="w-full border-collapse text-sm">{children}</table>
    </div>
  ),
  th: ({ children, style }) => <Cell heading style={style}>{children}</Cell>,
  td: ({ children, style }) => <Cell style={style}>{children}</Cell>,
  strong: ({ children }) => <strong className="font-semibold text-foreground">{children}</strong>,
  hr: () => <hr className="my-4 border-border/80" />,
};

export default function ChatMarkdown({
  text,
  sourceCount,
  streaming,
  onCitation,
}: {
  text: string;
  /** 该回答的来源数量：只把 [1..sourceCount] 做成可点引用 */
  sourceCount: number;
  /** 这段正文还在流式输出（末尾显示光标） */
  streaming: boolean;
  onCitation: (n: number) => void;
}) {
  const t = useTranslations('wiki');
  const markdown = useMemo(() => linkifyCitations(text, sourceCount), [text, sourceCount]);

  const components = useMemo<Components>(
    () => ({
      ...STATIC_COMPONENTS,
      a: ({ href, children }) => {
        const url = href ?? '';
        const citation = CITATION_HREF.exec(url);
        if (citation) {
          const n = Number(citation[1]);
          return (
            <button
              type="button"
              onClick={() => onCitation(n)}
              aria-label={t('askCitation', { n })}
              className="mx-0.5 inline-flex h-[18px] min-w-[18px] -translate-y-[2px] items-center justify-center rounded-sm border border-primary/30 bg-primary/10 px-1 font-mono text-[10px] font-medium leading-none text-primary transition-colors hover:bg-primary/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              {n}
            </button>
          );
        }
        if (!url) return <span>{children}</span>;
        return <MarkdownLink href={url}>{children}</MarkdownLink>;
      },
      img: ({ src, alt }) =>
        typeof src === 'string' && src ? <MarkdownLink href={src}>{alt || src}</MarkdownLink> : null,
    }),
    [onCitation, t],
  );

  return (
    <div className={streaming ? 'wiki-ask-streaming' : undefined}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {markdown}
      </ReactMarkdown>
    </div>
  );
}
