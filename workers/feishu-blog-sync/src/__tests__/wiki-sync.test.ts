/**
 * wiki-sync.ts 单元测试
 *
 * 覆盖：slug 冲突后缀与改名保持、objEditTime vs checkpoint 增量判断（同口径契约）、
 * delta 的 upserts/deletes 计算、树遍历 path 链构建、listWikiNodes 空页续翻分页、
 * performWikiSync 增量/删除端到端（mock fetch + 内存 R2）。
 *
 * 运行: npx tsx src/__tests__/wiki-sync.test.ts
 */

import { FeishuClient, type WikiNode } from '../feishu';
import {
  assignSlugs,
  collectWikiTree,
  computeWikiDelta,
  msToIso,
  performWikiSync,
  slugifyWiki,
  type WikiIndex,
  type WikiNodeMeta,
  type WikiSyncEnv,
} from '../wiki-sync';

let passed = 0;
let failed = 0;

function assert(condition: boolean, msg: string) {
  if (condition) { passed++; }
  else { console.error(`  FAIL: ${msg}`); failed++; }
}

/** 构造已缓存节点 meta */
function meta(nodeToken: string, slug: string, checkpoint: string, objType = 'docx'): WikiNodeMeta {
  return {
    nodeToken,
    objToken: `obj-${nodeToken}`,
    objType,
    title: slug,
    slug,
    path: [],
    hasChild: false,
    objEditTime: checkpoint,
    checkpoint,
  };
}

/** 构造树节点（含 path 占位） */
function treeNode(
  nodeToken: string,
  title: string,
  objEditTime: string,
  opts: { objType?: string; hasChild?: boolean } = {},
): WikiNode & { path: string[]; objEditTimeIso: string } {
  return {
    node_token: nodeToken,
    obj_token: `obj-${nodeToken}`,
    obj_type: opts.objType || 'docx',
    title,
    parent_node_token: undefined,
    has_child: opts.hasChild || false,
    obj_edit_time: objEditTime,
    obj_create_time: objEditTime,
    objEditTimeIso: msToIso(objEditTime),
    node_type: 'origin',
    path: [],
  };
}

/** 与生产 msToIso 同语义：wiki v2 时间戳为秒 */
const iso = (sec: number) => new Date(sec * 1000).toISOString();
const tokens = (nodes: Array<{ node_token: string }>) => nodes.map(n => n.node_token).join(',');

async function main() {
  console.log('\n── 测试: slugifyWiki / assignSlugs（冲突后缀 + 改名保持） ──\n');

  // 1. 同名节点冲突：依次加 -2/-3 后缀
  {
    const slugs = assignSlugs(
      [
        { nodeToken: 'n1', title: '使用指南' },
        { nodeToken: 'n2', title: '使用指南' },
        { nodeToken: 'n3', title: '使用指南' },
      ],
      new Map(),
    );
    assert(slugs.get('n1') === '使用指南', `1a. 首个取 base slug，实测 ${slugs.get('n1')}`);
    assert(slugs.get('n2') === '使用指南-2', `1b. 冲突加 -2，实测 ${slugs.get('n2')}`);
    assert(slugs.get('n3') === '使用指南-3', `1c. 再冲突加 -3，实测 ${slugs.get('n3')}`);
  }

  // 2. 大小写归一化碰撞
  {
    const slugs = assignSlugs(
      [{ nodeToken: 'a', title: 'Guide' }, { nodeToken: 'b', title: 'guide' }],
      new Map(),
    );
    assert(slugs.get('a') === 'guide', `2a. 'Guide' → 'guide'，实测 ${slugs.get('a')}`);
    assert(slugs.get('b') === 'guide-2', `2b. 大小写归一后冲突 → 'guide-2'，实测 ${slugs.get('b')}`);
  }

  // 3. 改名不改 slug（nodeToken 维度持久化）
  {
    const existing = new Map([['n1', meta('n1', 'guide', iso(1000))]]);
    const slugs = assignSlugs([{ nodeToken: 'n1', title: '全新标题' }], existing);
    assert(slugs.get('n1') === 'guide', `3a. 改名后沿用旧 slug，实测 ${slugs.get('n1')}`);
  }

  // 4. 新节点标题撞上老节点沿用的 slug → 后缀避让
  {
    const existing = new Map([['n1', meta('n1', 'guide', iso(1000))]]);
    const slugs = assignSlugs(
      [{ nodeToken: 'n1', title: '全新标题' }, { nodeToken: 'n2', title: 'Guide' }],
      existing,
    );
    assert(slugs.get('n2') === 'guide-2', `4a. 新节点避让沿用 slug → 'guide-2'，实测 ${slugs.get('n2')}`);
  }

  // 5. 全符号标题兜底 'untitled'
  {
    assert(slugifyWiki('!!!') === '', '5a. 全符号 slugify 为空串');
    const slugs = assignSlugs([{ nodeToken: 'n1', title: '!!!' }], new Map());
    assert(slugs.get('n1') === 'untitled', `5b. 空串兜底 'untitled'，实测 ${slugs.get('n1')}`);
  }

  // 5c. 单位锁定：wiki v2 obj_edit_time 是【秒】级时间戳（实测 1775987351 = 2026-04-12），
  // msToIso 必须 ×1000，防止再犯秒/毫秒混淆（真实 API 曾因此落成 1970 年）
  {
    const iso = msToIso('1775987351');
    assert(iso === '2026-04-12T09:49:11.000Z', `5c. msToIso 秒级单位锁定，实测 ${iso}`);
  }

  console.log('\n── 测试: computeWikiDelta() objEditTime vs checkpoint 增量判断 ──\n');

  // 6-0. 真实 API 场景回归：旧版 bug 写入的 1970 基准 checkpoint，遇正确秒→ISO 的节点必须判需同步（自愈）
  {
    const legacyCached = new Map<string, WikiNodeMeta>([
      ['legacy', { ...meta('legacy', '首页', '1970-01-21T13:19:47.351Z'), objEditTime: '1970-01-21T13:19:47.351Z' }],
    ]);
    const legacyTree = [{ ...treeNode('legacy', '首页', '1775987351'), path: [] as string[] }];
    const legacyDelta = computeWikiDelta(legacyTree, legacyCached);
    assert(legacyDelta.upserts.length === 1, `6-0. 旧基准 checkpoint 自愈为需同步，实测 ${JSON.stringify(legacyDelta)}`);
  }

  const tree = [
    treeNode('a', '文档A', '2000'),                    // 编辑晚于 checkpoint → 需同步
    treeNode('b', '文档B', '1000'),                    // 等于 checkpoint → 跳过
    treeNode('c', '文档C', '500'),                     // 早于 checkpoint → 跳过
    treeNode('d', '文档D', '9999'),                    // 新节点无缓存 → 需同步
    treeNode('e', '表格E', '9999', { objType: 'sheet' }), // 非 docx → 永不拉正文
  ];
  const existing = new Map<string, WikiNodeMeta>([
    ['a', meta('a', '文档a', iso(1000))],
    ['b', meta('b', '文档b', iso(1000))],
    ['c', meta('c', '文档c', iso(1000))],
  ]);

  // 6. 增量轮：仅变更/新增的 docx 进 upserts
  {
    const d = computeWikiDelta(tree, existing, false, []);
    assert(tokens(d.upserts) === 'a,d', `6a. upserts=[a,d]，实测 [${tokens(d.upserts)}]`);
    assert(d.deletes.length === 0, '6b. 全部在树上，无 deletes');
    assert(d.unchanged.some(n => n.node_token === 'e'), '6c. 非 docx 仅导航（unchanged）');
    assert(!d.upserts.some(n => n.node_token === 'e'), '6d. 非 docx 永不进 upserts');
  }

  // 7. forceSync：全部 docx 重拉（非 docx 仍不拉）
  {
    const d = computeWikiDelta(tree, existing, true, []);
    assert(tokens(d.upserts) === 'a,b,c,d', `7a. 全量 upserts=[a,b,c,d]，实测 [${tokens(d.upserts)}]`);
    assert(!d.upserts.some(n => n.node_token === 'e'), '7b. 全量下非 docx 仍不拉正文');
  }

  // 8. --only：标题命中关键字的 docx 跳过增量判断
  {
    const d = computeWikiDelta(tree, existing, false, ['文档B']);
    assert(d.upserts.some(n => n.node_token === 'b'), '8a. 命中关键字 → upsert');
    assert(!d.upserts.some(n => n.node_token === 'c'), '8b. 未命中仍按增量跳过');
  }

  console.log('\n── 测试: computeWikiDelta() deletes 计算 ──\n');

  // 9. 树上消失的 docx 进 deletes（含 slug 供删目录）；非 docx 消失不进 deletes
  {
    const smallTree = [treeNode('a', '文档A', '2000')];
    const existing2 = new Map<string, WikiNodeMeta>([
      ['gone', meta('gone', 'old-doc', iso(1000))],
      ['navgone', meta('navgone', 'old-sheet', iso(1000), 'sheet')],
      ['a', meta('a', '文档a', iso(1000))],
    ]);
    const d = computeWikiDelta(smallTree, existing2, false, []);
    assert(d.deletes.length === 1, `9a. 仅 docx 消失进 deletes，实测 ${d.deletes.length}`);
    assert(
      d.deletes[0].nodeToken === 'gone' && d.deletes[0].slug === 'old-doc',
      `9b. deletes 含 nodeToken+slug，实测 ${JSON.stringify(d.deletes[0])}`,
    );
  }

  console.log('\n── 测试: collectWikiTree() 树遍历 path 链构建 ──\n');

  // 10. 深度优先顺序 + path 为祖先标题链（不含自身）
  {
    const levels = new Map<string | undefined, WikiNode[]>([
      [undefined, [treeNode('A', '节点A', '100', { hasChild: true }), treeNode('D', '节点D', '100')]],
      ['A', [treeNode('B', '节点B', '100', { hasChild: true })]],
      ['B', [treeNode('C', '节点C', '100')]],
    ]);
    const client = {
      listWikiNodes: async (_spaceId: string, parent?: string) => levels.get(parent) || [],
    } as unknown as FeishuClient;
    const t = await collectWikiTree(client, 'S');
    assert(tokens(t) === 'A,B,C,D', `10a. DFS 顺序 A,B,C,D，实测 [${tokens(t)}]`);
    assert(t[0].path.length === 0, '10b. 顶层节点 path=[]');
    assert(t[1].path.join('›') === '节点A', `10c. B.path=['节点A']，实测 [${t[1].path.join('›')}]`);
    assert(t[2].path.join('›') === '节点A›节点B', `10d. C.path=祖先链，实测 [${t[2].path.join('›')}]`);
  }

  console.log('\n── 测试: listWikiNodes() 空列表但 has_more=true 继续翻页 ──\n');

  // 11. 权限过滤导致首页 items 为空但 has_more=true（research §2.1），必须继续翻页
  {
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    const json = (obj: any) => new Response(JSON.stringify(obj), { status: 200 });
    globalThis.fetch = (async (input: any) => {
      const url = typeof input === 'string' ? input : input.url;
      calls.push(url);
      if (url.includes('/auth/v3/tenant_access_token')) {
        return json({ code: 0, tenant_access_token: 'test-token', expire: 3600 });
      }
      if (url.includes('/wiki/v2/spaces/SP1/nodes')) {
        const u = new URL(url);
        if (!u.searchParams.get('page_token')) {
          return json({ code: 0, data: { items: [], has_more: true, page_token: 'p2' } });
        }
        if (u.searchParams.get('page_token') === 'p2') {
          return json({
            code: 0,
            data: {
              items: [{
                node_token: 'n1', obj_token: 'o1', obj_type: 'docx', title: '页二节点',
                has_child: false, obj_edit_time: '1000', obj_create_time: '900', node_type: 'origin',
              }],
              has_more: false,
            },
          });
        }
      }
      throw new Error('unexpected fetch: ' + url);
    }) as any;

    try {
      const client = new FeishuClient('id', 'secret');
      const nodes = await client.listWikiNodes('SP1');
      assert(nodes.length === 1 && nodes[0].node_token === 'n1', `11a. 空页续翻拿到第二页数据，实测 ${nodes.length} 个`);
      assert(calls.some(u => u.includes('page_size=50')), '11b. 请求带 page_size=50');
      assert(calls.some(u => u.includes('page_token=p2')), '11c. 第二页带 page_token=p2');
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  console.log('\n── 测试: performWikiSync() 端到端（mock fetch + 内存 R2） ──\n');

  // 12. 全量 → 全 skip → 单文档重拉 → 删除/改名，对齐 AC2/AC3 语义
  await testPerformWikiSyncE2E();

  console.log(`\n═══════════════════════════════`);
  console.log(`  通过: ${passed}  失败: ${failed}`);
  console.log(`═══════════════════════════════\n`);
  if (failed > 0) process.exit(1);
}

// ─── performWikiSync 端到端 ───

const SPACE_ID = '7627807590889556928';

/** 内存 R2Bucket：记录 put/delete 调用 */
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

/** 伪造飞书 API：tenant token + wiki 树 + docx blocks */
function installWikiFetchMock(levels: Map<string | undefined, any[]>) {
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  const json = (obj: any) => new Response(JSON.stringify(obj), { status: 200 });

  globalThis.fetch = (async (input: any) => {
    const url = typeof input === 'string' ? input : input.url;
    calls.push(url);

    if (url.includes('/auth/v3/tenant_access_token')) {
      return json({ code: 0, tenant_access_token: 'test-token', expire: 3600 });
    }
    if (url.includes(`/wiki/v2/spaces/${SPACE_ID}/nodes`)) {
      const u = new URL(url);
      const parent = u.searchParams.get('parent_node_token') || undefined;
      return json({ code: 0, data: { items: levels.get(parent) || [], has_more: false } });
    }
    if (url.includes('/docx/v1/documents/') && url.includes('/blocks')) {
      // 每个 docx 都给同样的最小文档：page root + 一个 text 块
      return json({
        code: 0,
        data: {
          items: [
            { block_id: 'root', block_type: 1, children: ['t1'] },
            { block_id: 't1', block_type: 2, text: { elements: [{ text_run: { content: '正文内容' } }] } },
          ],
          has_more: false,
        },
      });
    }
    throw new Error('unexpected fetch: ' + url);
  }) as any;

  return {
    calls,
    restore: () => { globalThis.fetch = realFetch; },
  };
}

async function testPerformWikiSyncE2E() {
  const levels = new Map<string | undefined, any[]>([
    [undefined, [
      { node_token: 'home', obj_token: 'obj-home', obj_type: 'docx', title: '首页', parent_node_token: '', has_child: true, obj_edit_time: '1000', obj_create_time: '900', node_type: 'origin' },
      { node_token: 'sheet', obj_token: 'obj-sheet', obj_type: 'sheet', title: '数据表', parent_node_token: '', has_child: false, obj_edit_time: '1000', obj_create_time: '900', node_type: 'origin' },
    ]],
    ['home', [
      { node_token: 'doc-a', obj_token: 'obj-a', obj_type: 'docx', title: '文档A', parent_node_token: 'home', has_child: false, obj_edit_time: '1000', obj_create_time: '900', node_type: 'origin' },
    ]],
  ]);

  const { store, puts, deletes, r2 } = mockR2();
  const mock = installWikiFetchMock(levels);
  const env: WikiSyncEnv = {
    R2: r2,
    FEISHU_APP_ID: 'app',
    FEISHU_APP_SECRET: 'secret',
    FEISHU_FOLDER_TOKEN: 'unused',
    R2_BASE_PATH: 'blog-data',
    R2_PUBLIC_URL: 'https://cdn.test',
    FEISHU_WIKI_SPACE_ID: SPACE_ID,
  };

  const readIndex = () => JSON.parse(store.get('blog-data/wiki.json')!) as WikiIndex;

  try {
    // 第一轮全量：docx 落正文，非 docx 仅导航
    const r1 = await performWikiSync(env, true, []);
    assert(r1.nodeCount === 3 && r1.synced === 2 && r1.deleted === 0, `12a. 全量 3 节点/同步2，实际 ${JSON.stringify(r1)}`);
    assert(store.get('blog-data/wiki/首页/content.md') === '正文内容', '12b. content.md 落盘且内容正确');
    // slugify 小写化（与文章管线同规则）：'文档A' → '文档a'
    assert(store.has('blog-data/wiki/文档a/content.md'), '12c. 子级 docx content.md 落盘');
    assert(!store.has('blog-data/wiki/数据表/content.md'), '12d. 非 docx 不落正文');
    assert(store.has('blog-data/wiki/首页/meta.json'), '12e. meta.json 落盘');

    const idx1 = readIndex();
    assert(idx1.spaceId === SPACE_ID && idx1.nodes.length === 3, '12f. wiki.json 结构完整');
    const home1 = idx1.nodes.find(n => n.nodeToken === 'home')!;
    assert(home1.slug === '首页' && home1.path.length === 0, '12g. 顶层节点 slug/path');
    const a1 = idx1.nodes.find(n => n.nodeToken === 'doc-a')!;
    assert(a1.slug === '文档a' && a1.path.join('›') === '首页', `12h. 子节点 slug 小写化且 path=祖先链，实测 ${a1.slug} / ${a1.path.join('›')}`);
    assert(a1.checkpoint === iso(1000), '12i. checkpoint=本轮节点列表 objEditTime（同口径）');

    // 第二轮无变更：全部 [skip]，无正文重写
    puts.length = 0;
    const r2res = await performWikiSync(env, false, []);
    assert(r2res.synced === 0 && r2res.skipped === 2, `12j. 二轮全 skip，实际 ${JSON.stringify(r2res)}`);
    assert(!puts.some(k => k.endsWith('content.md')), '12k. 二轮无 content.md 重写');

    // 第三轮：编辑一篇 → 仅该篇重拉，检查点推进到本轮观测值
    const homeItem = levels.get(undefined)!.find(i => i.node_token === 'home');
    homeItem.obj_edit_time = '5000';
    const r3 = await performWikiSync(env, false, []);
    assert(r3.synced === 1 && r3.skipped === 1, `12l. 仅变更篇重拉，实际 ${JSON.stringify(r3)}`);
    const home3 = readIndex().nodes.find(n => n.nodeToken === 'home')!;
    assert(home3.checkpoint === iso(5000), `12m. 检查点推进=${iso(5000)}，实测 ${home3.checkpoint}`);

    // 第四轮：doc-a 从树上消失（删 R2 目录+索引移除）；home 改名（slug 不变，重拉）
    levels.get('home')!.length = 0;
    homeItem.title = '首页（新版）';
    homeItem.obj_edit_time = '6000';
    const r4 = await performWikiSync(env, false, []);
    assert(r4.deleted === 1 && r4.synced === 1, `12n. 删1/同步1，实际 ${JSON.stringify(r4)}`);
    assert(deletes.some(k => k.startsWith('blog-data/wiki/文档a/')), '12o. 删除节点的 R2 目录被清理');
    assert(!store.has('blog-data/wiki/文档a/content.md'), '12p. 删除节点文件已不存在');
    const idx4 = readIndex();
    assert(!idx4.nodes.some(n => n.nodeToken === 'doc-a'), '12q. 删除节点已移出索引');
    const home4 = idx4.nodes.find(n => n.nodeToken === 'home')!;
    assert(home4.slug === '首页' && home4.title === '首页（新版）', '12r. 改名不改 slug，标题随树更新');

    // 第五轮：FEISHU_WIKI_SPACE_ID 空白 → 开关语义直接跳过
    const r5 = await performWikiSync({ ...env, FEISHU_WIKI_SPACE_ID: '  ' }, false, []);
    assert(r5.nodeCount === 0 && r5.synced === 0, `12s. 空白 space id 跳过，实际 ${JSON.stringify(r5)}`);
  } finally {
    mock.restore();
  }
}

main();
