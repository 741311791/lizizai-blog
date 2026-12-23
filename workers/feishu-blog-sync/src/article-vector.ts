/**
 * 文章向量索引线（Actions 侧，R1/R2）
 *
 * 架构（design.md §1）：读 articles.json 语料 → per-article updatedAt vs state 高水位
 * 算增量 → 逐篇拉 content.md（公开 URL，3 次重试退避）→ 复用 wiki-sync 的 chunkMarkdown
 * 分块 → chunks.json 落盘（articles/{cat}/{slug}/ 树内，派生缓存）→ article-vector-delta.json
 * 落盘（upserts 内嵌 chunk texts）→ article-vector-state.json 高水位落盘。
 *
 * delta 内嵌 texts 的理由（50 subrequest 约束，design.md §1）：全量首轮 257 篇 ≈ 1500
 * chunks，worker 逐篇读 chunks.json 远超免费层单请求 50 subrequest 上限；内嵌后 worker
 * 端只需读 1 个 delta + 分批 embed/upsert ≈ 30 subrequests（worker 消费见 Phase 2）。
 *
 * 增量契约与 wiki-sync.ts 同源（wiki-search-vectorize.md / feishu-sync-incremental.md）：
 * - 每 10 篇中途快照，delta 先于 state 落盘（被杀窗口 = state 旧 + delta 新 → 下轮
 *   重判重拉覆盖 delta 自愈；反序则 state 新 + delta 缺 → 向量更新永久丢失）
 * - 缩容剪枝记旧块数，随快照即时累积（不是末尾才算）
 * - 拉取最终失败的文章不入 delta/state（高水位不推进），下轮重判自愈
 * - 删除断路器：增量轮 deletes 占存量 >50% 时拒绝删除（articles.json 瞬时故障按空语料
 *   处理的误删防护——"语料里消失"的判断只在语料本身可信时执行；forceSync 豁免）
 *
 * 与 sync.ts（文章管线）并列：独立文件、独立状态键，articles 管线零感知。
 */

import { chunkMarkdown } from './wiki-sync';
import { isForcedTarget, type R2Bucket, type SyncEnv } from './sync';

// ─── 类型定义 ───

/** articles.json 条目中本模块消费的字段（完整定义见 sync.ts ArticleMeta；取子集便于构造与容错） */
export interface ArticleMetaLite {
  slug: string;
  title: string;
  category?: { name: string; slug: string };
  updatedAt?: string;
}

/** article-vector-state.json 单条：高水位（updatedAt）+ 块数（对账/删除 id 段）+ 目录定位（category） */
export interface ArticleVectorStateEntry {
  category: string;
  updatedAt: string;
  chunkCount: number;
}

/** blog-data/article-vector-state.json 顶层结构 */
export interface ArticleVectorState {
  updatedAt: string; // 本轮索引时间（快照时间，非文章字段）
  articles: Record<string, ArticleVectorStateEntry>;
}

/** article-vector-delta.json 文件契约（worker 侧消费；texts 内嵌是 50 subrequest 约束的解法） */
export interface ArticleVectorDeltaFile {
  generatedAt: string;
  upserts: Array<{ slug: string; title: string; category: string; chunkCount: number; texts: string[] }>;
  deletes: Array<{ slug: string; chunkCount: number }>;
}

/** computeArticleDelta 输出（纯增量清单；deletes.chunkCount 取 state 旧值供 worker 生成待删 id 段） */
export interface ArticleDelta {
  upserts: Array<{ slug: string; title: string; category: string; updatedAt: string }>;
  deletes: Array<{ slug: string; chunkCount: number }>;
  unchanged: string[]; // 未变更文章 slug（高水位维持，不重拉）
}

export interface ArticleVectorResult {
  articleCount: number; // articles.json 语料条数
  indexed: number;      // 成功分块落盘的文章数
  skipped: number;      // 未变更跳过数
  deleted: number;      // 清理 R2 目录的删除数
  failed: number;       // content.md/chunks.json 最终失败数（不入 delta/state，下轮自愈）
}

// ─── 工具函数 ───

/** ISO → 毫秒（非法/缺失 → 0；与 wiki-sync 同规则，防止 Date.parse 数字串 NaN 恒 false 的老坑） */
function isoToMs(iso: string): number {
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : 0;
}

/** 列出前缀下所有对象 key（cursor 翻页到底，删除目录用；与 wiki-sync 同实现） */
async function listAllKeys(r2: R2Bucket, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await r2.list({ prefix, cursor });
    keys.push(...page.objects.map(o => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

/**
 * 加载 articles.json 语料：R2 读取异常重试 3 次（1s/2s 退避，与 fetchContentMd 同防护
 * 强度）；不存在/脏数据（解析失败/非数组）是确定性结果不重试，按空语料 + 告警，不抛错。
 * 空语料方向的误删风险由 indexArticles 的删除断路器兜底：本线删除依据是"语料里消失"，
 * 语料本身可疑时必须停手（sync.ts 删除依据飞书新鲜扫描、读失败方向安全，两者不同构，
 * 不可照搬其容错语义）
 */
async function loadArticlesMeta(r2: R2Bucket, r2BasePath: string): Promise<ArticleMetaLite[]> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const obj = await r2.get(`${r2BasePath}/articles.json`);
      if (!obj) {
        console.warn('[article-vector] articles.json 不存在，按空语料处理（删除断路器将拦截批量删除）');
        return [];
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(await obj.arrayBuffer()));
      } catch (err) {
        console.warn(`[article-vector] articles.json 解析失败（脏数据不重试），按空语料处理: ${err}`);
        return [];
      }
      if (!Array.isArray(parsed)) {
        console.warn('[article-vector] articles.json 结构异常（非数组），按空语料处理');
        return [];
      }
      return parsed as ArticleMetaLite[];
    } catch (err) {
      lastErr = err;
      console.error(`[article-vector] articles.json 读取失败 (${attempt}/3): ${err}`);
      if (attempt < 3) await new Promise(r => setTimeout(r, 1000 * attempt));
    }
  }
  console.warn(`[article-vector] articles.json 连续 3 次读取失败，按空语料处理（删除断路器将拦截批量删除）: ${lastErr}`);
  return [];
}

/** 加载向量高水位 state（缺失/解析失败按空 state：全量视为新增。空 state 方向安全——只产生 upsert 不产生删除） */
async function loadState(r2: R2Bucket, key: string): Promise<ArticleVectorState> {
  try {
    const obj = await r2.get(key);
    if (!obj) return { updatedAt: '', articles: {} };
    const parsed = JSON.parse(new TextDecoder().decode(await obj.arrayBuffer())) as ArticleVectorState;
    if (!parsed || typeof parsed !== 'object' || !parsed.articles || typeof parsed.articles !== 'object') {
      console.warn('[article-vector] article-vector-state.json 结构异常，按空 state 处理');
      return { updatedAt: '', articles: {} };
    }
    return parsed;
  } catch (err) {
    console.warn(`[article-vector] article-vector-state.json 读取失败，按空 state 处理: ${err}`);
    return { updatedAt: '', articles: {} };
  }
}

// ─── 增量判断（delta 计算，纯函数） ───

/**
 * 计算本轮文章向量增量清单：
 * - deletes：articles.json 消失但有 state 的 slug（chunkCount 取 state 旧值；
 *   category 也从 state 取——indexArticles 删 R2 目录时用）
 * - upserts：forceSync / 标题命中 only 关键字 / 无 state / updatedAt > 高水位
 * - unchanged：其余（高水位维持）
 *
 * 口径契约：updatedAt 与 state 高水位同源——高水位就是上轮从同一 articles.json
 * 观测并落盘的 updatedAt，无第二种口径（feishu-sync-incremental.md 口径教训的结构性保证）。
 * 纯函数，便于单元测试
 */
export function computeArticleDelta(
  articlesMeta: ArticleMetaLite[],
  state: ArticleVectorState,
  forceSync = false,
  only: string[] = [],
): ArticleDelta {
  const cachedAll = state.articles || {};
  const presentSlugs = new Set(articlesMeta.map(a => a.slug));

  const deletes: ArticleDelta['deletes'] = [];
  for (const [slug, entry] of Object.entries(cachedAll)) {
    if (!presentSlugs.has(slug)) {
      deletes.push({ slug, chunkCount: entry?.chunkCount ?? 0 });
    }
  }

  const upserts: ArticleDelta['upserts'] = [];
  const unchanged: string[] = [];
  for (const a of articlesMeta) {
    const category = a.category?.slug || 'uncategorized';
    const cached = cachedAll[a.slug];
    const forced = forceSync || isForcedTarget(a.title || '', only);
    const changed = !cached || isoToMs(a.updatedAt || '') > isoToMs(cached?.updatedAt || '');
    if (forced || changed) {
      upserts.push({ slug: a.slug, title: a.title || '', category, updatedAt: a.updatedAt || '' });
    } else {
      unchanged.push(a.slug);
    }
  }

  return { upserts, deletes, unchanged };
}

// ─── 正文拉取与分块 ───

/**
 * 拉取单篇正文（公开 URL）：3 次重试 + 退避（1s/2s），全部失败返回 null。
 * 加 ?t= 绕过 CDN 缓存——本轮 performSync 刚重写的 content.md 不允许读到旧缓存
 * （feishu-sync-incremental.md：R2 公开 URL 有 CDN 缓存）
 */
async function fetchContentMd(url: string): Promise<string | null> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${url}?t=${Date.now()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      console.error(`  [article-vector] content.md 拉取失败 (${attempt}/3): ${url}`, err);
      if (attempt < 3) await new Promise(r => setTimeout(r, 1000 * attempt));
    }
  }
  return null;
}

// ─── 主流程 ───

/** 中途快照间隔（每 N 篇成功索引快照一次，对齐 performSync/performWikiSync 的每 10 篇） */
const SNAPSHOT_EVERY = 10;

/**
 * 执行文章向量索引：语料加载 → 增量清单 → 删除清理 → 逐篇拉正文/分块/chunks.json
 * → delta（texts 内嵌）与 state 高水位落盘。
 * 默认增量，forceSync=true 全量；only 非空时标题命中关键字的文章跳过增量判断。
 */
export async function indexArticles(env: SyncEnv, forceSync = false, only: string[] = []): Promise<ArticleVectorResult> {
  const base = env.R2_BASE_PATH;
  const stateKey = `${base}/article-vector-state.json`;
  const deltaKey = `${base}/article-vector-delta.json`;
  console.log(`[article-vector] 开始${forceSync ? '全量' : '增量'}索引 (${new Date().toISOString()})`);

  // 1. 语料与状态加载（均容错，不抛错）
  const articlesMeta = await loadArticlesMeta(env.R2, base);
  const oldState = await loadState(env.R2, stateKey);
  console.log(`[article-vector] 语料 ${articlesMeta.length} 篇, state ${Object.keys(oldState.articles).length} 条`);

  // 2. 增量清单
  const delta = computeArticleDelta(articlesMeta, oldState, forceSync, only);
  console.log(`[article-vector] 需索引 ${delta.upserts.length}, 未变更 ${delta.unchanged.length}, 待删除 ${delta.deletes.length}`);

  // 2.5 删除断路器：增量轮 deletes 占存量比例异常（>50%）→ 疑似 articles.json 读取异常/损坏
  //     （瞬时故障按空语料会把存量全部判为"消失"，而删除面是整个文章目录含 content.md 本体，
  //     误删后 performSync 全 skip 不可自愈）。拒绝本轮删除（跳过 R2 目录清理 + delta.deletes
  //     置空），只保留增量索引，下轮语料恢复正常后重判。forceSync 豁免（人工明确全量重建）
  const stateCount = Object.keys(oldState.articles).length;
  let effectiveDeletes = delta.deletes;
  if (!forceSync && delta.deletes.length > 0 && delta.deletes.length > stateCount * 0.5) {
    console.error(`[article-vector] 删除异常占比 ${delta.deletes.length}/${stateCount}，疑似 articles.json 读取异常，本轮跳过删除（确认无误时用 --force 全量重建）`);
    effectiveDeletes = [];
  }

  // 3. 先删后写：articles.json 消失的文章先清 R2 目录（cat 从 state 取）。
  //    放在正文索引之前，避免同名 slug 换分类/重建时目录被本轮删除误伤
  let deleted = 0;
  for (const d of effectiveDeletes) {
    const cat = oldState.articles[d.slug]?.category || '';
    if (!cat) {
      console.warn(`[article-vector] 删除跳过 ${d.slug}: state 缺 category 无法定位目录（向量删除仍随 delta 下发）`);
      continue;
    }
    try {
      const keys = await listAllKeys(env.R2, `${base}/articles/${cat}/${d.slug}/`);
      for (const key of keys) await env.R2.delete(key);
      deleted++;
      console.log(`  已删除: ${d.slug} (${keys.length} 个对象)`);
    } catch (err) {
      console.error(`[article-vector] 删除失败 ${d.slug}:`, err);
    }
  }

  // ─── 向量 delta/state 装配（中途快照与末尾完整写共用；定义在循环前以便快照调用） ───
  // 旧 delta 是否未消费：中途快照与末尾完整写都会覆盖它，覆盖时日志提示（只读一次，循环外）
  const oldDelta = await env.R2.get(deltaKey);
  let deltaOverwriteWarned = false;
  // 本轮已成功分块的文章（入 delta.upserts 与新 state）；失败文章不入，高水位不推进 → 下轮自愈
  const succeeded: Array<{ slug: string; title: string; category: string; updatedAt: string; texts: string[] }> = [];
  const deletedSlugs = new Set(effectiveDeletes.map(d => d.slug));

  // 缩容剪枝：重拉后块数变少的文章，旧高位 id 段成为孤儿向量 → 记入 deletes（旧块数，
  // worker 先删后插收敛）。随快照即时累积（按当前 succeeded 现算）：
  // 被杀于最后快照之后时剪枝条目已在盘中，不会产生孤儿向量
  const pruneDeletes = (): ArticleVectorDeltaFile['deletes'] =>
    succeeded
      .filter(u => (oldState.articles[u.slug]?.chunkCount ?? 0) > u.texts.length)
      .map(u => ({ slug: u.slug, chunkCount: oldState.articles[u.slug]!.chunkCount }));

  const deltaSnapshot = (generatedAt: string): ArticleVectorDeltaFile => ({
    generatedAt,
    upserts: succeeded.map(u => ({
      slug: u.slug,
      title: u.title,
      category: u.category,
      chunkCount: u.texts.length,
      texts: u.texts, // texts 内嵌：worker 端免逐篇读 R2（50 subrequest 约束的解法）
    })),
    deletes: [...effectiveDeletes, ...pruneDeletes()],
  });

  // 新 state = 旧 state − 本轮删除 + 本轮成功索引（未变更条目原样保留高水位）
  const stateSnapshot = (ts: string): ArticleVectorState => {
    const articles: Record<string, ArticleVectorStateEntry> = {};
    for (const [slug, entry] of Object.entries(oldState.articles)) {
      if (!deletedSlugs.has(slug)) articles[slug] = entry;
    }
    for (const u of succeeded) {
      articles[u.slug] = { category: u.category, updatedAt: u.updatedAt, chunkCount: u.texts.length };
    }
    return { updatedAt: ts, articles };
  };

  async function putDeltaFile(file: ArticleVectorDeltaFile): Promise<void> {
    if (oldDelta && !deltaOverwriteWarned) {
      deltaOverwriteWarned = true;
      console.warn('[article-vector] 旧 article-vector-delta.json 未被 worker 消费，本轮将覆盖；旧 delta 中未被本轮包含的待处理条目将丢失（必要时 --force/--only 补拉）');
    }
    await env.R2.put(deltaKey, JSON.stringify(file, null, 2), {
      httpMetadata: { contentType: 'application/json' },
    });
    console.log(`[article-vector] 向量 delta 落盘: upserts=${file.upserts.length}, deletes=${file.deletes.length}`);
  }

  const putStateFile = async (state: ArticleVectorState): Promise<void> => {
    await env.R2.put(stateKey, JSON.stringify(state, null, 2), {
      httpMetadata: { contentType: 'application/json' },
    });
  };

  // 4. 逐篇顺序处理：拉正文 → chunkMarkdown（复用 wiki-sync 导出，不复制实现）→ chunks.json 落盘
  const startedAt = new Date().toISOString();
  let indexed = 0, failed = 0;

  for (const u of delta.upserts) {
    const url = `${env.R2_PUBLIC_URL}/${base}/articles/${u.category}/${u.slug}/content.md`;
    const markdown = await fetchContentMd(url);
    if (markdown === null) {
      // 最终失败：不入 delta/state（高水位不推进）→ 下轮重判变更重拉自愈
      failed++;
      continue;
    }
    const chunks = chunkMarkdown(markdown, u.title);
    const texts = chunks.map(c => c.text);
    try {
      await env.R2.put(`${base}/articles/${u.category}/${u.slug}/chunks.json`, JSON.stringify({ chunks }, null, 2), {
        httpMetadata: { contentType: 'application/json' },
      });
    } catch (err) {
      console.error(`[article-vector] chunks.json 落盘失败 ${u.slug}:`, err);
      failed++;
      continue;
    }
    succeeded.push({ slug: u.slug, title: u.title, category: u.category, updatedAt: u.updatedAt, texts });
    indexed++;
    console.log(`  已索引: ${u.title} (${texts.length} 块)`);

    // 中断恢复：每 10 篇中途快照。delta 先于 state 落盘（顺序即恢复语义）：
    // 被杀于两写之间 → state 旧 + delta 新 → 下轮这些文章重判变更重拉并覆盖 delta，自动收敛；
    // 反序则会 state 新 + delta 缺 → 已索引文章的向量更新永久丢失。
    // 剪枝条目随 delta 一并落盘（pruneDeletes 即时累积）
    if (indexed % SNAPSHOT_EVERY === 0) {
      await putDeltaFile(deltaSnapshot(startedAt));
      await putStateFile(stateSnapshot(startedAt));
    }
  }

  // 5. 末尾完整写：有变更（成功索引或待删除）→ 覆盖 delta + state（delta 先行，同快照顺序）；
  //    本轮无变更且旧 delta 未消费 → 保留旧文件（wiki 同语义）
  const finalDelta = deltaSnapshot(new Date().toISOString());
  if (finalDelta.upserts.length > 0 || finalDelta.deletes.length > 0) {
    await putDeltaFile(finalDelta);
    await putStateFile(stateSnapshot(new Date().toISOString()));
  } else if (oldDelta) {
    console.log('[article-vector] 本轮无变更，保留未消费的 article-vector-delta.json 待 worker /wiki/reindex 处理');
  }

  console.log(`[article-vector] 索引完成: 语料 ${articlesMeta.length} 篇 (索引: ${indexed}, 跳过: ${delta.unchanged.length}, 删除: ${deleted}, 失败: ${failed})`);

  return { articleCount: articlesMeta.length, indexed, skipped: delta.unchanged.length, deleted, failed };
}
