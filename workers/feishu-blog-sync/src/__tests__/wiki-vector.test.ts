/**
 * wiki-vector.ts（worker 侧 reindex）单元测试
 *
 * wiki 线（1–10）：chunkIds 生成、先删后插顺序契约（缩容剪枝安全）、embed/upsert 分批、
 * embed 失败重试 1 次、部分失败保留 delta（幂等重跑前提）、delta 缺失/空/脏文件
 * 分支、向量 metadata 契约（slug/title/path/nodeToken/chunkIdx）。
 *
 * article 线（11–23，12-22 Phase 2）：texts 内嵌消费（跨篇聚合 + 全局分批 ≤64 + 并发 3
 * worker 池——embed 调用次数 == ceil(总块数/64) 而非篇数，259 篇逐篇 embed 的线上翻车
 * 回归锚）、全局序号→批次/批内映射对位（不串位）、article: id（篇内序号与 delete 段
 * 对齐）、type metadata、先删后插、删除尖峰保险丝（>300 拒绝 / 300 放行）、embed 阶段
 * 失败 0 向量入库 / upsert 阶段部分失败进度上报、双 delta 线互不干扰；
 * 分片消费协议（二轮线上实测教训：3100+ 块语料聚合修复后仍 Too many subrequests——
 * SLICE_CHUNK_BUDGET 切片 + 游标续传）：259 篇实测规模多片消费完、单篇超预算
 * 独占片、失败回写「本片未完成篇 + 未消费 rest」且已成功篇不重复（幂等续传）；
 * 长 slug 短哈希 id（三轮线上实测 40008：Vectorize id 上限 64 字节，中文 slug UTF-8
 * 膨胀）——articleVectorPrefix 字节预算分流（≤40 字节保留原 slug = 存量零迁移；超限
 * 13 位 FNV-1a×2 确定性 hash）、同 slug 恒同 id、删除段与 upsert 段精确对齐。
 *
 * 运行: npx tsx src/__tests__/wiki-vector.test.ts
 */

import {
  chunkIds,
  reindexArticleVectors,
  reindexWikiVectors,
  articleIdHash,
  articleVectorPrefix,
  type ArticleReindexResult,
  type ReindexEnv,
  type WikiChunk,
  type WikiVectorDelta,
} from '../wiki-vector';

let passed = 0;
let failed = 0;

function assert(condition: boolean, msg: string) {
  if (condition) { passed++; }
  else { console.error(`  FAIL: ${msg}`); failed++; }
}

// ─── mocks ───

/** 内存 R2（get/put/delete，与 R2Bucket 最小面一致） */
function mockR2(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    store,
    r2: {
      get: async (key: string) => {
        if (!store.has(key)) return null;
        const buf = new TextEncoder().encode(store.get(key)!).buffer as ArrayBuffer;
        return { arrayBuffer: async () => buf };
      },
      put: async (key: string, value: ArrayBuffer | string) => {
        store.set(key, typeof value === 'string' ? value : new TextDecoder().decode(value));
      },
      delete: async (key: string) => { store.delete(key); },
    } as any,
  };
}

/** Workers AI mock：记录每批条数与并发峰值；embed 值用 [文本长度, 批内序号] 便于断言对位 */
function mockAI(opts: { failFirstN?: number; failAfter?: number } = {}) {
  const embedCalls: number[] = [];
  let failuresLeft = opts.failFirstN ?? 0; // 前 N 次调用失败（重试场景）
  let callCount = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  return {
    embedCalls,
    maxInFlight: () => maxInFlight,
    ai: {
      run: async (_model: string, input: { text: string[] }) => {
        callCount++;
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        // 让出执行：并发池的可观察性前提（run 全同步则峰值恒为 1）
        await Promise.resolve();
        inFlight--;
        if (failuresLeft > 0) {
          failuresLeft--;
          throw new Error('transient embed failure');
        }
        if (opts.failAfter !== undefined && callCount > opts.failAfter) {
          throw new Error('persistent embed failure'); // 前 N 次成功后持续失败（部分失败场景）
        }
        embedCalls.push(input.text.length);
        return { data: input.text.map((t, k) => [t.length, k]) };
      },
    } as any,
  };
}

/** Vectorize mock：记录操作顺序（先删后插断言用），维护内存向量表供 describe 计数；可注入 upsert 失败 */
function mockVectorize(opts: { failUpsertAfterN?: number } = {}) {
  const ops: Array<{ op: 'upsert' | 'delete'; ids: string[] }> = [];
  const vectors = new Map<string, any>();
  let upsertCalls = 0;
  return {
    ops,
    vectors,
    binding: {
      upsert: async (vs: any[]) => {
        upsertCalls++;
        if (opts.failUpsertAfterN !== undefined && upsertCalls > opts.failUpsertAfterN) {
          throw new Error('persistent upsert failure'); // 前 N 批成功后持续失败（部分失败场景）
        }
        ops.push({ op: 'upsert', ids: vs.map(v => v.id) });
        for (const v of vs) vectors.set(v.id, v);
        return {};
      },
      deleteByIds: async (ids: string[]) => {
        ops.push({ op: 'delete', ids });
        for (const id of ids) vectors.delete(id);
        return {};
      },
      describe: async () => ({ dimensions: 1024, vectorType: 'cosine', vectorsCount: vectors.size }),
    } as any,
  };
}

function makeEnv(r2: any, ai: any, vectorize: any): ReindexEnv {
  return { R2: r2, AI: ai, VECTORIZE: vectorize, R2_BASE_PATH: 'blog-data' };
}

const DELTA_KEY = 'blog-data/wiki-vector-delta.json';

function putDelta(store: Map<string, string>, delta: Partial<WikiVectorDelta>) {
  store.set(DELTA_KEY, JSON.stringify({ generatedAt: '2026-12-20T00:00:00.000Z', upserts: [], deletes: [], ...delta }));
}

function putChunks(store: Map<string, string>, slug: string, chunks: WikiChunk[]) {
  store.set(`blog-data/wiki/${slug}/chunks.json`, JSON.stringify({ chunks }));
}

const chunk = (idx: number, body: string): WikiChunk => ({ idx, text: `「文档」\n${body}`, heading: '文档' });

async function main() {
  console.log('\n── 测试: chunkIds() 向量 id 生成 ──\n');

  {
    assert(JSON.stringify(chunkIds('t', 3)) === JSON.stringify(['t#0', 't#1', 't#2']), `1a. n=3 → t#0..t#2，实测 ${JSON.stringify(chunkIds('t', 3))}`);
    assert(chunkIds('t', 0).length === 0, '1b. n=0 → 空');
    assert(chunkIds('t', -2).length === 0, '1c. 负数 → 空');
    assert(chunkIds('t', NaN).length === 0, '1d. NaN → 空');
    assert(chunkIds('t', 2.9).length === 2 && chunkIds('t', 2.9)[1] === 't#1', `1e. 非整数向下取整，实测 ${JSON.stringify(chunkIds('t', 2.9))}`);
  }

  console.log('\n── 测试: reindexWikiVectors() 正常路径（先删后插 + metadata 契约） ──\n');

  // 2. delete 条目先于 upsert 执行；成功后 delta 被删除；metadata 字段完整
  {
    const { store, r2 } = mockR2();
    putChunks(store, 'doc-a', [chunk(0, '甲'), chunk(1, '乙'), chunk(2, '丙')]);
    putDelta(store, {
      upserts: [{ nodeToken: 'na', slug: 'doc-a', title: '文档A', chunkCount: 3, path: ['指南', '基础'] }],
      deletes: [{ nodeToken: 'nd', slug: 'old-doc', title: '旧文档', chunkCount: 2 }],
    });
    const mAI = mockAI();
    const mV = mockVectorize();
    const res = await reindexWikiVectors(makeEnv(r2, mAI.ai, mV.binding));

    assert(res.ok === true && res.upserts === 1 && res.deletes === 1 && res.vectors === 3, `2a. 结果计数 ok/upserts=1/deletes=1/vectors=3，实际 ${JSON.stringify(res)}`);
    assert(mV.ops.length === 2 && mV.ops[0].op === 'delete' && mV.ops[1].op === 'upsert', `2b. 先删后插，实际 ${JSON.stringify(mV.ops.map(o => o.op))}`);
    assert(JSON.stringify(mV.ops[0].ids) === JSON.stringify(['nd#0', 'nd#1']), `2c. delete 按缓存块数生成 id 段，实测 ${JSON.stringify(mV.ops[0].ids)}`);
    assert(JSON.stringify(mV.ops[1].ids) === JSON.stringify(['na#0', 'na#1', 'na#2']), `2d. upsert id={nodeToken}#{idx}，实测 ${JSON.stringify(mV.ops[1].ids)}`);
    assert(!store.has(DELTA_KEY), '2e. 全部成功后 delta 文件已删除');
    const v = mV.vectors.get('na#1');
    assert(v.metadata.slug === 'doc-a' && v.metadata.title === '文档A' && v.metadata.nodeToken === 'na' && v.metadata.chunkIdx === 1, `2f. metadata 契约，实际 ${JSON.stringify(v.metadata)}`);
    assert(v.metadata.path === '指南 › 基础', `2g. path 用 " › " join 成字符串，实测 ${JSON.stringify(v.metadata.path)}`);
    assert(v.values.length === 2 && v.values[0] === '「文档」\n乙'.length, `2h. embed 值与文本一一对应，实际 ${JSON.stringify(v.values)}`);
    assert(JSON.stringify(mAI.embedCalls) === JSON.stringify([3]), `2i. 3 块单批 embed，实际 ${JSON.stringify(mAI.embedCalls)}`);
  }

  console.log('\n── 测试: 分批（embed ≤64 / upsert ≤500） ──\n');

  // 3. 130 块：embed 3 批（64/64/2）；upsert 单请求（130 ≤ 500）
  {
    const { store, r2 } = mockR2();
    const chunks = Array.from({ length: 130 }, (_, i) => chunk(i, `第${i}段`));
    putChunks(store, 'big', chunks);
    putDelta(store, { upserts: [{ nodeToken: 'nb', slug: 'big', title: '大文档', chunkCount: 130, path: [] }] });
    const mAI = mockAI();
    const mV = mockVectorize();
    const res = await reindexWikiVectors(makeEnv(r2, mAI.ai, mV.binding));

    assert(res.ok && res.vectors === 130, `3a. 130 向量全部写入，实际 ${JSON.stringify(res)}`);
    assert(JSON.stringify(mAI.embedCalls) === JSON.stringify([64, 64, 2]), `3b. embed 分批 64/64/2，实际 ${JSON.stringify(mAI.embedCalls)}`);
    assert(mV.ops.length === 1 && mV.ops[0].ids.length === 130, `3c. upsert 单请求 130 条（≤500 不再拆），实际 ${mV.ops.length} 次`);
    assert(mV.vectors.has('nb#129'), '3d. 末尾向量 id 正确');
  }

  console.log('\n── 测试: embed 失败重试 1 次 / 部分失败保留 delta ──\n');

  // 4. 首次失败重试成功
  {
    const { store, r2 } = mockR2();
    putChunks(store, 'doc', [chunk(0, '内容')]);
    putDelta(store, { upserts: [{ nodeToken: 'n1', slug: 'doc', title: '文档', chunkCount: 1, path: [] }] });
    const mAI = mockAI({ failFirstN: 1 });
    const mV = mockVectorize();
    const res = await reindexWikiVectors(makeEnv(r2, mAI.ai, mV.binding));
    assert(res.ok && res.vectors === 1, `4a. 重试后成功，实际 ${JSON.stringify(res)}`);
    assert(!store.has(DELTA_KEY), '4b. 成功后 delta 已消费');
  }

  // 5. 第二篇文档 embed 持续失败：第一篇已完成计入 processed，delta 保留，ok:false
  {
    const { store, r2 } = mockR2();
    putChunks(store, 'good', [chunk(0, '好内容'), chunk(1, '好内容2')]);
    putChunks(store, 'bad', [chunk(0, '坏内容')]);
    putDelta(store, {
      upserts: [
        { nodeToken: 'ng', slug: 'good', title: '好文档', chunkCount: 2, path: [] },
        { nodeToken: 'nk', slug: 'bad', title: '坏文档', chunkCount: 1, path: [] },
      ],
    });
    const mAI = mockAI({ failAfter: 1 }); // good 的 1 批成功，bad 的 2 次尝试全失败
    const mV = mockVectorize();
    const res = await reindexWikiVectors(makeEnv(r2, mAI.ai, mV.binding));

    assert(res.ok === false && !!res.error, `5a. 返回 ok:false + error，实际 ${JSON.stringify(res)}`);
    assert(res.processed?.upsertedDocs === 1 && res.processed?.upsertedVectors === 2, `5b. processed 记录已完成进度，实际 ${JSON.stringify(res.processed)}`);
    assert(store.has(DELTA_KEY), '5c. 部分失败保留 delta（下轮重试幂等）');
    assert(mV.vectors.size === 2, `5d. 已完成文档的向量保留在库中，实际 ${mV.vectors.size}`);
  }

  console.log('\n── 测试: delta 缺失 / 空 / 脏数据 / chunks.json 缺失 ──\n');

  // 6. delta 不存在 → 空转返回，不动 binding
  {
    const { r2 } = mockR2();
    const mAI = mockAI();
    const mV = mockVectorize();
    const res = await reindexWikiVectors(makeEnv(r2, mAI.ai, mV.binding));
    assert(res.ok && res.upserts === 0 && res.deletes === 0 && res.vectors === 0, `6a. 空 delta 返回零计数，实际 ${JSON.stringify(res)}`);
    assert(mAI.embedCalls.length === 0 && mV.ops.length === 0, '6b. 不触发 embed/upsert');
  }

  // 7. 空 delta（upserts/deletes 均空数组）→ 视为脏文件清掉
  {
    const { store, r2 } = mockR2();
    putDelta(store, {});
    const mV = mockVectorize();
    const res = await reindexWikiVectors(makeEnv(r2, mockAI().ai, mV.binding));
    assert(res.ok && res.upserts === 0, `7a. 空 delta 零计数，实际 ${JSON.stringify(res)}`);
    assert(!store.has(DELTA_KEY), '7b. 空 delta 文件被清理');
    assert(mV.ops.length === 0, '7c. 无向量操作');
  }

  // 8. delta JSON 损坏 → ok:false 且保留文件（待排查）
  {
    const { store, r2 } = mockR2({ [DELTA_KEY]: '{not-json' });
    const res = await reindexWikiVectors(makeEnv(r2, mockAI().ai, mockVectorize().binding));
    assert(res.ok === false && !!res.error, `8a. 解析失败返回 ok:false，实际 ${JSON.stringify(res)}`);
    assert(store.has(DELTA_KEY), '8b. 损坏 delta 保留不删');
  }

  // 9. upsert 文档的 chunks.json 缺失 → ok:false，delta 保留
  {
    const { store, r2 } = mockR2();
    putDelta(store, { upserts: [{ nodeToken: 'n9', slug: 'ghost', title: '幽灵文档', chunkCount: 1, path: [] }] });
    const mV = mockVectorize();
    const res = await reindexWikiVectors(makeEnv(r2, mockAI().ai, mV.binding));
    assert(res.ok === false && !!res.error?.includes('chunks.json'), `9a. chunks.json 缺失报错，实际 ${JSON.stringify(res)}`);
    assert(store.has(DELTA_KEY), '9b. delta 保留');
    assert(mV.ops.length === 0, '9c. 未产生向量操作');
  }

  // 10. 块数为 0 的文档（空正文）：计入 upsertedDocs，不产生向量
  {
    const { store, r2 } = mockR2();
    putChunks(store, 'empty', []);
    putDelta(store, { upserts: [{ nodeToken: 'n0', slug: 'empty', title: '空文档', chunkCount: 0, path: [] }] });
    const mAI = mockAI();
    const res = await reindexWikiVectors(makeEnv(r2, mAI.ai, mockVectorize().binding));
    assert(res.ok && res.upserts === 1 && res.vectors === 0, `10a. 空文档计入 docs 不产生向量，实际 ${JSON.stringify(res)}`);
    assert(mAI.embedCalls.length === 0, '10b. 不触发 embed');
    assert(!store.has(DELTA_KEY), '10c. delta 已消费');
  }

  console.log(`\n═══════════════════════════════`);
  console.log(`  通过: ${passed}  失败: ${failed}`);
  console.log(`═══════════════════════════════\n`);
  if (failed > 0) process.exit(1);
}

// ─── article reindex（12-22 Phase 2：texts 内嵌消费 + article: id + type metadata） ───

const ARTICLE_DELTA_KEY = 'blog-data/article-vector-delta.json';

function putArticleDelta(
  store: Map<string, string>,
  delta: { generatedAt?: string; upserts?: Array<{ slug: string; title: string; category: string; chunkCount: number; texts: string[] }>; deletes?: Array<{ slug: string; chunkCount: number }> },
) {
  store.set(ARTICLE_DELTA_KEY, JSON.stringify({
    generatedAt: '2026-12-22T00:00:00.000Z',
    upserts: [],
    deletes: [],
    ...delta,
  }));
}

async function articleTests() {
  console.log('\n── 测试: reindexArticleVectors() 跨篇聚合（全局 texts + article: id + type metadata + 先删后插） ──\n');

  // 11. 跨篇聚合核心回归：A(3 块) + B(2 块) + C(空) → 全局 5 texts → 1 次 embed 调用
  //     （而非逐篇 [3,2]）+ 删除先行 + id/metadata 契约 + 成功删 delta
  {
    const { store, r2 } = mockR2();
    // 故意不放任何 chunks.json：article delta 的 texts 内嵌消费必须不触达 R2 chunks
    putArticleDelta(store, {
      upserts: [
        { slug: 'post-a', title: '文章A', category: 'ai-daily', chunkCount: 3, texts: ['甲', '乙', '丙'] },
        { slug: 'post-b', title: '文章B', category: 'notes', chunkCount: 2, texts: ['丁', '戊'] },
        { slug: 'post-c', title: '空文章', category: 'notes', chunkCount: 0, texts: [] },
      ],
      deletes: [{ slug: 'old-post', chunkCount: 2 }],
    });
    const mAI = mockAI();
    const mV = mockVectorize();
    const res = await reindexArticleVectors(makeEnv(r2, mAI.ai, mV.binding));

    assert(res.ok === true && res.upserts === 3 && res.deletes === 1 && res.vectors === 5, `11a. 结果计数 ok/upserts=3/deletes=1/vectors=5，实际 ${JSON.stringify(res)}`);
    assert(res.remaining === 0 && res.consumedVectors === 5, `11a2. 分片协议字段：全量消费完 remaining=0 / consumedVectors=5，实际 ${res.remaining}/${res.consumedVectors}`);
    assert(JSON.stringify(mAI.embedCalls) === JSON.stringify([5]), `11b. 跨篇聚合：embed 调用次数 == ceil(5/64)=1（5 条一批，而非逐篇 [3,2]），实际 ${JSON.stringify(mAI.embedCalls)}`);
    assert(mAI.maxInFlight() === 1, `11c. 单批 → 1 个 worker（min(并发3, 批数1)），实际 ${mAI.maxInFlight()}`);
    assert(mV.ops.length === 2 && mV.ops[0].op === 'delete' && mV.ops[1].op === 'upsert', `11d. 先删后插，实际 ${JSON.stringify(mV.ops.map(o => o.op))}`);
    assert(JSON.stringify(mV.ops[0].ids) === JSON.stringify(['article:old-post#0', 'article:old-post#1']), `11e. delete 按缓存块数生成 article: id 段，实测 ${JSON.stringify(mV.ops[0].ids)}`);
    assert(JSON.stringify(mV.ops[1].ids) === JSON.stringify(['article:post-a#0', 'article:post-a#1', 'article:post-a#2', 'article:post-b#0', 'article:post-b#1']), `11f. upsert id=article:{slug}#{篇内序号}（与 delete 段 0..n-1 对齐），实测 ${JSON.stringify(mV.ops[1].ids)}`);
    const vb = mV.vectors.get('article:post-b#0');
    assert(!!vb && vb.metadata.type === 'article' && vb.metadata.slug === 'post-b' && vb.metadata.title === '文章B' && vb.metadata.category === 'notes', `11g. metadata 契约 {type,slug,title,category}，实际 ${JSON.stringify(vb?.metadata)}`);
    // 对位断言（mock embed 值 = [文本长度, 批内序号]）：全局序 g=0..4 ↔ [甲乙丙丁戊]
    const va1 = mV.vectors.get('article:post-a#1');
    assert(!!va1 && va1.values[0] === '乙'.length && va1.values[1] === 1, `11h. post-a#1 ← 全局 g=1 不串位，实际 ${JSON.stringify(va1?.values)}`);
    assert(vb.values[0] === '丁'.length && vb.values[1] === 3, `11i. post-b#0 ← 全局 g=3（跨篇聚合对位），实际 ${JSON.stringify(vb.values)}`);
    assert(mV.vectors.get('article:post-b#1').values[1] === 4, `11j. post-b#1 ← 全局 g=4，实际 ${JSON.stringify(mV.vectors.get('article:post-b#1').values)}`);
    assert(!store.has(ARTICLE_DELTA_KEY), '11k. 全部成功后 delta 文件已删除');
    assert(!mV.vectors.has('article:post-c#0'), '11l. 0 块文章不产生向量');
  }

  console.log('\n── 测试: reindexArticleVectors() 全局分批 + 并发 3（embed ≤64 / upsert ≤500 / delete ≤1000） ──\n');

  // 12. X 70 texts + Y 60 texts = 130 → 全局 3 批 [64,64,2]，并发峰值 3；upsert 单请求
  {
    const { store, r2 } = mockR2();
    const textsX = Array.from({ length: 70 }, (_, i) => `x${i}`);
    const textsY = Array.from({ length: 60 }, (_, i) => `y${i}`);
    putArticleDelta(store, {
      upserts: [
        { slug: 'post-x', title: '文章X', category: 'notes', chunkCount: 70, texts: textsX },
        { slug: 'post-y', title: '文章Y', category: 'notes', chunkCount: 60, texts: textsY },
      ],
    });
    const mAI = mockAI();
    const mV = mockVectorize();
    const res = await reindexArticleVectors(makeEnv(r2, mAI.ai, mV.binding));

    assert(res.ok && res.vectors === 130, `12a. 130 向量全部写入，实际 ${JSON.stringify(res)}`);
    assert(res.remaining === 0 && res.consumedVectors === 130, `12a2. 分片协议字段 remaining=0 / consumedVectors=130，实际 ${res.remaining}/${res.consumedVectors}`);
    assert(JSON.stringify(mAI.embedCalls) === JSON.stringify([64, 64, 2]), `12b. 全局分批 64/64/2（批次数=ceil(130/64)=3，与篇数 2 无关），实际 ${JSON.stringify(mAI.embedCalls)}`);
    assert(mAI.maxInFlight() === 3, `12c. 并发 3（子请求总数不变，墙钟÷3），实际 ${mAI.maxInFlight()}`);
    assert(mV.ops.length === 1 && mV.ops[0].ids.length === 130, `12d. upsert 单请求 130 条（≤500 不再拆），实际 ${mV.ops.length} 次`);
    // 跨批对位：g=64 → 批1#0；g=70 → 批1#6；g=129 → 批2#1
    assert(mV.vectors.get('article:post-x#64').values[1] === 0, '12e. x#64 ← g=64 批1#0');
    const y0 = mV.vectors.get('article:post-y#0');
    assert(!!y0 && y0.values[1] === 6 && y0.values[0] === 'y0'.length, `12f. y#0 ← g=70 批1#6（篇边界跨批不串位），实际 ${JSON.stringify(y0?.values)}`);
    assert(mV.vectors.get('article:post-y#59').values[1] === 1, '12g. y#59 ← g=129 批2#1');
  }

  // 12b. 多篇小文档（线上翻车场景的最小复现）：10 篇 × 10 texts = 100
  //      → embed 调用 2 次 == ceil(100/64)，≠ 篇数 10
  {
    const { store, r2 } = mockR2();
    putArticleDelta(store, {
      upserts: Array.from({ length: 10 }, (_, d) => ({
        slug: `post-${d}`, title: `文章${d}`, category: 'notes', chunkCount: 10,
        texts: Array.from({ length: 10 }, (_, i) => `d${d}t${i}`),
      })),
    });
    const mAI = mockAI();
    const mV = mockVectorize();
    const res = await reindexArticleVectors(makeEnv(r2, mAI.ai, mV.binding));

    assert(res.ok && res.vectors === 100 && res.remaining === 0, `12h. 100 向量全部写入（单片吃完 remaining=0），实际 ${JSON.stringify(res)}`);
    assert(JSON.stringify(mAI.embedCalls) === JSON.stringify([64, 36]), `12i. embed 调用 2 次 == ceil(100/64)（≠ 篇数 10——259 篇=259 次子请求翻车点的回归锚），实际 ${JSON.stringify(mAI.embedCalls)}`);
    assert(mAI.maxInFlight() === 2, `12j. 2 批 → 并发峰值 2，实际 ${mAI.maxInFlight()}`);
    assert(mV.vectors.get('article:post-9#9').values[1] === 35, `12k. 末篇末块 ← g=99 批1#35（100 篇序聚合对位），实际 ${JSON.stringify(mV.vectors.get('article:post-9#9').values)}`);
  }

  // 13. 单篇超 1000 块：deleteByIds 按 1000/500 拆批（deletes 条目数 1 不触发保险丝）
  {
    const { store, r2 } = mockR2();
    putArticleDelta(store, { deletes: [{ slug: 'huge-post', chunkCount: 1500 }] });
    const mV = mockVectorize();
    const res = await reindexArticleVectors(makeEnv(r2, mockAI().ai, mV.binding));

    assert(res.ok && res.deletes === 1, `13a. 单条 delete 消费成功，实际 ${JSON.stringify(res)}`);
    assert(mV.ops.length === 2 && mV.ops[0].ids.length === 1000 && mV.ops[1].ids.length === 500, `13b. deleteByIds 拆批 1000/500，实际 ${JSON.stringify(mV.ops.map(o => o.ids.length))}`);
    assert(mV.ops[0].ids[0] === 'article:huge-post#0' && mV.ops[1].ids[499] === 'article:huge-post#1499', '13c. id 段 0..1499 无缝');
  }

  console.log('\n── 测试: reindexArticleVectors() 删除尖峰保险丝（>300 拒绝消费） ──\n');

  // 14. deletes=301 超保险丝：ok:false、明确错误、delta 保留、无向量操作
  {
    const { store, r2 } = mockR2();
    putArticleDelta(store, {
      deletes: Array.from({ length: 301 }, (_, i) => ({ slug: `gone-${i}`, chunkCount: 1 })),
    });
    const mV = mockVectorize();
    const res = await reindexArticleVectors(makeEnv(r2, mockAI().ai, mV.binding));

    assert(res.ok === false && res.error?.includes('保险丝') === true, `14a. 拒绝消费并报明确错误，实际 ${JSON.stringify(res)}`);
    assert(res.deletes === 301, `14b. 报告拒绝的 delete 条目数，实际 ${res.deletes}`);
    assert(store.has(ARTICLE_DELTA_KEY), '14c. delta 保留（下轮/人工确认后重试）');
    assert(mV.ops.length === 0, '14d. 未产生任何向量操作');
    assert(res.remaining === 0, `14e. 保险丝拒绝时 remaining=0（本 delta 无 upsert 待续），实际 ${res.remaining}`);
  }

  // 15. deletes=300 恰在阈值内：正常消费（>300 才拒绝）
  {
    const { store, r2 } = mockR2();
    putArticleDelta(store, {
      deletes: Array.from({ length: 300 }, (_, i) => ({ slug: `gone-${i}`, chunkCount: 1 })),
    });
    const mV = mockVectorize();
    const res = await reindexArticleVectors(makeEnv(r2, mockAI().ai, mV.binding));
    assert(res.ok === true && res.deletes === 300, `15a. 300 条删除放行，实际 ${JSON.stringify(res)}`);
    assert(!store.has(ARTICLE_DELTA_KEY), '15b. 消费成功删除 delta');
  }

  console.log('\n── 测试: reindexArticleVectors() 部分失败保留 delta（embed 阶段 / upsert 阶段）/ 空 delta / 双线互不干扰 ──\n');

  // 16. embed 阶段失败（聚合语义：embed 全部成功才 upsert → 本轮 0 向量入库），delta 保留
  {
    const { store, r2 } = mockR2();
    putArticleDelta(store, {
      upserts: [
        { slug: 'good-post', title: '好文章', category: 'notes', chunkCount: 2, texts: ['好一', '好二'] },
        { slug: 'bad-post', title: '坏文章', category: 'notes', chunkCount: 1, texts: ['坏一'] },
      ],
    });
    const mAI = mockAI({ failFirstN: 2 }); // 3 texts → 1 批，首次 + 重试全失败
    const mV = mockVectorize();
    const res = await reindexArticleVectors(makeEnv(r2, mAI.ai, mV.binding));

    assert(res.ok === false && !!res.error, `16a. 返回 ok:false + error，实际 ${JSON.stringify(res)}`);
    assert(res.processed?.upsertedVectors === 0 && res.processed?.upsertedDocs === 0, `16b. embed 阶段失败 → 本轮 0 向量入库，实际 ${JSON.stringify(res.processed)}`);
    assert(store.has(ARTICLE_DELTA_KEY), '16c. 部分失败保留 delta（下轮重试幂等）');
    assert(mV.vectors.size === 0, `16d. 库中无本轮向量（聚合后 embed 先于 upsert 全量完成），实际 ${mV.vectors.size}`);
    assert(mV.ops.length === 0, '16e. 未进入 upsert 阶段');
    assert(res.remaining === 2, `16f. 失败侧 remaining=2（两篇均未完成待续），实际 ${res.remaining}`);
    const carry16 = JSON.parse(store.get(ARTICLE_DELTA_KEY)!);
    assert(carry16.upserts.length === 2 && carry16.upserts[0].slug === 'good-post' && carry16.upserts[1].slug === 'bad-post' && carry16.deletes.length === 0, `16g. 游标回写=未完成全部（原文保留待续），实际 ${JSON.stringify(carry16.upserts.map((u: any) => u.slug))}`);
  }

  // 16b. upsert 阶段部分失败（预算 300 后该场景由「单篇超预算独占片」构造）：
  //      单篇 600 块独占一片 → upsert [500,100]，第 2 批失败 → 已写 500 保留 + 游标回写全文待续
  {
    const { store, r2 } = mockR2();
    putArticleDelta(store, {
      upserts: [
        { slug: 'post-a', title: '文章A', category: 'notes', chunkCount: 600, texts: Array.from({ length: 600 }, (_, i) => `A${i}`) },
      ],
    });
    const mV = mockVectorize({ failUpsertAfterN: 1 }); // 600 向量 → upsert [500,100]，第 2 批持续失败
    const res = await reindexArticleVectors(makeEnv(r2, mockAI().ai, mV.binding));

    assert(res.ok === false && !!res.error, `16f. upsert 部分失败 ok:false + error，实际 ${JSON.stringify(res)}`);
    assert(res.processed?.upsertedVectors === 500, `16g. 已写批次计入进度，实际 ${JSON.stringify(res.processed)}`);
    assert(res.processed?.upsertedDocs === 0, `16h. 单篇区间 0..599 ⊄ 500 → docs 不计，实际 ${JSON.stringify(res.processed)}`);
    assert(store.has(ARTICLE_DELTA_KEY), '16i. delta 保留');
    assert(mV.vectors.size === 500, `16j. 已写 500 向量在库（重跑同 id 覆盖幂等），实际 ${mV.vectors.size}`);
    assert(res.remaining === 1, `16k. upsert 部分失败 remaining=1，实际 ${res.remaining}`);
    const carry16b = JSON.parse(store.get(ARTICLE_DELTA_KEY)!);
    assert(carry16b.upserts.length === 1 && carry16b.upserts[0].slug === 'post-a' && carry16b.deletes.length === 0, `16l. 游标回写：未完成篇 A 全文保留，实际 ${JSON.stringify(carry16b.upserts.map((u: any) => u.slug))}`);

    // 续传轮（幂等）：重消费 A 全部 600 块（前 500 同 id 覆盖 + 补 100），不重复不缺失
    const mV2 = mockVectorize();
    const res2 = await reindexArticleVectors(makeEnv(r2, mockAI().ai, mV2.binding));
    assert(res2.ok === true && res2.upserts === 1 && res2.vectors === 600 && res2.remaining === 0, `16m. 续传轮重消费 A（600 向量）并清空 delta，实际 ${JSON.stringify(res2)}`);
    assert(!store.has(ARTICLE_DELTA_KEY), '16n. 续传完成 delta 删除');
    assert(mV2.vectors.size === 600 && mV2.vectors.has('article:post-a#599'), '16o. 续传轮全量入库（0..599 齐全）');
  }

  // 17. delta 不存在 → 空转返回；空 delta（脏文件）→ 清掉
  {
    const { r2 } = mockR2();
    const mAI = mockAI();
    const mV = mockVectorize();
    const res = await reindexArticleVectors(makeEnv(r2, mAI.ai, mV.binding));
    assert(res.ok && res.upserts === 0 && res.deletes === 0 && res.vectors === 0, `17a. 缺 delta 返回零计数，实际 ${JSON.stringify(res)}`);
    assert(mAI.embedCalls.length === 0 && mV.ops.length === 0, '17b. 不触发 embed/upsert');

    const { store: store2, r2: r2b } = mockR2();
    putArticleDelta(store2, {});
    const res2 = await reindexArticleVectors(makeEnv(r2b, mockAI().ai, mockVectorize().binding));
    assert(res2.ok && res2.upserts === 0, `17c. 空 delta 零计数，实际 ${JSON.stringify(res2)}`);
    assert(!store2.has(ARTICLE_DELTA_KEY), '17d. 空 delta 文件被清理');
  }

  // 18. delta JSON 损坏 → ok:false 且保留文件
  {
    const { store, r2 } = mockR2({ [ARTICLE_DELTA_KEY]: '{not-json' });
    const res = await reindexArticleVectors(makeEnv(r2, mockAI().ai, mockVectorize().binding));
    assert(res.ok === false && !!res.error, `18a. 解析失败返回 ok:false，实际 ${JSON.stringify(res)}`);
    assert(store.has(ARTICLE_DELTA_KEY), '18b. 损坏 delta 保留不删');
  }

  // 19. 双线互不干扰：wiki delta 与 article delta 并存时各自独立消费
  {
    const { store, r2 } = mockR2();
    putChunks(store, 'doc-w', [chunk(0, 'wiki 内容')]);
    putDelta(store, { upserts: [{ nodeToken: 'nw', slug: 'doc-w', title: 'Wiki文档', chunkCount: 1, path: [] }] });
    putArticleDelta(store, {
      upserts: [{ slug: 'post-x', title: '文章X', category: 'notes', chunkCount: 1, texts: ['文章内容'] }],
    });
    const mV1 = mockVectorize();
    const wikiRes = await reindexWikiVectors(makeEnv(r2, mockAI().ai, mV1.binding));
    assert(wikiRes.ok && wikiRes.upserts === 1, `19a. wiki 线正常消费，实际 ${JSON.stringify(wikiRes)}`);
    assert(!store.has(DELTA_KEY), '19b. wiki delta 已消费');
    assert(store.has(ARTICLE_DELTA_KEY), '19c. article delta 不受 wiki 消费影响');

    const mV2 = mockVectorize();
    const articleRes = await reindexArticleVectors(makeEnv(r2, mockAI().ai, mV2.binding));
    assert(articleRes.ok && articleRes.upserts === 1, `19d. article 线正常消费，实际 ${JSON.stringify(articleRes)}`);
    assert(!store.has(ARTICLE_DELTA_KEY), '19e. article delta 已消费');
    assert(mV2.vectors.has('article:post-x#0') && !mV2.vectors.has('nw#0'), '19f. 命名空间隔离：article 向量带前缀，wiki id 不混入');
  }

  console.log('\n── 测试: reindexArticleVectors() 分片消费协议（实测规模切片 / 单篇独占片 / 游标续传失败幂等） ──\n');

  // 20. 实测规模切片：259 篇 × 12 块 = 3108 块（线上真实量级）→ 每片 25 篇（300 块预算）共 11 片
  //     连续消费至 remaining=0；每片 ≤ SLICE_CHUNK_BUDGET 预算；末片删 delta
  {
    const { store, r2 } = mockR2();
    const docs = Array.from({ length: 259 }, (_, d) => ({
      slug: `daily-${d}`, title: `日报${d}`, category: 'ai-daily', chunkCount: 12,
      texts: Array.from({ length: 12 }, (_, i) => `p${d}c${i}`),
    }));
    putArticleDelta(store, { upserts: docs });

    const mV = mockVectorize(); // 跨轮共享向量表（模拟同一 Vectorize 索引）
    const results: ArticleReindexResult[] = [];
    while (store.has(ARTICLE_DELTA_KEY) && results.length < 15) {
      results.push(await reindexArticleVectors(makeEnv(r2, mockAI().ai, mV.binding)));
    }

    assert(results.length === 11, `20a. 3108 块（预算 300/片）→ 11 片消费完，实际 ${results.length} 轮`);
    assert(results[0].ok && results[0].upserts === 25 && results[0].vectors === 300 && results[0].remaining === 234, `20b. 片1 ≤ 预算（25 篇×12 块=300）+ remaining=234，实际 ${JSON.stringify(results[0])}`);
    assert(results[0].upserts * 12 === results[0].vectors, '20b2. 片1 upserts 与 vectors 按 chunkCount 对应');
    assert(results[10].ok && results[10].upserts === 9 && results[10].vectors === 108 && results[10].remaining === 0, `20c. 末片 9 篇 → remaining=0，实际 ${JSON.stringify(results[10])}`);
    assert(!store.has(ARTICLE_DELTA_KEY), '20e. 全部消费完 delta 删除');
    assert(mV.vectors.size === 3108, `20f. 259 篇 × 12 = 3108 向量全量入库，实际 ${mV.vectors.size}`);
    assert(mV.vectors.has('article:daily-0#11') && mV.vectors.has('article:daily-258#11') && mV.vectors.has('article:daily-249#11'), '20g. 首篇/片界/末篇向量都在');
    // 单请求子请求核算锚：片1 embed 批次 ceil(300/64)=5（+固定开销，CPU/资源轻量是 300 预算的由来）
    assert(mV.vectors.get('article:daily-249#0').metadata.slug === 'daily-249', '20h. 片界后首篇 metadata 正确');
  }

  // 21. 单篇超预算独占片：A 1600 块（>300 预算）+ B 100 块 → 片1=[A] 独占、片2=[B]
  {
    const { store, r2 } = mockR2();
    putArticleDelta(store, {
      upserts: [
        { slug: 'huge-post', title: '超长文章', category: 'notes', chunkCount: 1600, texts: Array.from({ length: 1600 }, (_, i) => `h${i}`) },
        { slug: 'post-b', title: '文章B', category: 'notes', chunkCount: 100, texts: Array.from({ length: 100 }, (_, i) => `b${i}`) },
      ],
    });
    const mV = mockVectorize();
    const r1 = await reindexArticleVectors(makeEnv(r2, mockAI().ai, mV.binding));
    assert(r1.ok && r1.upserts === 1 && r1.vectors === 1600 && r1.remaining === 1, `21a. 超预算单篇独占一片（1600 块全量消费），实际 ${JSON.stringify(r1)}`);
    const carry21 = JSON.parse(store.get(ARTICLE_DELTA_KEY)!);
    assert(carry21.upserts.length === 1 && carry21.upserts[0].slug === 'post-b', `21b. 游标回写剩余 [post-b]，实际 ${JSON.stringify(carry21.upserts.map((u: any) => u.slug))}`);

    const r2res = await reindexArticleVectors(makeEnv(r2, mockAI().ai, mV.binding));
    assert(r2res.ok && r2res.upserts === 1 && r2res.vectors === 100 && r2res.remaining === 0, `21c. 片2 消费 B → remaining=0，实际 ${JSON.stringify(r2res)}`);
    assert(!store.has(ARTICLE_DELTA_KEY), '21d. delta 删除');
    assert(mV.vectors.size === 1700, `21e. 两片合计 1700 向量，实际 ${mV.vectors.size}`);
  }

  // 22. 游标续传 × 失败：片1 成功 → 片2 upsert 中途失败（未完成篇回写）→ 重跑幂等不重复
  {
    const { store, r2 } = mockR2();
    const mkDoc = (slug: string) => ({
      slug, title: `文章${slug}`, category: 'notes', chunkCount: 800,
      texts: Array.from({ length: 800 }, (_, i) => `${slug}${i}`),
    });
    putArticleDelta(store, { upserts: [mkDoc('a'), mkDoc('b'), mkDoc('c')] }); // 2400 块

    const mV = mockVectorize();
    // 轮1：片=[a]（a 800 块 > 300 预算 → a 独占）→ 成功 → 剩余 [b,c]
    const r1 = await reindexArticleVectors(makeEnv(r2, mockAI().ai, mV.binding));
    assert(r1.ok && r1.upserts === 1 && r1.remaining === 2, `22a. 轮1 消费 a → remaining=2，实际 ${JSON.stringify(r1)}`);

    // 轮2：片=[b]，upsert [500,300] 第 2 批失败 → ok:false，b 未完成回写
    const failV = mockVectorize({ failUpsertAfterN: 1 });
    const r2res = await reindexArticleVectors(makeEnv(r2, mockAI().ai, failV.binding));
    assert(r2res.ok === false && r2res.remaining === 2, `22b. 轮2 失败 remaining=2（b 未完成 + c 待续），实际 ${JSON.stringify(r2res)}`);
    assert(r2res.processed?.upsertedVectors === 500, `22c. b 已写 500 向量计入进度，实际 ${JSON.stringify(r2res.processed)}`);
    const carry22 = JSON.parse(store.get(ARTICLE_DELTA_KEY)!);
    assert(carry22.upserts.length === 2 && carry22.upserts[0].slug === 'b' && carry22.upserts[1].slug === 'c' && carry22.deletes.length === 0, `22d. 回写=[b,c]（a 已成功摘除，b 未完成保留），实际 ${JSON.stringify(carry22.upserts.map((u: any) => u.slug))}`);
    assert(mV.vectors.size + failV.vectors.size === 1300, `22e. a 800 + b 500 = 1300 向量在库，实际 ${mV.vectors.size + failV.vectors.size}`);

    // 轮3（健康 mock）：重跑片=[b] → 幂等补齐（a 不重复消费）
    const r3 = await reindexArticleVectors(makeEnv(r2, mockAI().ai, mV.binding));
    assert(r3.ok && r3.upserts === 1 && r3.vectors === 800 && r3.remaining === 1, `22f. 轮3 重跑 b → remaining=1，实际 ${JSON.stringify(r3)}`);

    // 轮4：片=[c] → 完成
    const r4 = await reindexArticleVectors(makeEnv(r2, mockAI().ai, mV.binding));
    assert(r4.ok && r4.upserts === 1 && r4.remaining === 0, `22g. 轮4 消费 c → remaining=0，实际 ${JSON.stringify(r4)}`);
    assert(!store.has(ARTICLE_DELTA_KEY), '22h. delta 删除');
    assert(mV.vectors.size === 2400, `22i. 三篇 2400 向量全量入库，实际 ${mV.vectors.size}`);
    const perDoc = (p: string) => Array.from(mV.vectors.keys()).filter(k => k.startsWith(p)).length;
    assert(perDoc('article:a#') === 800 && perDoc('article:b#') === 800 && perDoc('article:c#') === 800, `22j. 各篇 800 向量无缺失无重复，实际 ${perDoc('article:a#')}/${perDoc('article:b#')}/${perDoc('article:c#')}`);
  }

  console.log('\n── 测试: article 向量 id（长 slug 短哈希 / 确定性 / 删除对齐 / 64 字节上限） ──\n');

  // 23a. 纯函数：确定性 + 格式 + 字节预算分流（短 slug 保留原形态 = 存量向量零迁移）
  {
    assert(articleIdHash('daily-report') === articleIdHash('daily-report'), '23a1. 同 slug 同 hash（幂等覆盖前提）');
    assert(articleIdHash('a') !== articleIdHash('b'), '23a2. 不同 slug 不同 hash');
    assert(/^[0-9a-f]{13}$/.test(articleIdHash('任意slug')), `23a3. 13 位小写 hex（52bit），实测 ${articleIdHash('任意slug')}`);
    assert(articleVectorPrefix('short-slug') === 'article:short-slug', '23a4. 短 slug 保留原 id 形态（存量已入库向量 id 不变，零迁移）');
    const c42 = '文'.repeat(14); // 14 汉字 = 42 字节 > 40 预算
    assert(articleVectorPrefix(c42) === `article:${articleIdHash(c42)}`, '23a5. 超 40 字节 slug → hash 前缀');
    const c39 = '文'.repeat(13); // 13 汉字 = 39 字节 ≤ 40
    assert(articleVectorPrefix(c39) === `article:${c39}`, '23a6. 39 字节中文 slug → 原 slug 形态');
  }

  // 23b. 长 slug（60 汉字 = 180 字节）upsert 入库：id ≤ 64 字节、metadata.slug 保留真实 slug
  {
    const longSlug = '很'.repeat(60);
    const { store, r2 } = mockR2();
    putArticleDelta(store, {
      upserts: [{ slug: longSlug, title: '超长标题文章', category: 'notes', chunkCount: 3, texts: ['甲', '乙', '丙'] }],
    });
    const mV = mockVectorize();
    const res = await reindexArticleVectors(makeEnv(r2, mockAI().ai, mV.binding));
    const prefix = `article:${articleIdHash(longSlug)}`;
    const ids = mV.ops[0].ids;
    assert(res.ok && res.vectors === 3, `23b1. 长 slug upsert 成功入库（线上 40008 的回归锚），实际 ${JSON.stringify(res)}`);
    assert(ids.every((id: string) => new TextEncoder().encode(id).length <= 64), `23b2. 所有 id ≤ 64 字节，实测 ${JSON.stringify(ids.map((id: string) => new TextEncoder().encode(id).length))}`);
    assert(JSON.stringify(ids) === JSON.stringify([`${prefix}#0`, `${prefix}#1`, `${prefix}#2`]), `23b3. id = article:{hash}#{idx}，实测 ${JSON.stringify(ids)}`);
    const v = mV.vectors.get(`${prefix}#1`);
    assert(!!v && v.metadata.slug === longSlug && v.metadata.category === 'notes', `23b4. metadata.slug 保留真实长 slug（路由/徽标不受 id 形态影响），实际 ${JSON.stringify(v?.metadata.slug)}`);
  }

  // 23c. 删除段与 upsert 段 id 对齐（长 slug）：同 hash 前缀删除能删净（缩容剪枝收敛）
  {
    const longSlug = '标'.repeat(60);
    const { store, r2 } = mockR2();
    const mV = mockVectorize();
    putArticleDelta(store, {
      upserts: [{ slug: longSlug, title: '长文', category: 'notes', chunkCount: 5, texts: ['一', '二', '三', '四', '五'] }],
    });
    const r1 = await reindexArticleVectors(makeEnv(r2, mockAI().ai, mV.binding));
    assert(r1.ok && mV.vectors.size === 5, `23c1. 长 slug 5 块入库，实际 ${mV.vectors.size}`);

    // 缩容剪枝：重拉后 2 块 + deletes 记旧块数 5 → 先删后插收敛净 2 向量
    putArticleDelta(store, {
      upserts: [{ slug: longSlug, title: '长文', category: 'notes', chunkCount: 2, texts: ['新一', '新二'] }],
      deletes: [{ slug: longSlug, chunkCount: 5 }],
    });
    const r2res = await reindexArticleVectors(makeEnv(r2, mockAI().ai, mV.binding));
    assert(r2res.ok && r2res.deletes === 1, `23c2. 剪枝 delete 消费，实际 ${JSON.stringify(r2res)}`);
    assert(mV.vectors.size === 2, `23c3. 旧 hash id 段删净 + 新 2 块插入 → 净 2（对齐由同一前缀函数保证），实际 ${mV.vectors.size}`);
    const p23 = `article:${articleIdHash(longSlug)}`;
    assert(mV.vectors.has(`${p23}#1`) && !mV.vectors.has(`${p23}#2`) && !mV.vectors.has(`${p23}#4`), '23c4. 保留新 0..1 段，旧 2..4 已删');
  }

  // 23d. 字节预算边界 + 组合 id 最长字节核算
  {
    const at40 = 'a'.repeat(40); // 40 字节（ASCII 1:1）→ 原 slug
    const at41 = 'b'.repeat(41); // 41 字节 → hash
    assert(articleVectorPrefix(at40) === `article:${at40}`, '23d1. 恰 40 字节 slug → 原 slug 形态');
    assert(articleVectorPrefix(at41) === `article:${articleIdHash(at41)}`, '23d2. 41 字节 slug → hash 形态');
    const idBytes = new TextEncoder().encode(`article:${articleIdHash(at41)}#9999`).length;
    assert(idBytes === 26, `23d3. hash 形态完整 id 最长 26 字节（≤64 上限），实际 ${idBytes}`);
  }

  console.log(`\n═══════════════════════════════`);
  console.log(`  通过: ${passed}  失败: ${failed}`);
  console.log(`═══════════════════════════════\n`);
  if (failed > 0) process.exit(1);
}

// 主入口：wiki 系列（1–10）→ article 系列（11–19）；任一系列断言失败即 exit 非零
main().then(articleTests);
