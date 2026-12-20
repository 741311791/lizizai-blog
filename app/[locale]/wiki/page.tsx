import PageHeaderV2 from '@/components/ui-v2/PageHeaderV2';
import { getWikiIndex, getDocxNodes, type WikiNodeMeta } from '@/lib/wiki-data';
import { Link } from '@/i18n/navigation';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { FileText, Table2, Presentation, FolderClosed, ChevronRight } from 'lucide-react';

export const revalidate = 3600; // ISR: 每小时重新验证（与文章列表页同频）

/**
 * 层级树节点：wiki.json 的 path（祖先 title 链）还原成树。
 * 非直系节点（父节点不在索引中，如权限过滤）提升到根级，保证不丢条目。
 */
interface WikiTreeNode {
  node: WikiNodeMeta;
  children: WikiTreeNode[];
}

function buildWikiTree(nodes: WikiNodeMeta[]): WikiTreeNode[] {
  const keyOf = (path: string[], title: string) => [...path, title].join('\u203a');
  const map = new Map<string, WikiTreeNode>();
  for (const node of nodes) {
    map.set(keyOf(node.path, node.title), { node, children: [] });
  }

  const roots: WikiTreeNode[] = [];
  for (const treeNode of map.values()) {
    const parentKey = treeNode.node.path.join('\u203a');
    const parent = treeNode.node.path.length > 0 ? map.get(parentKey) : undefined;
    if (parent) {
      parent.children.push(treeNode);
    } else {
      roots.push(treeNode); // 根节点 or 孤儿（父不在索引）
    }
  }
  return roots;
}

/** 非 docx 节点的类型图标（sheet/bitable/文件等仅导航，不落正文） */
function NonDocIcon({ objType }: { objType: string }) {
  const cls = 'mt-0.5 h-4 w-4 shrink-0 text-muted-foreground/50';
  if (objType === 'sheet' || objType === 'bitable') return <Table2 className={cls} />;
  if (objType === 'slides') return <Presentation className={cls} />;
  return <FolderClosed className={cls} />;
}

function TreeNodeRow({ treeNode, depth, t }: { treeNode: WikiTreeNode; depth: number; t: (key: string) => string }) {
  const { node, children } = treeNode;
  const isDoc = node.objType === 'docx' && node.slug;

  return (
    <li>
      <div
        className="group flex items-center gap-2.5 rounded-md px-3 py-2 transition-colors hover:bg-muted/40"
        style={{ paddingLeft: `${0.75 + depth * 1.25}rem` }}
      >
        {isDoc ? (
          <>
            <FileText className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground/70 transition-colors group-hover:text-primary/80" />
            <Link
              href={`/wiki/${node.slug}`}
              className="min-w-0 flex-1 truncate text-[15px] text-muted-foreground transition-colors hover:text-primary"
              title={node.title}
            >
              {node.title}
            </Link>
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/30 transition-colors group-hover:text-primary/70" />
          </>
        ) : (
          <>
            <NonDocIcon objType={node.objType} />
            <span className="min-w-0 flex-1 truncate text-[15px] text-muted-foreground/60" title={node.title}>
              {node.title}
            </span>
            <span className="shrink-0 font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground/40">
              {t('nonDocHint')}
            </span>
          </>
        )}
      </div>
      {children.length > 0 && (
        <ul>
          {children.map((child) => (
            <TreeNodeRow key={child.node.nodeToken} treeNode={child} depth={depth + 1} t={t} />
          ))}
        </ul>
      )}
    </li>
  );
}

export default async function WikiPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getTranslations('wiki');

  const index = await getWikiIndex();
  const nodes = index?.nodes ?? [];
  const docxCount = getDocxNodes(nodes).length;
  const tree = buildWikiTree(nodes);

  return (
    <div className="container mx-auto max-w-[1200px] px-4 py-12">
      {/* 页头（对齐归档/分类页 PageHeaderV2 风格） */}
      <PageHeaderV2
        variant="rails"
        count={docxCount}
        countLabel={t('docCount')}
        title={t('title')}
        description={t('subtitle')}
      />

      {/* 层级树 */}
      {nodes.length > 0 ? (
        <div className="mx-auto max-w-3xl">
          <div className="overflow-hidden rounded-xl border border-border/80 bg-card/40">
            <ul className="p-2">
              {tree.map((treeNode) => (
                <TreeNodeRow key={treeNode.node.nodeToken} treeNode={treeNode} depth={0} t={t} />
              ))}
            </ul>
          </div>
          <p className="mt-4 text-center font-mono text-[10px] uppercase tracking-[0.22em] text-muted-foreground/50">
            {index?.syncedAt ? `Synced · ${index.syncedAt.slice(0, 10)}` : null}
          </p>
        </div>
      ) : (
        /* 空态：索引拉不到（同步未跑/数据源不可达）不阻塞渲染 */
        <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-full border border-primary/25 bg-primary/5">
            <FileText className="h-5 w-5 text-primary/70" />
          </div>
          <p className="font-mono text-[11px] uppercase tracking-[0.26em] text-muted-foreground/80">
            {t('emptyTitle')}
          </p>
          <p className="text-sm text-muted-foreground/60">{t('emptyDesc')}</p>
        </div>
      )}
    </div>
  );
}
