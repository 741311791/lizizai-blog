'use client';

/**
 * WikiSearchResults — SearchDialog 的「知识库」语义搜索分组（R6，Phase 3）
 *
 * - useWikiSearch：调 Worker 公开端点 /wiki/search（sync.lizizai.xyz），请求序号防竞态
 *   （与 usePagefind 同模式）；由 SearchDialogV2 现有 200ms 防抖内并行触发
 * - WikiSearchResults：分组渲染 + snippet 关键词高亮（简单 split；语义查询无字面命中时原文显示）
 * - 不改变现有 Pagefind 文章搜索行为，仅在其后追加分组
 */

import { useState, useCallback, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { BookOpen, Loader2 } from 'lucide-react';

/** /wiki/search 响应条目（worker wiki-search.ts WikiSearchResult 契约） */
export interface WikiSearchResultItem {
  slug: string;
  title: string;
  path: string; // " › " join 的面包屑
  snippet: string;
  score: number;
  url: string; // /{lang}/wiki/{slug}
}

// NEXT_PUBLIC_SYNC_URL 的既有约定是完整触发端点（含 /sync 路径，见 app/api/admin/sync/route.ts），
// /wiki/search 只需要 worker origin：剥掉尾部 /sync，无该后缀时原样使用
const SYNC_BASE = (process.env.NEXT_PUBLIC_SYNC_URL || 'https://sync.lizizai.xyz/sync').replace(/\/sync\/?$/, '');

export function useWikiSearch(lang: string) {
  const [results, setResults] = useState<WikiSearchResultItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  // 递增请求序号：慢的旧查询返回时若已有更新的查询，丢弃过期结果
  const requestIdRef = useRef(0);

  const search = useCallback(
    async (query: string) => {
      const requestId = ++requestIdRef.current;
      const q = query.trim();

      if (q.length < 2) {
        setResults([]);
        setLoading(false);
        setError(false);
        return;
      }

      setLoading(true);
      setError(false);
      try {
        const res = await fetch(
          `${SYNC_BASE}/wiki/search?q=${encodeURIComponent(q)}&lang=${encodeURIComponent(lang)}`
        );
        if (!res.ok) throw new Error(`wiki search ${res.status}`);
        const data = await res.json();
        if (requestIdRef.current !== requestId) return;
        setResults(Array.isArray(data?.results) ? (data.results as WikiSearchResultItem[]) : []);
      } catch {
        if (requestIdRef.current !== requestId) return;
        setResults([]);
        setError(true);
      } finally {
        if (requestIdRef.current === requestId) {
          setLoading(false);
        }
      }
    },
    [lang]
  );

  return { results, loading, error, search };
}

/** snippet 关键词高亮：按 query 大小写不敏感 split，命中段金色 mark */
function HighlightSnippet({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = text.split(new RegExp(`(${escaped})`, 'gi'));
  return (
    <>
      {parts.map((part, i) =>
        part.toLowerCase() === q.toLowerCase() ? (
          <mark key={i} className="rounded-sm bg-primary/15 px-0.5 text-primary">
            {part}
          </mark>
        ) : (
          part
        )
      )}
    </>
  );
}

interface WikiSearchResultsProps {
  results: WikiSearchResultItem[];
  loading: boolean;
  error: boolean;
  query: string; // 原始输入（高亮用）
  onSelect: (url: string) => void;
}

export default function WikiSearchResults({ results, loading, error, query, onSelect }: WikiSearchResultsProps) {
  const t = useTranslations('wiki');

  // 加载中且尚无结果：细分加载行（不与 Pagefind 结果区抢空间）
  if (loading && results.length === 0) {
    return (
      <div className="flex items-center gap-2 border-b border-border/60 px-4 py-3">
        <Loader2 className="h-3.5 w-3.5 animate-spin text-primary/70" />
        <span className="font-mono text-[10px] uppercase tracking-[0.22em] text-muted-foreground/70">
          {t('searchLoading')}
        </span>
      </div>
    );
  }

  // 错误态：一行弱提示，不打断文章结果
  if (error) {
    return (
      <div className="border-b border-border/60 px-4 py-2.5">
        <span className="font-mono text-[10px] uppercase tracking-[0.22em] text-muted-foreground/50">
          {t('searchError')}
        </span>
      </div>
    );
  }

  if (results.length === 0) return null;

  return (
    <div>
      {/* 分组标行：与顶部 Search 标行同款 mono 语言 */}
      <div className="sticky top-0 z-10 border-b border-border/60 bg-background/95 backdrop-blur">
        <div className="flex items-center justify-between px-4 py-2">
          <p className="font-mono text-[10px] font-medium uppercase tracking-[0.26em] text-primary">
            {t('searchGroup')}
          </p>
          <p className="font-mono text-[10px] uppercase tracking-[0.22em] text-muted-foreground/60">
            Semantic · Vectorize
          </p>
        </div>
      </div>
      {results.map((result) => (
        <button
          key={result.url}
          onClick={() => onSelect(result.url)}
          className="group relative flex w-full items-start gap-3 border-b border-border/60 px-4 py-3 text-left transition-colors last:border-0 hover:bg-muted/60"
        >
          {/* 左侧金色游标指示条（与文章结果项同款） */}
          <span
            aria-hidden="true"
            className="absolute left-0 top-0 h-full w-[2px] origin-top scale-y-0 bg-primary transition-transform duration-200 group-hover:scale-y-100"
          />
          <BookOpen className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground/70 transition-colors group-hover:text-primary/80" />
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-3">
              <span className="truncate text-sm font-medium">{result.title}</span>
              {result.path && (
                <span className="shrink-0 truncate font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground/60">
                  {result.path}
                </span>
              )}
            </div>
            {result.snippet && (
              <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                <HighlightSnippet text={result.snippet} query={query} />
              </p>
            )}
          </div>
        </button>
      ))}
    </div>
  );
}
