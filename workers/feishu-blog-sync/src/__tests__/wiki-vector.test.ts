/**
 * wiki-vector.ts（worker 侧 reindex）单元测试
 *
 * 覆盖：chunkIds 生成、先删后插顺序契约（缩容剪枝安全）、embed/upsert 分批、
 * embed 失败重试 1 次、部分失败保留 delta（幂等重跑前提）、delta 缺失/空/脏文件
 * 分支、向量 metadata 契约（slug/title/path/nodeToken/chunkIdx）。
 *
 * 运行: npx tsx src/__tests__/wiki-vector.test.ts
 */

import {
  chunkIds,
  reindexWikiVectors,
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

/** Workers AI mock：记录每批条数；embed 值用 [文本长度, 序号] 便于断言对应关系 */
function mockAI(opts: { failFirstN?: number; failAfter?: number } = {}) {
  const embedCalls: number[] = [];
  let failuresLeft = opts.failFirstN ?? 0; // 前 N 次调用失败（重试场景）
  let callCount = 0;
  return {
    embedCalls,
    ai: {
      run: async (_model: string, input: { text: string[] }) => {
        callCount++;
        if (failuresLeft > 0) {
          failuresLeft--;
          throw new Error('transient embed failure');
        }
        if (opts.failAfter !== undefined && callCount > opts.failAfter) {
          throw new Error('persistent embed failure'); // 前 N 次成功后持续失败（部分失败场景）
        }
        embedCalls.push(input.text.length);
        return { data: input.text.map(t => [t.length, 0]) };
      },
    } as any,
  };
}

/** Vectorize mock：记录操作顺序（先删后插断言用），维护内存向量表供 describe 计数 */
function mockVectorize() {
  const ops: Array<{ op: 'upsert' | 'delete'; ids: string[] }> = [];
  const vectors = new Map<string, any>();
  return {
    ops,
    vectors,
    binding: {
      upsert: async (vs: any[]) => {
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

main();
