/**
 * wiki-sync.ts 单元测试
 *
 * 覆盖：slug 冲突后缀与改名保持、objEditTime vs checkpoint 增量判断（同口径契约）、
 * delta 的 upserts/deletes 计算、树遍历 path 链构建、listWikiNodes 空页续翻分页、
 * performWikiSync 增量/删除端到端（mock fetch + 内存 R2）、chunkMarkdown 分块
 * （标题边界/长段切分/前缀格式）、wiki-vector-delta.json 落盘（chunkCount/缩容
 * 剪枝/未消费保留）。
 *
 * 运行: npx tsx src/__tests__/wiki-sync.test.ts
 */

import { FeishuClient, type WikiNode } from '../feishu';
import {
  assignSlugs,
  chunkMarkdown,
  collectWikiTree,
  computeWikiDelta,
  msToIso,
  performWikiSync,
  slugifyWiki,
  WIKI_CHUNK_MAX_CHARS,
  type WikiChunk,
  type WikiIndex,
  type WikiNodeMeta,
  type WikiSyncEnv,
  type WikiVectorDeltaFile,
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

  console.log('\n── 测试: chunkMarkdown() 分块（标题边界/长段切分/前缀格式） ──\n');

  // 5d. 标题边界切分 + 标题归属（嵌套标题链前缀）
  {
    const md = [
      '# 使用指南',
      '指南简介段落。',
      '',
      '## 安装',
      '安装内容第一段。',
      '',
      '安装内容第二段。',
      '## 使用',
      '使用内容说明。',
    ].join('\n');
    const chunks = chunkMarkdown(md, 'Wiki手册');
    assert(chunks.length === 3, `5d-1. 三个标题节各成块，实测 ${chunks.length}`);
    assert(chunks[0].text.startsWith('「使用指南」\n') && chunks[0].text.endsWith('指南简介段落。'), `5d-2. 首节前缀「使用指南」，实测 ${JSON.stringify(chunks[0].text)}`);
    assert(chunks[1].text.startsWith('「使用指南 › 安装」\n'), `5d-3. 嵌套标题链前缀，实测 ${JSON.stringify(chunks[1].text.split('\n')[0])}`);
    assert(chunks[1].heading === '安装', `5d-4. heading=标题链尾，实测 ${chunks[1].heading}`);
    assert(chunks[2].text.startsWith('「使用指南 › 使用」\n') && chunks[2].text.includes('使用内容说明。'), `5d-5. 二级标题归属正确，实测 ${chunks[2].heading}`);
    assert(chunks.every((c, i) => c.idx === i), '5d-6. idx 全文顺序编号');
  }

  // 5e. 首个标题前的内容归文档标题名下
  {
    const chunks = chunkMarkdown('开篇引言，没有标题。\n\n# 正文\n内容。', 'Wiki手册');
    assert(chunks.length === 2, `5e-1. 引言与正文各一块，实测 ${chunks.length}`);
    assert(chunks[0].text.startsWith('「Wiki手册」\n') && chunks[0].heading === 'Wiki手册', `5e-2. 无标题链时用文档标题兜底，实测 ${chunks[0].heading}`);
  }

  // 5f. 长节装包：两段各 300 字 → 超 500 上限切成两块，每块 ≤ 500 + 前缀
  {
    const p300 = (tag: string) => Array.from({ length: 300 }, (_, i) => (i % 50 === 0 ? tag : '字')).join('');
    const md = `# 长节\n\n${p300('甲')}\n\n${p300('乙')}`;
    const chunks = chunkMarkdown(md, 'T');
    assert(chunks.length === 2, `5f-1. 601 字超上限切两块，实测 ${chunks.length}`);
    assert(chunks[0].text.includes('甲') && !chunks[0].text.includes('乙') && chunks[1].text.includes('乙'), '5f-2. 按段落边界分包不拆段');
    for (const c of chunks) {
      assert(c.text.length <= WIKI_CHUNK_MAX_CHARS + `「长节」\n`.length, `5f-3. 块长 ≤ 上限+前缀，实测 ${c.text.length}`);
    }
  }

  // 5g. 单段 1200 字（句号每 100 字）→ 句子切分，每块 ≤ 上限且不丢字
  {
    const long = Array.from({ length: 12 }, (_, i) => `${i}号句子` + '字'.repeat(95) + '。').join('');
    const md = `# 长段\n\n${long}`;
    const chunks = chunkMarkdown(md, 'T');
    assert(chunks.length >= 3, `5g-1. 1200 字切 ≥3 块，实测 ${chunks.length}`);
    const body = chunks.map(c => c.text.replace(/^「[^」]*」\n/, '')).join('');
    assert(body === long, '5g-2. 句子切分不丢字');
    for (const c of chunks) {
      assert(c.text.replace(/^「[^」]*」\n/, '').length <= WIKI_CHUNK_MAX_CHARS, `5g-3. 每块正文 ≤ ${WIKI_CHUNK_MAX_CHARS}，实测 ${c.text.replace(/^「[^」]*」\n/, '').length}`);
    }
  }

  // 5h. 单句无标点超上限 → 硬切兜底
  {
    const noPunct = '长'.repeat(1200);
    const chunks = chunkMarkdown(`# 硬切\n\n${noPunct}`, 'T');
    assert(chunks.length === 3, `5h-1. 1200 字无标点硬切 3 块（500/500/200），实测 ${chunks.length}`);
    assert(chunks.map(c => c.text.replace(/^「[^」]*」\n/, '')).join('') === noPunct, '5h-2. 硬切不丢字');
  }

  // 5i. 空文档 / 空白标题节 → 无块
  {
    assert(chunkMarkdown('', 'T').length === 0, '5i-1. 空文档 0 块');
    assert(chunkMarkdown('   \n\n  ', 'T').length === 0, '5i-2. 纯空白 0 块');
    assert(chunkMarkdown('# 空节\n\n## 另一空节', 'T').length === 0, '5i-3. 无正文标题节 0 块');
  }

  // 5j. 无标题小文档 → 单块，前缀用文档标题
  {
    const chunks = chunkMarkdown('只有一个段落。', '小文档');
    assert(chunks.length === 1, `5j-1. 无标题单块，实测 ${chunks.length}`);
    assert(chunks[0].text === '「小文档」\n只有一个段落。' && chunks[0].idx === 0 && chunks[0].heading === '小文档', `5j-2. 前缀格式锁定，实测 ${JSON.stringify(chunks[0])}`);
  }

  // 5k. 代码围栏内的 '#' 行不是标题（shell/python 注释）——围栏感知回归
  {
    const md = [
      '# Shell 指南',
      '用法如下：',
      '',
      '```bash',
      '# 这是 shell 注释',
      'echo hi',
      '```',
      '收尾段落。',
    ].join('\n');
    const chunks = chunkMarkdown(md, 'T');
    assert(chunks.length === 1, `5k-1. 围栏内的注释行不切标题边界（单节单块），实测 ${chunks.length}`);
    assert(chunks[0].text.includes('# 这是 shell 注释'), `5k-2. 注释行原文保留在 chunk text，实测 ${JSON.stringify(chunks[0].text)}`);
    assert(chunks[0].text.includes('```bash') && chunks[0].text.includes('echo hi'), '5k-3. 围栏标记与代码行完整保留');
    assert(chunks[0].heading === 'Shell 指南', `5k-4. heading 不含注释内容，实测 ${chunks[0].heading}`);
    assert(!chunks[0].text.includes('› 这是 shell 注释」'), '5k-5. 标题链未被注释污染');
  }

  // 5l. 波浪围栏内的反引号行不闭合围栏（围栏类型感知）；围栏内的 '##' 行也不是标题
  {
    const md = [
      '# 混合围栏',
      '~~~text',
      '```',
      '## 围栏里的井号行',
      '```',
      '~~~',
      '围栏后的正文。',
    ].join('\n');
    const chunks = chunkMarkdown(md, 'T');
    assert(chunks.length === 1, `5l-1. 波浪围栏未被内部反引号行提前闭合，实测 ${chunks.length}`);
    assert(chunks[0].text.includes('## 围栏里的井号行'), '5l-2. 围栏内井号行原文保留');
    assert(chunks[0].heading === '混合围栏', `5l-3. heading 正确，实测 ${chunks[0].heading}`);
    assert(chunks[0].text.includes('围栏后的正文。'), '5l-4. 闭合围栏后的正文同节保留');
  }

  // 5m. 未闭合围栏安全降级：其后所有 '#' 行都不判标题、不丢行
  {
    const md = '# 未闭合\n\n```bash\n# 注释 A\n## 注释 B\n没有闭合标记';
    const chunks = chunkMarkdown(md, 'T');
    assert(chunks.length === 1, `5m-1. 未闭合围栏不误判后续标题，实测 ${chunks.length}`);
    assert(chunks[0].text.includes('# 注释 A') && chunks[0].text.includes('## 注释 B'), '5m-2. 围栏内井号行全部保留');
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

  // 12. 全量 → 全 skip → 单文档重拉 → 删除/改名，对齐 AC2/AC3 语义（含 delta chunkCount 断言）
  await testPerformWikiSyncE2E();

  // 13. 缩容剪枝（块数变少 → deletes 记旧段）+ delta 保留/消费语义
  await testShrinkPruneAndKeepDelta();

  // 14. 被杀于循环中 → 中途快照已落盘累积 delta（checkpoint 推进有 delta 兜底）
  await testCrashWritesMidLoopDelta();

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

/** 伪造飞书 API：tenant token + wiki 树 + docx blocks（blocksProvider 可控制文档正文，供缩容场景用） */
function installWikiFetchMock(levels: Map<string | undefined, any[]>, blocksProvider?: () => any) {
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  const json = (obj: any) => new Response(JSON.stringify(obj), { status: 200 });
  const defaultBlocks = () => ({
    items: [
      { block_id: 'root', block_type: 1, children: ['t1'] },
      { block_id: 't1', block_type: 2, text: { elements: [{ text_run: { content: '正文内容' } }] } },
    ],
    has_more: false,
  });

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
      // 每个 docx 都给同样的文档：page root + 一个 text 块（正文由 blocksProvider 决定）
      return json({ code: 0, data: blocksProvider ? blocksProvider() : defaultBlocks() });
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
  const readDelta = (): WikiVectorDeltaFile | null =>
    store.has('blog-data/wiki-vector-delta.json')
      ? JSON.parse(store.get('blog-data/wiki-vector-delta.json')!) as WikiVectorDeltaFile
      : null;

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

    // ── 向量 delta（R3）：全量轮落盘 upserts 含 chunkCount/path ──
    const delta1 = readDelta();
    assert(!!delta1 && delta1!.upserts.length === 2 && delta1!.deletes.length === 0, `12t. 全量后 delta upserts=2/deletes=0，实测 ${JSON.stringify(delta1)}`);
    const chunksHome = JSON.parse(store.get('blog-data/wiki/首页/chunks.json')!) as { chunks: WikiChunk[] };
    const homeUp = delta1!.upserts.find(u => u.nodeToken === 'home')!;
    assert(homeUp.chunkCount === chunksHome.chunks.length && chunksHome.chunks.length === 1, `12u. delta.chunkCount=chunks.json 块数=1，实测 ${homeUp.chunkCount}`);
    assert(chunksHome.chunks[0].text.startsWith('「首页」\n正文内容'), `12v. chunk 前缀「首页」，实测 ${JSON.stringify(chunksHome.chunks[0].text)}`);
    assert(chunksHome.chunks[0].heading === '首页' && chunksHome.chunks[0].idx === 0, '12w. chunk heading=节标题/idx=0');
    const aUp = delta1!.upserts.find(u => u.nodeToken === 'doc-a')!;
    assert(aUp.slug === '文档a' && aUp.path.join('›') === '首页', `12x. delta upsert 含 slug+path，实测 ${aUp.slug}/${aUp.path.join('›')}`);
    const metaHome = JSON.parse(store.get('blog-data/wiki/首页/meta.json')!) as WikiNodeMeta;
    assert(metaHome.chunkCount === 1, `12y. meta.json 带 chunkCount，实测 ${metaHome.chunkCount}`);
    assert(home1.chunkCount === 1, '12z-0. wiki.json 条目带 chunkCount');

    // 第二轮无变更：全部 [skip]，无正文重写；delta 未消费则保留（逐字节不变）
    const deltaRawBefore2 = store.get('blog-data/wiki-vector-delta.json');
    puts.length = 0;
    const r2res = await performWikiSync(env, false, []);
    assert(r2res.synced === 0 && r2res.skipped === 2, `12j. 二轮全 skip，实际 ${JSON.stringify(r2res)}`);
    assert(!puts.some(k => k.endsWith('content.md')), '12k. 二轮无 content.md 重写');
    assert(store.get('blog-data/wiki-vector-delta.json') === deltaRawBefore2, '12z. 无变更轮保留未消费 delta（不被覆盖）');

    // 第三轮：编辑一篇 → 仅该篇重拉，检查点推进到本轮观测值；delta 覆盖为仅该篇
    const homeItem = levels.get(undefined)!.find(i => i.node_token === 'home');
    homeItem.obj_edit_time = '5000';
    const r3 = await performWikiSync(env, false, []);
    assert(r3.synced === 1 && r3.skipped === 1, `12l. 仅变更篇重拉，实际 ${JSON.stringify(r3)}`);
    const home3 = readIndex().nodes.find(n => n.nodeToken === 'home')!;
    assert(home3.checkpoint === iso(5000), `12m. 检查点推进=${iso(5000)}，实测 ${home3.checkpoint}`);
    const delta3 = readDelta();
    assert(delta3!.upserts.length === 1 && delta3!.upserts[0].nodeToken === 'home' && delta3!.upserts[0].chunkCount === 1, `12z2. delta 覆盖为仅变更篇，实测 ${JSON.stringify(delta3)}`);
    assert(delta3!.generatedAt !== delta1!.generatedAt, '12z3. delta generatedAt 已更新（新轮覆盖）');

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
    const delta4 = readDelta();
    const delA = delta4!.deletes.find(d => d.nodeToken === 'doc-a')!;
    assert(!!delA && delA.chunkCount === 1, `12z4. 删除条目带缓存 chunkCount=1（worker 生成待删向量 id 段），实测 ${JSON.stringify(delta4!.deletes)}`);
    assert(delta4!.upserts.some(u => u.nodeToken === 'home'), '12z5. 改名重拉篇进 delta upserts');

    // 第五轮：FEISHU_WIKI_SPACE_ID 空白 → 开关语义直接跳过
    const r5 = await performWikiSync({ ...env, FEISHU_WIKI_SPACE_ID: '  ' }, false, []);
    assert(r5.nodeCount === 0 && r5.synced === 0, `12s. 空白 space id 跳过，实际 ${JSON.stringify(r5)}`);
  } finally {
    mock.restore();
  }
}

// ─── 缩容剪枝 + delta 保留语义 ───

/** 重拉后块数变少 → deletes 记入旧块数（剪枝）；无变更轮保留 delta；消费后无变更轮不产生 delta */
async function testShrinkPruneAndKeepDelta() {
  // 长正文：12 句 × ~100 字 ≈ 1200 字 → 3 块；短正文：1 块
  const longBody = (): string =>
    Array.from({ length: 12 }, (_, i) => `${i}号句子` + '字'.repeat(95) + '。').join('');
  let docBody = longBody();
  const blocksProvider = () => ({
    items: [
      { block_id: 'root', block_type: 1, children: ['t1'] },
      { block_id: 't1', block_type: 2, text: { elements: [{ text_run: { content: docBody } }] } },
    ],
    has_more: false,
  });

  const levels = new Map<string | undefined, any[]>([
    [undefined, [
      { node_token: 'doc', obj_token: 'obj-doc', obj_type: 'docx', title: '长文档', parent_node_token: '', has_child: false, obj_edit_time: '1000', obj_create_time: '900', node_type: 'origin' },
    ]],
  ]);

  const { store, r2 } = mockR2();
  const mock = installWikiFetchMock(levels, blocksProvider);
  const env: WikiSyncEnv = {
    R2: r2,
    FEISHU_APP_ID: 'app',
    FEISHU_APP_SECRET: 'secret',
    FEISHU_FOLDER_TOKEN: 'unused',
    R2_BASE_PATH: 'blog-data',
    R2_PUBLIC_URL: 'https://cdn.test',
    FEISHU_WIKI_SPACE_ID: SPACE_ID,
  };
  const readDelta = (): WikiVectorDeltaFile | null =>
    store.has('blog-data/wiki-vector-delta.json')
      ? JSON.parse(store.get('blog-data/wiki-vector-delta.json')!) as WikiVectorDeltaFile
      : null;

  try {
    // A 轮全量：长正文 → 3 块，delta upserts chunkCount=3
    await performWikiSync(env, true, []);
    const deltaA = readDelta();
    assert(deltaA!.upserts.length === 1 && deltaA!.upserts[0].chunkCount === 3, `13a. 长正文 3 块（1200 字/500 上限），实测 ${JSON.stringify(deltaA!.upserts)}`);
    const chunks = JSON.parse(store.get('blog-data/wiki/长文档/chunks.json')!) as { chunks: WikiChunk[] };
    assert(chunks.chunks.length === 3 && chunks.chunks.every(c => c.text.startsWith('「长文档」\n')), `13b. 长正文分块且前缀一致，实测 ${chunks.chunks.length}`);

    // B 轮无变更：delta 保留（generatedAt 不变）
    const rawB = store.get('blog-data/wiki-vector-delta.json');
    await performWikiSync(env, false, []);
    assert(store.get('blog-data/wiki-vector-delta.json') === rawB, '13c. 无变更轮保留未消费 delta');

    // C 轮缩容：正文改短 + obj_edit_time 推进 → upserts chunkCount=1，deletes 剪枝旧 3 段
    docBody = '短内容。';
    levels.get(undefined)![0].obj_edit_time = '2000';
    await performWikiSync(env, false, []);
    const deltaC = readDelta();
    assert(deltaC!.upserts.length === 1 && deltaC!.upserts[0].chunkCount === 1, `13d. 缩容后 upserts chunkCount=1，实测 ${JSON.stringify(deltaC!.upserts)}`);
    assert(deltaC!.deletes.length === 1 && deltaC!.deletes[0].nodeToken === 'doc' && deltaC!.deletes[0].chunkCount === 3, `13e. 缩容剪枝：deletes 记旧块数 3，实测 ${JSON.stringify(deltaC!.deletes)}`);

    // D 轮：模拟 worker 消费（删 delta 文件）后无变更 → 不产生新 delta
    store.delete('blog-data/wiki-vector-delta.json');
    await performWikiSync(env, false, []);
    assert(!store.has('blog-data/wiki-vector-delta.json'), '13f. delta 已消费且本轮无变更 → 不落 delta');
  } finally {
    mock.restore();
  }
}

// ─── 中断恢复：被杀于循环中时，中途快照必须已落盘累积 delta ───

/**
 * 12 个待同步 docx；模拟 job 超时被杀于「10 节点快照之后、末尾完整写之前」
 * （完整写 wiki.json 第 2 次写入时抛错退出）。断言：
 * - delta 文件已含前 10 个节点的 upserts（chunkCount 与快照一致）
 * - wiki.json 快照推进到 10 节点且 checkpoint 已更新（与 delta 同步落盘，
 *   下轮 skip 前向量更新已有 delta 兜底——feishu-sync-incremental 同级事故回归）
 */
async function testCrashWritesMidLoopDelta() {
  const levels = new Map<string | undefined, any[]>([
    [undefined, Array.from({ length: 12 }, (_, i) => ({
      node_token: `n${i}`,
      obj_token: `obj-${i}`,
      obj_type: 'docx',
      title: `文档${i}`,
      parent_node_token: '',
      has_child: false,
      obj_edit_time: String(1000 + i),
      obj_create_time: '900',
      node_type: 'origin',
    }))],
  ]);

  const { store, r2 } = mockR2();
  // 中途快照的 wiki.json 写入是 wiki.json 的第 1 次写入（delta 先于它落盘）：
  // 模拟被杀于「delta 已落盘、checkpoint 未推进」的窗口——失败模式必须是下轮重拉自愈
  let wikiJsonPuts = 0;
  const origPut = r2.put.bind(r2);
  (r2 as any).put = async (key: string, value: any) => {
    if (key === 'blog-data/wiki.json') {
      wikiJsonPuts++;
      if (wikiJsonPuts === 1) throw new Error('simulated job timeout kill');
    }
    return origPut(key, value);
  };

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

  try {
    let crashed = false;
    try {
      await performWikiSync(env, true, []);
    } catch {
      crashed = true;
    }
    assert(crashed, '14a. 模拟完整写被杀 → performWikiSync 抛错退出');

    const delta = JSON.parse(store.get('blog-data/wiki-vector-delta.json')!) as WikiVectorDeltaFile;
    assert(delta.upserts.length === 10, `14b. 被杀时 delta 已含前 10 节点 upserts，实测 ${delta.upserts.length}`);
    assert(
      JSON.stringify(delta.upserts.map(u => u.nodeToken)) === JSON.stringify(['n0', 'n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8', 'n9']),
      `14c. upserts 恰为前 10 个节点，实测 ${JSON.stringify(delta.upserts.map(u => u.nodeToken))}`,
    );
    assert(delta.upserts.every(u => u.chunkCount === 1), '14d. 每条 upsert 带 chunkCount');

    // 新顺序（delta 先、wiki.json 后）的失败模式：checkpoint 未推进 + delta 已落盘
    // → 下轮这些节点重判变更重拉并覆盖 delta，自动收敛（而非向量更新永久丢失）
    const wikiJsonOnDisk = store.get('blog-data/wiki.json');
    assert(wikiJsonOnDisk === undefined, `14e. wiki.json 未推进（checkpoint 保持旧值），实测 ${wikiJsonOnDisk ? '已有内容' : 'undefined'}`);
    assert(
      delta.generatedAt !== undefined && delta.upserts.length > 0,
      '14f. delta 在盘中可被下轮 worker /wiki/reindex 消费（自愈入口）',
    );

    const chunksOfN0 = JSON.parse(store.get('blog-data/wiki/文档0/chunks.json')!) as { chunks: { idx: number }[] };
    assert(
      chunksOfN0.chunks.length === delta.upserts.find(u => u.nodeToken === 'n0')?.chunkCount,
      `14g. delta chunkCount 与磁盘 chunks.json 一致，实测 chunks=${chunksOfN0.chunks.length}`,
    );
  } finally {
    mock.restore();
  }
}

main();
