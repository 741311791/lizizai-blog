import PageHeaderV2 from '@/components/ui-v2/PageHeaderV2';
import { setRequestLocale } from 'next-intl/server';
import { getTranslations } from 'next-intl/server';
import WikiSearchView from '@/components/search/WikiSearchView';

export const revalidate = 3600; // ISR: 每小时重新验证（与文章列表页同频）

/**
 * 知识检索页：搜索框 + 全站向量检索结果（文章 + Wiki 混排）。
 * 页面本身无内容列表——内容发现统一走向量检索（12-22 任务用户决策）。
 */
export default async function WikiPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getTranslations('wiki');

  return (
    <div className="container mx-auto max-w-[1200px] px-4 py-12">
      <PageHeaderV2 variant="rails" title={t('title')} description={t('subtitle')} />

      <WikiSearchView />
    </div>
  );
}
