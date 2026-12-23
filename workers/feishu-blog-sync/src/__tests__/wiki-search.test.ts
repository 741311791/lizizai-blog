/**
 * wiki-search.ts（统一语义搜索，R4）单元测试
 *
 * 覆盖：url 按 type 分流、type:slug 去重（撞名隔离）、混排单一列表 score 降序、
 * category 透传（仅 article）、article snippet 路径含 category 段 + chunkIdx 从向量 id
 * 兜底解析、低分过滤、topK=20、metadata 缺失 wiki.json 兜底重建、CORS/短查询回归。
 *
 * 运行: npx tsx src/__tests__/wiki-search.test.ts
 */

import {
  chunkIdxFromId,
  handleWikiSearch,
  mergeDedupeHits,
  resultUrl,
  type ResolvedHit,
  type WikiSearchEnv,
} from '../wiki-search';

let passed = 0;
let failed = 0;

function assert(condition: boolean, msg: string) {
  if (condition) { passed++; }
  else { console.error(`  FAIL: ${msg}`); failed++; }
}

// ─── mocks ───

/** 内存 R2：记录 get 读过的 key（snippet 路径断言用） */
function mockR2(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const readKeys: string[] = [];
  return {
    store,
    readKeys,
    r2: {
      get: async (key: string) => {
        readKeys.push(key);
        if (!store.has(key)) return null;
        const buf = new TextEncoder().encode(store.get(key)!).buffer as ArrayBuffer;
        return { arrayBuffer: async () => buf };
      },
    } as any,
  };
}

/** Workers AI mock：embedQuery 只取 data[0]，返回固定非空向量 */
function mockAI() {
  return {
    run: async (_model: string, input: { text: string[] }) => ({
      data: input.text.map(() => [0.1, 0.2, 0.3]),
    }),
  } as any;
}

/** Vectorize query mock：返回预置 matches，记录 topK 传参 */
function mockVectorizeQuery(matches: Array<Record<string, unknown>>) {
  let capturedTopK: number | undefined;
  return {
    getTopK: () => capturedTopK,
    binding: {
      query: async (_vector: number[], options: { topK?: number }) => {
        capturedTopK = options?.topK;
        return { matches };
      },
    } as any,
  };
}

function makeEnv(r2: any, ai: any, vectorize: any): WikiSearchEnv {
  return { R2: r2, AI: ai, VECTORIZE: vectorize, R2_BASE_PATH: 'blog-data' };
}

// 每个请求唯一 IP：模块级令牌桶是共享状态，避免测试间互相限流
let ipSeq = 0;

function searchReq(opts: { q?: string; lang?: string; origin?: string | null; method?: string } = {}) {
  const url = new URL('http://localhost:3000/wiki/search');
  url.searchParams.set('q', opts.q ?? '测试关键词');
  if (opts.lang) url.searchParams.set('lang', opts.lang);
  const headers: Record<string, string> = { 'CF-Connecting-IP': `10.0.0.${++ipSeq}` };
  if (opts.origin !== undefined) headers['Origin'] = opts.origin;
  return new Request(url.toString(), { method: opts.method ?? 'GET', headers });
}

async function searchJson(env: WikiSearchEnv, opts: Parameters<typeof searchReq>[0] = {}) {
  const res = await handleWikiSearch(searchReq(opts), env);
  return { status: res.status, headers: res.headers, body: (await res.json()) as any };
}

/** wiki 向量命中（metadata 全量契约） */
const wikiMatch = (slug: string, score: number, chunkIdx = 0): Record<string, unknown> => ({
  id: `tok-${slug}#${chunkIdx}`,
  score,
  metadata: { slug, title: `Wiki-${slug}`, path: '指南 › 基础', nodeToken: `tok-${slug}`, chunkIdx },
});

/** article 向量命中（12-22 metadata 契约：type/slug/title/category，无 chunkIdx/path） */
const articleMatch = (slug: string, category: string, score: number, chunkIdx = 0): Record<string, unknown> => ({
  id: `article:${slug}#${chunkIdx}`,
  score,
  metadata: { type: 'article', slug, title: `文章-${slug}`, category },
});

async function main() {
  console.log('\n── 测试: 纯函数（resultUrl / chunkIdxFromId / mergeDedupeHits） ──\n');

  {
    assert(resultUrl('zh', 'article', 'post-a') === '/zh/article/post-a', `1a. article url，实际 ${resultUrl('zh', 'article', 'post-a')}`);
    assert(resultUrl('en', 'wiki', 'doc-w') === '/en/wiki/doc-w', `1b. wiki url + en，实际 ${resultUrl('en', 'wiki', 'doc-w')}`);
    assert(chunkIdxFromId('article:post-a#12') === 12, `1c. article id 尾段解析，实际 ${chunkIdxFromId('article:post-a#12')}`);
    assert(chunkIdxFromId('tok#0') === 0, '1d. wiki id 尾段解析');
    assert(chunkIdxFromId('noidx') === -1 && chunkIdxFromId('') === -1 && chunkIdxFromId('#5') === -1, '1e. 无 # / 空 id / 裸 # → -1');
  }

  {
    const hits: ResolvedHit[] = [
      { slug: 'same', title: 'w', path: '', nodeToken: 't', chunkIdx: 0, score: 0.6, type: 'wiki' },
      { slug: 'same', title: 'a', path: '', nodeToken: '', chunkIdx: 0, score: 0.7, type: 'article', category: 'c1' },
      { slug: 'dup-w', title: 'w2', path: '', nodeToken: 't2', chunkIdx: 0, score: 0.65, type: 'wiki' },
      { slug: 'dup-w', title: 'w2b', path: '', nodeToken: 't2', chunkIdx: 1, score: 0.55, type: 'wiki' },
      { slug: 'low', title: 'w3', path: '', nodeToken: 't3', chunkIdx: 0, score: 0.9, type: 'wiki' },
    ];
    const merged = mergeDedupeHits(hits);
    assert(merged.length === 4, `2a. 跨 type 撞名不合并（same 两条保留）、同 type 去重（dup-w 并 1），实际 ${merged.length}`);
    assert(JSON.stringify(merged.map(h => `${h.type}:${h.slug}`)) === JSON.stringify(['wiki:low', 'article:same', 'wiki:dup-w', 'wiki:same']), `2b. 单一列表 score 降序，实际 ${JSON.stringify(merged.map(h => `${h.type}:${h.slug}@${h.score}`))}`);
    assert(merged[2].score === 0.65, '2c. 同 type 同 slug 保留最高分');
    assert(merged[1].category === 'c1', '2d. article 命中保留 category');
  }

  console.log('\n── 测试: handleWikiSearch 混排（排序 / type / url / category / snippet / topK） ──\n');

  // 3. article 高分排前，wiki 混排不丢；snippet 各自路径；category 仅 article
  {
    const { store, readKeys, r2 } = mockR2({
      'blog-data/articles/ai-daily/post-a/chunks.json': JSON.stringify({
        chunks: [
          { idx: 0, text: 'A0-首块内容', heading: '' },
          { idx: 1, text: 'A1-命中分块内容——这是文章的最高分块', heading: '标题' },
        ],
      }),
      'blog-data/articles/notes/post-b/chunks.json': JSON.stringify({
        chunks: [{ idx: 0, text: 'B0-另一篇文章内容', heading: '' }],
      }),
      'blog-data/wiki/doc-w/chunks.json': JSON.stringify({
        chunks: [{ idx: 0, text: 'W0-wiki 文档首块内容', heading: '文档' }],
      }),
    });
    const mV = mockVectorizeQuery([
      wikiMatch('doc-w', 0.8),
      articleMatch('post-a', 'ai-daily', 0.91234, 1),
      articleMatch('post-b', 'notes', 0.5),
    ]);
    const { status, body } = await searchJson(makeEnv(r2, mockAI(), mV.binding));

    assert(status === 200, `3a. 200，实际 ${status}`);
    assert(mV.getTopK() === 20, `3b. topK=20（混合语料候选池），实际 ${mV.getTopK()}`);
    assert(body.total === 3 && body.results.length === 3, `3c. total=3，实际 ${body.total}`);
    assert(body.results[0].type === 'article' && body.results[0].slug === 'post-a', `3d. article 高分排最前，实际 ${JSON.stringify(body.results[0])}`);
    assert(body.results[1].type === 'wiki' && body.results[1].slug === 'doc-w', '3e. wiki 混排第二');
    assert(body.results[2].type === 'article' && body.results[2].slug === 'post-b', '3f. 低分 article 第三');
    assert(body.results[0].url === '/zh/article/post-a' && body.results[1].url === '/zh/wiki/doc-w' && body.results[2].url === '/zh/article/post-b', `3g. url 按 type 路由，实际 ${JSON.stringify(body.results.map((r: any) => r.url))}`);
    assert(body.results[0].category === 'ai-daily', `3h. article 透传 category，实际 ${body.results[0].category}`);
    assert(!('category' in body.results[1]) && body.results[2].category === 'notes', '3i. wiki 结果无 category 字段；article 照常透传');
    assert(body.results[0].score === 0.9123, `3j. score 4 位小数，实际 ${body.results[0].score}`);
    assert(body.results[0].snippet === 'A1-命中分块内容——这是文章的最高分块', `3k. article snippet 取 id 指向分块（articles/{cat}/{slug}/chunks.json），实际 ${body.results[0].snippet}`);
    assert(readKeys.includes('blog-data/articles/ai-daily/post-a/chunks.json') && readKeys.includes('blog-data/articles/notes/post-b/chunks.json') && readKeys.includes('blog-data/wiki/doc-w/chunks.json'), `3l. snippet 按 type 各自路径读取，实际 ${JSON.stringify(readKeys)}`);
    assert(body.results[1].snippet === 'W0-wiki 文档首块内容', `3m. wiki snippet 正常，实际 ${body.results[1].snippet}`);
    assert(body.results[1].path === '指南 › 基础' && body.results[0].path === '', '3n. path：wiki 契约保留，article 置空');
  }

  // 4. 跨 type 撞名去重：article:dup 与 wiki:dup 并存
  {
    const { r2 } = mockR2({
      'blog-data/wiki/dup/chunks.json': JSON.stringify({ chunks: [{ idx: 0, text: 'wiki-dup', heading: '' }] }),
      'blog-data/articles/c/dup/chunks.json': JSON.stringify({ chunks: [{ idx: 0, text: 'article-dup', heading: '' }] }),
    });
    const mV = mockVectorizeQuery([
      articleMatch('dup', 'c', 0.7),
      wikiMatch('dup', 0.6),
    ]);
    const { body } = await searchJson(makeEnv(r2, mockAI(), mV.binding));
    assert(body.results.length === 2 && body.total === 2, `4a. type:slug 去重不误伤撞名，实际 ${body.total}`);
    assert(body.results[0].type === 'article' && body.results[1].type === 'wiki', '4b. 两条同名结果类型正确');
  }

  console.log('\n── 测试: 低分过滤 / 空命中 / metadata 缺失兜底 / snippet 容错 ──\n');

  // 5. score < 0.2 全被滤 → 200 空数组（不为凑数放宽）
  {
    const { r2 } = mockR2();
    const mV = mockVectorizeQuery([wikiMatch('low-doc', 0.1)]);
    const { status, body } = await searchJson(makeEnv(r2, mockAI(), mV.binding));
    assert(status === 200 && body.total === 0 && body.results.length === 0, `5a. 低分全滤返回空，实际 ${JSON.stringify(body)}`);
  }

  // 6. 空命中 → 200 空数组
  {
    const { r2 } = mockR2();
    const mV = mockVectorizeQuery([]);
    const { status, body } = await searchJson(makeEnv(r2, mockAI(), mV.binding));
    assert(status === 200 && body.total === 0, `6a. 空命中返回空，实际 ${body.total}`);
  }

  // 7. metadata 缺失：id 解析 + wiki.json 重建（wiki 命名空间）；article 缺 metadata → 丢弃
  {
    const { r2 } = mockR2({
      'blog-data/wiki.json': JSON.stringify({
        nodes: [{ nodeToken: 'tok-legacy', slug: 'legacy-doc', title: '旧文档', path: ['指南'] }],
      }),
    });
    const mV = mockVectorizeQuery([
      { id: 'tok-legacy#2', score: 0.7 },                       // 无 metadata → wiki.json 兜底
      { id: 'article:ghost#0', score: 0.9 },                    // article 缺 metadata → 无法路由，丢弃
    ]);
    const { body } = await searchJson(makeEnv(r2, mockAI(), mV.binding));
    assert(body.results.length === 1, `7a. 仅 wiki 兜底命中存活，实际 ${body.results.length}`);
    assert(body.results[0].slug === 'legacy-doc' && body.results[0].type === 'wiki' && body.results[0].path === '指南', `7b. 兜底重建 title/path，实际 ${JSON.stringify(body.results[0])}`);
  }

  // 8. article snippet：chunks.json 读取失败置空不阻塞；category 缺失时无法定位路径
  {
    const { readKeys, r2 } = mockR2(); // 无任何 chunks.json
    const mV = mockVectorizeQuery([
      articleMatch('missing-cat', '', 0.9),   // category 空 → 路径无法拼出
      articleMatch('no-chunks', 'notes', 0.8), // chunks.json 不存在
    ]);
    const { body } = await searchJson(makeEnv(r2, mockAI(), mV.binding));
    assert(body.results.length === 2, `8a. 两条 article 均保留（snippet 失败不阻塞），实际 ${body.results.length}`);
    assert(body.results[0].snippet === '' && body.results[1].snippet === '', `8b. snippet 置空，实际 ${JSON.stringify([body.results[0].snippet, body.results[1].snippet])}`);
    assert(!readKeys.some(k => k.includes('articles//missing-cat')), `8c. category 缺失时不产生畸形路径读取，实际 ${JSON.stringify(readKeys)}`);
  }

  console.log('\n── 测试: 回归（校验 / CORS / lang） ──\n');

  // 9. q trim <2 字符 → 400
  {
    const { r2 } = mockR2();
    const { status } = await searchJson(makeEnv(r2, mockAI(), mockVectorizeQuery([]).binding), { q: ' a ' });
    assert(status === 400, `9a. 短查询 400，实际 ${status}`);
  }

  // 10. CORS：白名单 Origin 回显 ACAO；非白名单不下发
  {
    const { r2 } = mockR2();
    const env = makeEnv(r2, mockAI(), mockVectorizeQuery([]).binding);
    const preflight = await handleWikiSearch(searchReq({ method: 'OPTIONS', origin: 'https://lizizai.xyz' }), env);
    assert(preflight.status === 204 && preflight.headers.get('Access-Control-Allow-Origin') === 'https://lizizai.xyz', `10a. 预检 204 + ACAO 回显，实际 ${preflight.status}/${preflight.headers.get('Access-Control-Allow-Origin')}`);
    const evil = await handleWikiSearch(searchReq({ origin: 'https://evil.example' }), env);
    assert(evil.headers.get('Access-Control-Allow-Origin') === null, '10b. 非白名单 Origin 不回 ACAO');
    const noOrigin = await handleWikiSearch(searchReq({ origin: null }), env);
    assert(noOrigin.headers.get('Access-Control-Allow-Origin') === null, '10c. 无 Origin（curl/SSR）不回 ACAO');
  }

  // 11. lang=en → url 语言段跟随
  {
    const { r2 } = mockR2();
    const mV = mockVectorizeQuery([wikiMatch('doc-w', 0.8), articleMatch('post-a', 'ai-daily', 0.9)]);
    const { body } = await searchJson(makeEnv(r2, mockAI(), mV.binding), { lang: 'en' });
    assert(body.results[0].url === '/en/article/post-a' && body.results[1].url === '/en/wiki/doc-w', `11a. en url 按 type 路由，实际 ${JSON.stringify(body.results.map((r: any) => r.url))}`);
  }

  console.log(`\n═══════════════════════════════`);
  console.log(`  通过: ${passed}  失败: ${failed}`);
  console.log(`═══════════════════════════════\n`);
  if (failed > 0) process.exit(1);
}

main();
