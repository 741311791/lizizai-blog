'use client';

/**
 * 问答视图内部共用的小件：type 徽标 / category 标 / 命中位置 / 站内链接。
 *
 * 样式逐字沿用 WikiSearchResults 结果行的视觉语言（hairline 胶囊 + mono 小字、金色 mono category、
 * ◎ 前缀的标题链）。那边的硬约束是 SearchDialog 分组行为零变化，所以这里复制类名而不去改它。
 */

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { useRouter } from '@/i18n/navigation';

export function TypeBadge({ type }: { type: 'article' | 'wiki' }) {
  const t = useTranslations('wiki');
  return (
    <span className="shrink-0 rounded-full border border-border/70 px-1.5 py-px font-mono text-[9px] uppercase leading-none tracking-[0.14em] text-muted-foreground/80">
      {type === 'article' ? t('searchTypeArticle') : t('searchTypeWiki')}
    </span>
  );
}

/** 分类标（仅 article 携带）：mono 金色强调 */
export function CategoryLabel({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 truncate font-mono text-[10px] font-medium uppercase tracking-[0.18em] text-primary/90">
      {children}
    </span>
  );
}

/** 命中位置：命中分块的标题链（如「今日概览 › 头部厂商动态」）；为空时不显示 */
export function ChunkHeading({ children }: { children?: string }) {
  if (!children) return null;
  return (
    <p className="mt-1 truncate font-mono text-[10px] uppercase tracking-[0.12em] text-primary/70">
      ◎ {children}
    </p>
  );
}

/**
 * 站内链接：左键走客户端路由（与现有结果行的 router.push 一致），修饰键 / 中键 / 右键交给浏览器。
 * 用 <a> 而不是 <button>：来源与检索结果本质是导航，可被读屏播报为链接，也能新标签打开。
 */
export function SiteLink({
  href,
  id,
  className,
  children,
}: {
  href: string;
  id?: string;
  className?: string;
  children: ReactNode;
}) {
  const router = useRouter();
  return (
    <a
      href={href}
      id={id}
      className={className}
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
