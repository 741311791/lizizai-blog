/**
 * article-vector.ts 单元测试
 *
 * 覆盖：computeArticleDelta 增量四态（新增/updatedAt 变化/未变/消失）、forceSync 与
 * --only 定向强制、category 缺省与非法时间容错、slug 边界（中文/数字、不含 #）、
 * indexArticles 端到端（mock fetch + 内存 R2）：全量索引 delta 内嵌 texts 与 chunks.json
 * 一致、无变更轮保留未消费 delta、单篇变更仅重拉该篇、删除清目录、缩容剪枝记旧块数、
 * 中断模拟（第 10 篇后 state put 抛错 → delta 已在盘中含前 10 篇，delta 先于 state 的
 * 自愈语义）、拉取失败不入 delta/state 下轮自愈、articles.json/state 空/脏容错。
 *
 * 运行: npx tsx src/__tests__/article-vector.test.ts
 */

import {
  computeArticleDelta,
  indexArticles,
  type ArticleDelta,
  type ArticleMetaLite,
  type ArticleVectorDeltaFile,
  type ArticleVectorState,
  type ArticleVectorStateEntry,
} from '../article-vector';
import { slugifyWiki } from '../wiki-sync';
import type { SyncEnv } from '../sync';

let passed = 0;
let failed = 0;

function assert(condition: boolean, msg: string) {
  if (condition) { passed++; }
  else { console.error(`  FAIL: ${msg}`); failed++; }
}

/** 构造 articles.json 条目（本模块只消费 slug/title/category/updatedAt） */
function art(slug: string, updatedAt: string, category = '技术笔记', title = slug): ArticleMetaLite {
  return { slug, title, category: { name: category, slug: category }, updatedAt };
}

/** 构造 state 条目 */
function entry(category: string, updatedAt: string, chunkCount: number): ArticleVectorStateEntry {
  return { category, updatedAt, chunkCount };
}

const iso = (ms: number) => new Date(ms).toISOString();
const EMPTY_STATE: ArticleVectorState = { updatedAt: '', articles: {} };
const slugsOf = (d: ArticleDelta) => d.upserts.map(u => u.slug).join(',');

/** N 个标题节的正文（每节一段 → 恰好 N 块，用于 10 → 3 缩容场景） */
const headingDoc = (n: number) =>
  Array.from({ length: n }, (_, i) => `# 节${i}\n\n第${i}节正文内容，用于分块测试。`).join('\n\n');

// ─── e2e 公共装置 ───

/** 内存 R2Bucket：记录 put/delete 调用（与 wiki-sync.test.ts 同实现） */
function mockR2() {
  const store = new Map<string, string>();
  const puts: string[] = [];
  const deletes: string[] = [];
  return {
    store,
    puts,
    deletes,
    r2: {
      get: async (key: string) => {
        if (!store.has(key)) return null;
        const buf = new TextEncoder().encode(store.get(key)!).buffer as ArrayBuffer;
        return { arrayBuffer: async () => buf };
      },
      put: async (key: string, value: ArrayBuffer | string) => {
        store.set(key, typeof value === 'string' ? value : new TextDecoder().decode(value));
        puts.push(key);
      },
      list: async (opts?: { prefix?: string }) => ({
        objects: [...store.keys()]
          .filter(k => !opts?.prefix || k.startsWith(opts.prefix))
          .map(k => ({ key: k })),
        truncated: false,
      }),
      delete: async (key: string) => {
        store.delete(key);
        deletes.push(key);
      },
    } as any,
  };
}

/** 伪造公开 URL 的 content.md 拉取：按 slug 路由到 contents（URL 含分类段，正则匹配），未命中返回 404 */
function installContentFetchMock(contents: Map<string, string>, calls?: string[]) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = typeof input === 'string' ? input : input.url;
    calls?.push(url);
    for (const [slug, content] of contents) {
      if (new RegExp(`/articles/[^/?#]+/${slug}/content\\.md`).test(url)) {
        return new Response(content, { status: 200 });
      }
    }
    return new Response('not found', { status: 404 });
  }) as any;
  return { restore: () => { globalThis.fetch = realFetch; } };
}

function buildEnv(r2: any): SyncEnv {
  return {
    R2: r2,
    FEISHU_APP_ID: 'app',
    FEISHU_APP_SECRET: 'secret',
    FEISHU_FOLDER_TOKEN: 'unused',
    R2_BASE_PATH: 'blog-data',
    R2_PUBLIC_URL: 'https://cdn.test',
  };
}

const readDelta = (store: Map<string, string>): ArticleVectorDeltaFile | null =>
  store.has('blog-data/article-vector-delta.json')
    ? JSON.parse(store.get('blog-data/article-vector-delta.json')!) as ArticleVectorDeltaFile
    : null;
const readState = (store: Map<string, string>): ArticleVectorState | null =>
  store.has('blog-data/article-vector-state.json')
    ? JSON.parse(store.get('blog-data/article-vector-state.json')!) as ArticleVectorState
    : null;
const chunksKeyOf = (cat: string, slug: string) => `blog-data/articles/${cat}/${slug}/chunks.json`;

async function main() {
  console.log('\n── 测试: computeArticleDelta() 增量四态（新增/变更/未变/消失） ──\n');

  // 1. 四态：new-post 无 state → upsert；changed 时间推进 → upsert；same/older ≤ 高水位 → skip；
  //    gone 从 articles.json 消失 → deletes（chunkCount 取 state 旧值）
  {
    const t0 = iso(1000), t1 = iso(2000);
    const meta: ArticleMetaLite[] = [
      art('new-post', t1),
      art('changed', t1, '技术笔记', '变更篇'),
      art('same', t0),
      art('older', iso(500)),
    ];
    const state: ArticleVectorState = {
      updatedAt: '',
      articles: {
        changed: entry('技术笔记', t0, 3),
        same: entry('技术笔记', t0, 2),
        older: entry('生活随想', t0, 1),
        gone: entry('学习心得', t0, 4),
      },
    };
    const d = computeArticleDelta(meta, state, false, []);
    assert(slugsOf(d) === 'new-post,changed', `1a. upserts=[new-post,changed]，实测 [${slugsOf(d)}]`);
    assert(d.deletes.length === 1 && d.deletes[0].slug === 'gone' && d.deletes[0].chunkCount === 4,
      `1b. deletes=[gone×4]，实测 ${JSON.stringify(d.deletes)}`);
    assert(d.unchanged.includes('same') && d.unchanged.includes('older'), `1c. unchanged 含 same/older，实测 ${JSON.stringify(d.unchanged)}`);
    const changedUp = d.upserts.find(u => u.slug === 'changed')!;
    assert(changedUp.title === '变更篇' && changedUp.category === '技术笔记' && changedUp.updatedAt === t1,
      `1d. upsert 条目带 title/category/updatedAt，实测 ${JSON.stringify(changedUp)}`);
  }

  // 2. forceSync：全部进 upserts（含未变更的）；--only：标题命中跳过增量判断
  {
    const meta = [art('a', iso(1000), '技术笔记', '标题甲'), art('b', iso(1000), '技术笔记', '标题乙')];
    const state: ArticleVectorState = { updatedAt: '', articles: { a: entry('技术笔记', iso(1000), 1), b: entry('技术笔记', iso(1000), 1) } };
    const dForce = computeArticleDelta(meta, state, true, []);
    assert(slugsOf(dForce) === 'a,b', `2a. force 全量 upserts，实测 [${slugsOf(dForce)}]`);
    const dOnly = computeArticleDelta(meta, state, false, ['标题乙']);
    assert(slugsOf(dOnly) === 'b', `2b. --only 命中标题乙 → 仅 b upsert，实测 [${slugsOf(dOnly)}]`);
  }

  // 3. 容错：category 缺失 → 'uncategorized'；updatedAt 缺失/非法 → epoch 0（无缓存必同步、有缓存 skip）
  {
    const d1 = computeArticleDelta([{ slug: 'x', title: 'X' }], EMPTY_STATE, false, []);
    assert(d1.upserts.length === 1 && d1.upserts[0].category === 'uncategorized',
      `3a. 无 category → uncategorized，实测 ${JSON.stringify(d1.upserts)}`);
    const t0 = iso(1000);
    const cached = { updatedAt: '', articles: { y: entry('技术笔记', t0, 1) } };
    const d2 = computeArticleDelta([{ slug: 'y', title: 'Y', updatedAt: 'not-a-date' }], cached, false, []);
    assert(d2.upserts.length === 0 && d2.unchanged.includes('y'), '3b. 非法 updatedAt 视为 epoch 0 → 有缓存 skip');
    const d3 = computeArticleDelta([{ slug: 'y', title: 'Y', updatedAt: t0 }], { updatedAt: '', articles: { y: { category: '技术笔记', updatedAt: '', chunkCount: 1 } } }, false, []);
    assert(d3.upserts.length === 1, '3c. 缓存高水位为空（epoch 0）→ 文章有合法时间 → 需同步（自愈）');
  }

  console.log('\n── 测试: slug 边界（中文/数字、不含 #） ──\n');

  // 4. slug 含中文/数字原样处理；slugifyWiki 输出不含 '#'（article:{slug}#{idx} 向量 id 解析安全依赖此不变量）
  {
    const cnNum = slugifyWiki('TypeScript #高级 技巧 2026!');
    assert(!cnNum.includes('#'), `4a. slugifyWiki 输出不含 #，实测 ${cnNum}`);
    const d = computeArticleDelta([art('typescript-高级类型技巧-2026', iso(1000))], EMPTY_STATE, false, []);
    assert(d.upserts.length === 1 && d.upserts[0].slug === 'typescript-高级类型技巧-2026',
      `4b. 中文+数字 slug 原样进 delta，实测 ${slugsOf(d)}`);
  }

  console.log('\n── 测试: indexArticles() 端到端（mock fetch + 内存 R2） ──\n');

  // 5. 全量 → 无变更保留 delta → 单篇变更 → 删除 → 缩容剪枝，对齐 R1/R2/AC2/AC5 语义
  await testIndexE2E();

  // 6. 中断模拟：第 10 篇后 state put 抛错 → delta 已在盘中含前 10 篇（delta 先于 state 的自愈语义）
  await testCrashWritesMidLoopDelta();

  // 7. 拉取最终失败：不入 delta/state（高水位不推进）→ 修复后下轮自愈
  await testFetchFailureSelfHeal();

  // 8. 空/脏 articles.json 与 state 的容错分支
  await testDirtyTolerance();

  // 9. 删除断路器：增量轮 deletes 占存量 >50% 拦截（articles.json 读取异常的误删防护），forceSync 豁免
  await testDeleteCircuitBreaker();

  console.log(`\n═══════════════════════════════`);
  console.log(`  通过: ${passed}  失败: ${failed}`);
  console.log(`═══════════════════════════════\n`);
  if (failed > 0) process.exit(1);
}

// ─── 端到端：全量/保留 delta/单篇变更/删除/缩容剪枝 ───

async function testIndexE2E() {
  const CAT = '技术笔记';
  const contents = new Map<string, string>([
    ['post-a', '第一篇正文。'],
    ['post-b', headingDoc(10)], // 10 块，供缩容剪枝用
    ['post-c', '第三篇正文。'],
  ]);
  const metaOf = (): ArticleMetaLite[] => [
    art('post-a', iso(1000)),
    art('post-b', iso(1000), CAT, '缩容篇'),
    art('post-c', iso(1000)),
  ];

  const { store, deletes: r2deletes, r2 } = mockR2();
  const mock = installContentFetchMock(contents);
  const env = buildEnv(r2);

  try {
    // A 轮全量：3 篇全部索引，delta 内嵌 texts 与 chunks.json 一致
    store.set('blog-data/articles.json', JSON.stringify(metaOf()));
    const ra = await indexArticles(env, true, []);
    assert(ra.articleCount === 3 && ra.indexed === 3 && ra.skipped === 0 && ra.deleted === 0,
      `5a. 全量 3 篇全索引，实际 ${JSON.stringify(ra)}`);
    const deltaA = readDelta(store)!;
    assert(deltaA.upserts.length === 3 && deltaA.deletes.length === 0,
      `5b. delta upserts=3/deletes=0，实测 ${JSON.stringify({ u: deltaA.upserts.length, d: deltaA.deletes.length })}`);
    const upB = deltaA.upserts.find(u => u.slug === 'post-b')!;
    const chunksB = JSON.parse(store.get(chunksKeyOf(CAT, 'post-b'))!) as { chunks: Array<{ idx: number; text: string; heading: string }> };
    assert(upB.texts.length === chunksB.chunks.length && chunksB.chunks.length === 10,
      `5c. post-b 10 块（10 个标题节），实测 ${chunksB.chunks.length}`);
    assert(upB.texts.every((t, i) => t === chunksB.chunks[i].text) && upB.chunkCount === 10,
      '5d. delta 内嵌 texts 与 chunks.json 逐字一致且 chunkCount 相等');
    assert(deltaA.upserts.every(u => u.texts.length > 0 && u.texts.every(t => t.startsWith('「'))),
      '5e. texts 非空且带标题链前缀（chunkMarkdown 契约）');
    const stateA = readState(store)!;
    assert(stateA.articles['post-b']?.chunkCount === 10 && Object.keys(stateA.articles).length === 3,
      `5f. state 记录 3 条且 chunkCount 正确，实测 ${JSON.stringify(stateA.articles)}`);
    assert(stateA.articles['post-b']?.updatedAt === iso(1000), '5g. state 高水位=本轮 updatedAt');

    // B 轮无变更：全 skip，delta 未消费则保留（逐字节不变）
    const rawDeltaB = store.get('blog-data/article-vector-delta.json');
    const rb = await indexArticles(env, false, []);
    assert(rb.indexed === 0 && rb.skipped === 3, `5h. 二轮全 skip，实际 ${JSON.stringify(rb)}`);
    assert(store.get('blog-data/article-vector-delta.json') === rawDeltaB, '5i. 无变更轮保留未消费 delta');

    // C 轮：改一篇（内容 + updatedAt 推进）→ 仅该篇重拉，delta 覆盖为仅该篇
    contents.set('post-a', '第一篇正文（已更新）。');
    store.set('blog-data/articles.json', JSON.stringify([
      art('post-a', iso(2000)), art('post-b', iso(1000), CAT, '缩容篇'), art('post-c', iso(1000)),
    ]));
    const rc = await indexArticles(env, false, []);
    assert(rc.indexed === 1 && rc.skipped === 2, `5j. 仅变更篇重拉，实际 ${JSON.stringify(rc)}`);
    const deltaC = readDelta(store)!;
    assert(deltaC.upserts.length === 1 && deltaC.upserts[0].slug === 'post-a' && deltaC.upserts[0].chunkCount === 1,
      `5k. delta 覆盖为仅变更篇，实测 ${JSON.stringify(deltaC.upserts.map(u => u.slug))}`);
    assert(readState(store)!.articles['post-a']?.updatedAt === iso(2000), '5l. 该篇高水位推进');

    // D 轮：post-c 从 articles.json 消失 → 删 R2 目录 + deletes 记 state 旧块数 + state 移除
    store.set('blog-data/articles.json', JSON.stringify([
      art('post-a', iso(2000)), art('post-b', iso(1000), CAT, '缩容篇'),
    ]));
    const rd = await indexArticles(env, false, []);
    assert(rd.deleted === 1 && rd.indexed === 0, `5m. 删 1 篇，实际 ${JSON.stringify(rd)}`);
    assert(!store.has(chunksKeyOf(CAT, 'post-c')), '5n. 被删文章 chunks.json 已清理');
    assert(r2deletes.some(k => k.startsWith(`blog-data/articles/${CAT}/post-c/`)), '5o. 删除的是 post-c 目录前缀');
    const deltaD = readDelta(store)!;
    assert(deltaD.deletes.length === 1 && deltaD.deletes[0].slug === 'post-c' && deltaD.deletes[0].chunkCount === 1,
      `5p. deletes 带 state 旧块数 1，实测 ${JSON.stringify(deltaD.deletes)}`);
    assert(!readState(store)!.articles['post-c'], '5q. state 已移除被删文章');
    assert(deltaD.upserts.length === 0, '5r. 本轮无重拉，upserts 为空');

    // E 轮：post-b 缩容（10 块 → 3 块）→ upserts chunkCount=3，deletes 剪枝记旧块数 10
    contents.set('post-b', headingDoc(3));
    store.set('blog-data/articles.json', JSON.stringify([
      art('post-a', iso(2000)), art('post-b', iso(3000), CAT, '缩容篇'),
    ]));
    const re = await indexArticles(env, false, []);
    assert(re.indexed === 1, `5s. 缩容篇重拉，实际 ${JSON.stringify(re)}`);
    const deltaE = readDelta(store)!;
    assert(deltaE.upserts.length === 1 && deltaE.upserts[0].slug === 'post-b' && deltaE.upserts[0].chunkCount === 3,
      `5t. 缩容后 upserts chunkCount=3，实测 ${JSON.stringify(deltaE.upserts.map(u => [u.slug, u.chunkCount]))}`);
    const prune = deltaE.deletes.find(x => x.slug === 'post-b')!;
    assert(!!prune && prune.chunkCount === 10,
      `5u. 缩容剪枝：deletes 含 {post-b, chunkCount:10}（旧块数），实测 ${JSON.stringify(deltaE.deletes)}`);
    assert(readState(store)!.articles['post-b']?.chunkCount === 3, '5v. state 块数更新为新值 3');

    // F 轮：模拟 worker 消费（删 delta 文件）后无变更 → 不产生新 delta
    store.delete('blog-data/article-vector-delta.json');
    await indexArticles(env, false, []);
    assert(!store.has('blog-data/article-vector-delta.json'), '5w. delta 已消费且本轮无变更 → 不落 delta');
  } finally {
    mock.restore();
  }
}

// ─── 中断恢复：第 10 篇后 state put 抛错，delta 必须已在盘中 ───

/**
 * 12 篇全量（无 state）；模拟 job 超时被杀于「中途快照 delta 已落盘、state 落盘时」
 * （state 首次写入抛错退出）。断言：
 * - delta 文件已含前 10 篇 upserts（chunkCount/texts 与快照一致）
 * - state 未落盘（高水位保持旧值）→ 下轮这些文章重判变更重拉覆盖 delta，自动收敛
 *   （delta 先于 state 的顺序即恢复语义，对齐 wiki 14 系列）
 */
async function testCrashWritesMidLoopDelta() {
  const CAT = '技术笔记';
  const meta = Array.from({ length: 12 }, (_, i) => art(`post-${i}`, iso(1000 + i)));
  const contents = new Map<string, string>(meta.map(a => [a.slug, `${a.slug} 的正文。`]));

  const { store, r2 } = mockR2();
  const stateKey = 'blog-data/article-vector-state.json';
  let statePuts = 0;
  const origPut = r2.put.bind(r2);
  (r2 as any).put = async (key: string, value: any) => {
    if (key === stateKey) {
      statePuts++;
      if (statePuts === 1) throw new Error('simulated job timeout kill');
    }
    return origPut(key, value);
  };

  const mock = installContentFetchMock(contents);
  const env = buildEnv(r2);
  store.set('blog-data/articles.json', JSON.stringify(meta));

  try {
    let crashed = false;
    try {
      await indexArticles(env, true, []);
    } catch {
      crashed = true;
    }
    assert(crashed, '6a. 模拟 state 写入被杀 → indexArticles 抛错退出');

    const delta = JSON.parse(store.get('blog-data/article-vector-delta.json')!) as ArticleVectorDeltaFile;
    assert(delta.upserts.length === 10, `6b. 被杀时 delta 已含前 10 篇 upserts，实测 ${delta.upserts.length}`);
    assert(
      JSON.stringify(delta.upserts.map(u => u.slug)) === JSON.stringify(Array.from({ length: 10 }, (_, i) => `post-${i}`)),
      `6c. upserts 恰为前 10 篇，实测 ${JSON.stringify(delta.upserts.map(u => u.slug))}`,
    );
    assert(delta.upserts.every(u => u.chunkCount === 1 && u.texts.length === 1 && u.texts[0].length > 0),
      '6d. 每条 upsert 带 chunkCount 且 texts 非空');

    assert(!store.has(stateKey), '6e. state 未落盘（高水位保持旧值 → 下轮重判重拉自愈，而非永久丢向量更新）');

    const chunks0 = JSON.parse(store.get(chunksKeyOf(CAT, 'post-0'))!) as { chunks: Array<{ text: string }> };
    assert(
      chunks0.chunks.length === delta.upserts[0].chunkCount && chunks0.chunks[0].text === delta.upserts[0].texts[0],
      `6f. delta 与磁盘 chunks.json 一致，实测 chunks=${chunks0.chunks.length}`,
    );
    assert(statePuts === 1, `6g. 快照顺序为 delta 先、state 后（state 首写即被杀），实测 statePuts=${statePuts}`);
  } finally {
    mock.restore();
  }
}

// ─── 拉取失败自愈 ───

/** content.md 最终失败 → 该篇不入 delta/state；修复后下轮无 state 自动重拉 */
async function testFetchFailureSelfHeal() {
  const CAT = '学习心得';
  const contents = new Map<string, string>([
    ['post-good', '正常正文。'],
    ['post-bad', '暂时拉不到。'],
  ]);
  const realFetch = globalThis.fetch;

  const { store, r2 } = mockR2();
  const env = buildEnv(r2);
  store.set('blog-data/articles.json', JSON.stringify([
    art('post-good', iso(1000), CAT), art('post-bad', iso(1000), CAT),
  ]));

  // 第一轮：post-bad 恒 404
  globalThis.fetch = (async (input: any) => {
    const url = typeof input === 'string' ? input : input.url;
    if (new RegExp(`/articles/[^/?#]+/post-bad/content\\.md`).test(url)) return new Response('not found', { status: 404 });
    for (const [slug, content] of contents) {
      if (new RegExp(`/articles/[^/?#]+/${slug}/content\\.md`).test(url)) return new Response(content, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as any;

  try {
    const r1 = await indexArticles(env, true, []);
    assert(r1.indexed === 1 && r1.failed === 1, `7a. 失败篇不计入索引，实际 ${JSON.stringify(r1)}`);
    const delta1 = readDelta(store)!;
    assert(delta1.upserts.length === 1 && delta1.upserts[0].slug === 'post-good',
      `7b. 失败篇不入 delta，实测 ${JSON.stringify(delta1.upserts.map(u => u.slug))}`);
    assert(!readState(store)!.articles['post-bad'], '7c. 失败篇不入 state（高水位不推进）');
  } finally {
    globalThis.fetch = realFetch;
  }

  // 第二轮（修复 fetch）：post-bad 无 state → 重新判为需同步 → 自愈
  const mock = installContentFetchMock(contents);
  try {
    const r2res = await indexArticles(env, false, []);
    assert(r2res.indexed === 1 && readState(store)!.articles['post-bad']?.chunkCount === 1,
      `7d. 修复后下轮自愈，实际 ${JSON.stringify(r2res)}`);
  } finally {
    mock.restore();
  }
}

// ─── 空/脏 articles.json 与 state 容错 ───

async function testDirtyTolerance() {
  const CAT = '生活随想';

  // 8a. articles.json 脏数据（解析失败不重试）→ 空语料 → 断路器拦截批量删除。
  //     防御行为固化为预期：无 deletes、无 R2 目录删除、state 存量原样保留、流程不抛错
  {
    const { store, deletes: r2deletes, r2 } = mockR2();
    const mock = installContentFetchMock(new Map());
    const env = buildEnv(r2);
    store.set('blog-data/articles.json', 'not-json{{');
    store.set('blog-data/article-vector-state.json', JSON.stringify({
      updatedAt: '',
      articles: { stale: entry(CAT, iso(1000), 2) },
    }));
    try {
      const r = await indexArticles(env, false, []);
      assert(r.articleCount === 0 && r.indexed === 0 && r.deleted === 0,
        `8a-1. 脏 articles.json 按空语料且删除被拦截，实际 ${JSON.stringify(r)}`);
      assert(!store.has('blog-data/article-vector-delta.json'), '8a-2. deletes 置空且无 upserts → 不落 delta');
      assert(r2deletes.length === 0, '8a-3. 无任何 R2 目录删除（content.md 本体不受牵连）');
      assert(readState(store)!.articles['stale']?.chunkCount === 2, '8a-4. state 存量原样保留（下轮语料恢复后重判）');
    } finally { mock.restore(); }
  }

  // 8a-2. R2 读取异常（transient）：3 次重试退避后仍失败 → 空语料 → 断路器同样拦截
  {
    const { store, deletes: r2deletes, r2 } = mockR2();
    let getCalls = 0;
    const origGet = r2.get.bind(r2);
    (r2 as any).get = async (key: string) => {
      if (key === 'blog-data/articles.json') { getCalls++; throw new Error('simulated r2 5xx'); }
      return origGet(key);
    };
    const mock = installContentFetchMock(new Map());
    const env = buildEnv(r2);
    store.set('blog-data/article-vector-state.json', JSON.stringify({
      updatedAt: '',
      articles: { stale: entry(CAT, iso(1000), 2) },
    }));
    try {
      const r = await indexArticles(env, false, []);
      assert(getCalls === 3, `8a-5. articles.json 读取异常重试 3 次，实测 ${getCalls}`);
      assert(r.articleCount === 0 && r.deleted === 0 && r2deletes.length === 0
        && !store.has('blog-data/article-vector-delta.json'),
        `8a-6. 重试耗尽后断路器拦截删除，实际 ${JSON.stringify(r)}`);
    } finally { mock.restore(); }
  }

  // 8b. articles.json 结构异常（非数组）→ 同空语料
  {
    const { store, r2 } = mockR2();
    const mock = installContentFetchMock(new Map());
    const env = buildEnv(r2);
    store.set('blog-data/articles.json', JSON.stringify({ oops: true }));
    try {
      const r = await indexArticles(env, false, []);
      assert(r.articleCount === 0, `8b. 非数组按空语料，实际 ${JSON.stringify(r)}`);
    } finally { mock.restore(); }
  }

  // 8c. state 非法 JSON / 结构异常 → 空 state：全量视为新增（方向安全，不误删向量）
  {
    const contents = new Map<string, string>([['fresh', '全新正文。']]);
    const { store, r2 } = mockR2();
    const mock = installContentFetchMock(contents);
    const env = buildEnv(r2);
    store.set('blog-data/articles.json', JSON.stringify([art('fresh', iso(1000))]));
    store.set('blog-data/article-vector-state.json', 'not-json{{');
    try {
      const r = await indexArticles(env, false, []);
      assert(r.indexed === 1 && readState(store)!.articles['fresh']?.chunkCount === 1,
        `8c. 脏 state 按空 state 全量重建，实际 ${JSON.stringify(r)}`);
      assert(readDelta(store)!.deletes.length === 0, '8c-2. 空 state 不产生删除');
    } finally { mock.restore(); }
  }

  // 8d. 语料与 state 双空 → 无变更：不落 delta 也不落 state
  {
    const { store, r2 } = mockR2();
    const mock = installContentFetchMock(new Map());
    const env = buildEnv(r2);
    store.set('blog-data/articles.json', JSON.stringify([]));
    try {
      const r = await indexArticles(env, false, []);
      assert(r.articleCount === 0 && r.indexed === 0 && r.deleted === 0, `8d-1. 双空零动作，实际 ${JSON.stringify(r)}`);
      assert(!store.has('blog-data/article-vector-delta.json') && !store.has('blog-data/article-vector-state.json'),
        '8d-2. 无变更不落盘');
    } finally { mock.restore(); }
  }
}

// ─── 删除断路器：增量轮 deletes 占存量 >50% 拦截，forceSync 豁免 ───

/**
 * state 10 条、语料只剩 3 条（且 updatedAt 推进）→ 3 upserts + 7 deletes（7 > 10×50%）：
 * deletes 被拦截（delta.deletes 置空、无 R2 目录删除、state 消失篇不摘除）、upserts 正常
 * 执行、告警日志出现；同场景 forceSync=true 豁免断路器，7 篇目录正常删除收敛
 */
async function testDeleteCircuitBreaker() {
  const CAT = '技术笔记';
  const allSlugs = Array.from({ length: 10 }, (_, i) => `post-${i}`);
  const kept = ['post-0', 'post-1', 'post-2'];
  const contents = new Map<string, string>(kept.map(s => [s, `${s} 的正文。`]));
  const state10 = () => JSON.stringify({
    updatedAt: '',
    articles: Object.fromEntries(allSlugs.map(s => [s, entry(CAT, iso(1000), 1)])),
  });
  const meta3 = () => JSON.stringify(kept.map(s => art(s, iso(2000))));

  const { store, deletes: r2deletes, r2 } = mockR2();
  const mock = installContentFetchMock(contents);
  const env = buildEnv(r2);
  store.set('blog-data/article-vector-state.json', state10());
  store.set('blog-data/articles.json', meta3());

  // 侦听 console.error 断言 fail-loudly 告警
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: any[]) => { errors.push(args.map(String).join(' ')); };

  try {
    const r = await indexArticles(env, false, []);
    assert(r.indexed === 3 && r.deleted === 0, `9a. upserts 正常执行且删除被拦截，实际 ${JSON.stringify(r)}`);
    const delta = readDelta(store)!;
    assert(delta.upserts.length === 3 && delta.upserts.every(u => u.texts.length > 0),
      `9b. delta.upserts=3 带 texts，实测 ${JSON.stringify(delta.upserts.map(u => u.slug))}`);
    assert(delta.deletes.length === 0, `9c. delta.deletes 被置空，实测 ${JSON.stringify(delta.deletes)}`);
    assert(r2deletes.length === 0, '9d. 无任何 R2 目录删除');
    const state = readState(store)!;
    assert(Object.keys(state.articles).length === 10, `9e. state 10 条全保留（消失篇不摘除），实测 ${Object.keys(state.articles).length}`);
    assert(state.articles['post-0']?.updatedAt === iso(2000) && state.articles['post-9']?.updatedAt === iso(1000),
      '9f. 在库 3 篇高水位推进，消失 7 篇原样保留');
    assert(errors.some(m => m.includes('删除异常占比 7/10') && m.includes('本轮跳过删除')),
      `9g. fail-loudly 告警出现，实测 ${JSON.stringify(errors.filter(m => m.includes('删除异常')))}`);

    // forceSync 豁免：同场景人工全量重建 → 7 篇目录删除，state 收敛到语料 3 条
    const { store: store2, r2: r2b } = mockR2();
    const env2 = buildEnv(r2b);
    store2.set('blog-data/article-vector-state.json', state10());
    store2.set('blog-data/articles.json', meta3());
    const rf = await indexArticles(env2, true, []);
    assert(rf.deleted === 7 && rf.indexed === 3, `9h. force 豁免断路器（删 7/索引 3），实际 ${JSON.stringify(rf)}`);
    const state2 = readState(store2)!;
    assert(Object.keys(state2.articles).length === 3 && state2.articles['post-9'] === undefined,
      `9i. force 后 state 收敛到语料 3 条，实测 ${Object.keys(state2.articles).length}`);
  } finally {
    console.error = origError;
    mock.restore();
  }
}

main();
