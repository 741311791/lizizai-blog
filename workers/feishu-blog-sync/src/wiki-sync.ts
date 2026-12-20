/**
 * 飞书知识库（Wiki）→ R2 同步
 *
 * 架构：全树拉取（parent_node_token 深度优先、顺序执行，无并发轰炸）→ 增量判断
 * → 树上消失的 docx 先删 R2 目录 → 仅重拉变更 docx（blocks→Markdown 复用文章管线
 * converter）→ 写 wiki.json 索引。
 *
 * 与 sync.ts（文章管线）并列：独立文件、独立 R2 前缀（blog-data/wiki/）、独立索引
 * （wiki.json），articles 管线零感知。增量契约遵循
 * .trellis/spec/workers/feishu-sync-incremental.md：判断与写入同用本轮节点列表的
 * obj_edit_time（唯一列表口径，结构上无第二种口径）；wiki.json 每 10 个节点中途
 * 快照落盘（中断恢复，对齐 performSync 行为）。
 *
 * 向量化分工（R3）：本文件在 Actions 侧负责分块（chunks.json）与变更清单落盘
 * （wiki-vector-delta.json）；embed 与 Vectorize 由 worker 消费 delta 完成
 * （worker 侧见 src/wiki-vector.ts）。
 */

import { FeishuClient, type WikiNode } from './feishu';
import { convertBlocksToMarkdown, type ImageInfo } from './converter';
import { isForcedTarget, type R2Bucket, type SyncEnv } from './sync';

// ─── 类型定义 ───

/** wiki.json 条目（design.md §2 数据契约） */
export interface WikiNodeMeta {
  nodeToken: string;   // 主键
  objToken: string;    // docx 文档 token（拉 blocks 用）
  objType: string;     // 'docx' 才有正文；其余仅导航
  title: string;
  slug: string;        // slugify(title)，冲突 -2/-3 后缀，落盘后不变更（URL 稳定）；非 docx 为空串
  path: string[];      // 祖先 title 链（面包屑/导航树）
  hasChild: boolean;
  objEditTime: string; // ISO，本轮节点列表观测到的编辑时间
  checkpoint: string;  // 上次同步时的 objEditTime（增量高水位）
  chunkCount?: number; // 正文分块数（Phase 2 向量化；Phase 1 旧索引条目可能缺失，读侧须 `|| 0` 兜底）
}

/** blog-data/wiki.json 顶层结构 */
export interface WikiIndex {
  spaceId: string;
  syncedAt: string;
  nodes: WikiNodeMeta[];
}

export type WikiSyncEnv = SyncEnv & { FEISHU_WIKI_SPACE_ID?: string };

export interface WikiSyncResult {
  nodeCount: number; // 本轮索引中的节点总数（含导航节点）
  synced: number;    // 实际重拉正文的 docx 数
  skipped: number;   // 增量跳过的 docx 数
  deleted: number;   // 清理的已删除 docx 数
}

/** 本轮变更清单（performWikiSync 末尾转写为 wiki-vector-delta.json 供 worker reindex 消费） */
export interface WikiDelta {
  upserts: Array<WikiNode & { path: string[]; chunkCount?: number }>; // 需重拉正文的 docx（chunkCount 在同步成功后回填，失败即 undefined）
  unchanged: Array<WikiNode & { path: string[] }>; // 未变更 docx + 仅导航节点
  deletes: Array<{ nodeToken: string; slug: string; title: string }>; // 树上消失的 docx（待删 R2 目录）
}

/** wiki-vector-delta.json 文件契约（worker 侧消费逻辑见 src/wiki-vector.ts） */
export interface WikiVectorDeltaFile {
  generatedAt: string;
  upserts: Array<{ nodeToken: string; slug: string; title: string; chunkCount: number; path: string[] }>;
  deletes: Array<{ nodeToken: string; slug: string; title: string; chunkCount: number }>;
}

// ─── 工具函数 ───

/**
 * slug 化：与 sync.ts 私有 slugify 同规则（小写、保留字母数字与中文、其余折叠为 -）。
 * wiki-sync 自带实现，不依赖 sync.ts 私有函数
 */
export function slugifyWiki(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * 飞书 wiki v2 obj_edit_time/obj_create_time 是【秒级】时间戳字符串（实测 1775987351 =
 * 2026-04-12T17:49Z），与 drive 文件 modified_time 同单位。→ ISO（缺失/非法 → epoch 0）
 */
export function msToIso(sec: string | undefined): string {
  const n = parseInt(sec || '0');
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : new Date(0).toISOString();
}

function isoToMs(iso: string): number {
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : 0;
}

/** 按魔数判定图片真实类型（飞书文件名扩展名可能不可信，与 syncDocument 同规则） */
function detectImageType(bytes: Uint8Array): { ext: string; contentType: string } {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { ext: 'png', contentType: 'image/png' };
  }
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    return { ext: 'webp', contentType: 'image/webp' };
  }
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return { ext: 'gif', contentType: 'image/gif' };
  }
  return { ext: 'jpg', contentType: 'image/jpeg' };
}

/** 列出前缀下所有对象 key（cursor 翻页到底，删除目录用） */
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

/** 加载已有 wiki.json（读取失败按空索引重建，对齐 loadExistingIndex 行为） */
async function loadWikiIndex(r2: R2Bucket, r2BasePath: string): Promise<WikiIndex | null> {
  try {
    const obj = await r2.get(`${r2BasePath}/wiki.json`);
    if (!obj) return null;
    return JSON.parse(new TextDecoder().decode(await obj.arrayBuffer())) as WikiIndex;
  } catch {
    return null;
  }
}

// ─── slug 分配 ───

/**
 * 按节点顺序分配 slug：已同步过的节点沿用旧 slug（改名不改 slug，URL 稳定）；
 * 新节点取 slugify(title)，与已占用（本轮沿用 + 先分配）冲突时依次加 -2/-3 后缀。
 * 老节点若已从树上消失则释放其 slug，可被新节点复用（其 R2 目录本轮一并删除）。
 * 纯函数，便于单元测试
 */
export function assignSlugs(
  items: Array<{ nodeToken: string; title: string }>,
  existing: Map<string, WikiNodeMeta>,
): Map<string, string> {
  const result = new Map<string, string>();
  const occupied = new Set<string>();

  // 第一遍：老节点沿用旧 slug，占住坑位
  for (const item of items) {
    const cached = existing.get(item.nodeToken);
    if (cached?.slug) {
      result.set(item.nodeToken, cached.slug);
      occupied.add(cached.slug);
    }
  }

  // 第二遍：新节点分配，冲突时 -2/-3 后缀
  for (const item of items) {
    if (result.has(item.nodeToken)) continue;
    const base = slugifyWiki(item.title) || 'untitled';
    let slug = base;
    let n = 2;
    while (occupied.has(slug)) {
      slug = `${base}-${n}`;
      n++;
    }
    occupied.add(slug);
    result.set(item.nodeToken, slug);
  }

  return result;
}

// ─── 正文分块（R3，纯函数） ───

/** chunks.json 条目：worker reindex 的 embed 输入与向量 metadata 来源 */
export interface WikiChunk {
  idx: number;     // 全文顺序编号（向量 id 后缀 {nodeToken}#{idx}）
  text: string;    // 「标题链」前缀 + 正文（embed 输入）
  heading: string; // 所属节标题（标题链尾，无标题链时为文档标题）
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
/** 代码围栏标记（CommonMark：≤3 空格缩进 + ≥3 个 ` 或 ~，可带信息串） */
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;

/** 单块正文目标上限（字符串 length 口径，一个汉字即一个字符） */
export const WIKI_CHUNK_MAX_CHARS = 500;

/**
 * Markdown 分块：标题边界优先（代码围栏内的 `#` 行不是标题——跟踪 ```/~~~ 围栏
 * 开合，同类等长以上才闭合）→ 节内按空行分段、贪心装包 ≤maxChars → 超长段落按
 * 句子边界（。！？；!?;）再切，单句仍超限按 maxChars 硬切。每块文本前缀
 * 「{标题链}」（祖先节标题 › 当前节标题，" › " 连接）；首个标题前的内容与无标题
 * 文档归文档标题名下。标题边界优先于目标字数——小节不跨标题合并。纯函数，便于单元测试
 */
export function chunkMarkdown(markdown: string, docTitle: string, maxChars = WIKI_CHUNK_MAX_CHARS): WikiChunk[] {
  interface Section { chain: string[]; lines: string[] }
  const sections: Section[] = [];
  const stack: Array<{ level: number; title: string }> = [];
  let current: Section = { chain: [docTitle || ''], lines: [] };
  let fenceChar = ''; // 当前代码围栏字符（'' = 不在围栏内）
  let fenceLen = 0;

  for (const line of (markdown || '').split(/\r?\n/)) {
    const fm = FENCE_RE.exec(line);
    if (fenceChar) {
      // 围栏内：仅同类、等长以上且无尾随内容（CommonMark 闭合规则）的标记才闭合；
      // 其余行一律归入当前节正文，不进标题判断（shell/python 注释的 # 不是标题）
      if (fm && fm[1][0] === fenceChar && fm[1].length >= fenceLen && fm[2].trim() === '') {
        fenceChar = '';
      }
      current.lines.push(line);
      continue;
    }
    if (fm) {
      // 开栏行（含信息串如 ```bash）：归正文并记录围栏类型
      fenceChar = fm[1][0];
      fenceLen = fm[1].length;
      current.lines.push(line);
      continue;
    }
    const m = HEADING_RE.exec(line);
    if (m) {
      if (current.lines.some(l => l.trim())) sections.push(current);
      const level = m[1].length;
      while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, title: m[2].trim() });
      current = { chain: stack.map(s => s.title), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.some(l => l.trim())) sections.push(current);

  const chunks: WikiChunk[] = [];
  for (const section of sections) {
    const blocks = packParagraphs(splitParagraphs(section.lines), maxChars);
    const prefix = `「${section.chain.join(' › ')}」\n`;
    for (const block of blocks) {
      chunks.push({
        idx: chunks.length,
        text: prefix + block,
        heading: section.chain[section.chain.length - 1],
      });
    }
  }
  return chunks;
}

/** 行数组 → 非空段落（空行分隔；段落内保留换行并 trim） */
function splitParagraphs(lines: string[]): string[] {
  const out: string[] = [];
  let buf: string[] = [];
  const flush = () => {
    if (buf.length > 0) {
      const text = buf.join('\n').trim();
      if (text) out.push(text);
      buf = [];
    }
  };
  for (const line of lines) {
    if (line.trim() === '') flush();
    else buf.push(line);
  }
  flush();
  return out;
}

/** 段落贪心装包 ≤maxChars（换行计 1 字符）；单段超限先落盘当前缓冲再按句子切 */
function packParagraphs(paragraphs: string[], maxChars: number): string[] {
  const blocks: string[] = [];
  let buf = '';
  for (const p of paragraphs) {
    if (p.length > maxChars) {
      if (buf) { blocks.push(buf); buf = ''; }
      blocks.push(...splitLongText(p, maxChars));
    } else if (buf && buf.length + 1 + p.length > maxChars) {
      blocks.push(buf);
      buf = p;
    } else {
      buf = buf ? `${buf}\n${p}` : p;
    }
  }
  if (buf) blocks.push(buf);
  return blocks;
}

/** 超长文本按句子边界贪心装包；单句仍超限按 maxChars 硬切（保证不丢字） */
function splitLongText(text: string, maxChars: number): string[] {
  const sentences = text.match(/[^。！？；!?;\n]+[。！？；!?;\n]?/g) ?? [text];
  const out: string[] = [];
  let buf = '';
  for (const s of sentences) {
    if (s.length > maxChars) {
      if (buf) { out.push(buf); buf = ''; }
      for (let i = 0; i < s.length; i += maxChars) out.push(s.slice(i, i + maxChars));
    } else if (buf && buf.length + s.length > maxChars) {
      out.push(buf);
      buf = s;
    } else {
      buf += s;
    }
  }
  if (buf) out.push(buf);
  return out;
}

// ─── 全树遍历 ───

/**
 * 拉取空间全树节点（深度优先、顺序执行）。
 * path 为祖先 title 链（不含自身）；节点列表是增量判断与写入的唯一口径来源。
 */
export async function collectWikiTree(
  client: FeishuClient,
  spaceId: string,
): Promise<Array<WikiNode & { path: string[]; objEditTimeIso: string }>> {
  const result: Array<WikiNode & { path: string[]; objEditTimeIso: string }> = [];

  async function walk(parentNodeToken: string | undefined, path: string[]): Promise<void> {
    const nodes = await client.listWikiNodes(spaceId, parentNodeToken);
    for (const node of nodes) {
      // 原始秒级字符串在此一次性转 ISO：下游（delta 比较、checkpoint 落盘）统一用 ISO，
      // 避免 new Date("1775987351") 这类非 ISO 数字串被 V8 解析成 NaN 的隐患
      result.push({ ...node, path, objEditTimeIso: msToIso(node.obj_edit_time) });
      if (node.has_child) {
        await walk(node.node_token, [...path, node.title]);
      }
    }
  }

  await walk(undefined, []);
  return result;
}

// ─── 增量判断（delta 计算） ───

/**
 * 计算本轮变更清单：
 * - deletes：树上消失的已缓存 docx 节点（其 R2 目录待删；非 docx 无产物，仅随索引消失）
 * - upserts：docx 且（forceSync / 标题命中 only 关键字 / 无缓存 / objEditTime > checkpoint）
 *
 * 口径契约：objEditTime 与 checkpoint 都来自"节点列表"这一唯一来源——checkpoint
 * 上轮由同一列表的 obj_edit_time 写入，本轮与之同源比对，无第二种口径
 * （feishu-sync-incremental.md 检查点口径教训在 wiki 场景的结构性保证）。
 * 纯函数，便于单元测试
 */
export function computeWikiDelta(
  tree: Array<WikiNode & { path: string[]; objEditTimeIso: string }>,
  existing: Map<string, WikiNodeMeta>,
  forceSync = false,
  only: string[] = [],
): WikiDelta {
  const presentTokens = new Set(tree.map(n => n.node_token));

  const deletes: WikiDelta['deletes'] = [];
  for (const cached of existing.values()) {
    if (cached.objType === 'docx' && cached.slug && !presentTokens.has(cached.nodeToken)) {
      deletes.push({ nodeToken: cached.nodeToken, slug: cached.slug, title: cached.title });
    }
  }

  const upserts: WikiDelta['upserts'] = [];
  const unchanged: WikiDelta['unchanged'] = [];
  for (const node of tree) {
    if (node.obj_type !== 'docx') {
      unchanged.push(node); // 非 docx 仅导航，无正文可拉
      continue;
    }
    const cached = existing.get(node.node_token);
    const forced = forceSync || isForcedTarget(node.title, only);
    const changed = !cached || isoToMs(node.objEditTimeIso) > isoToMs(cached.checkpoint);
    if (forced || changed) upserts.push(node);
    else unchanged.push(node);
  }

  return { upserts, unchanged, deletes };
}

// ─── 单节点正文同步 ───

/**
 * 拉取 docx blocks → Markdown → 落盘 content.md / chunks.json / meta.json / images/。
 * 转换与图片重试逻辑与文章管线（syncDocument）同构；目录前缀为 wiki/{slug}/。
 * 返回本轮写入的节点 meta（checkpoint = 本轮节点列表的 objEditTime，判断与写入同口径落盘；
 * chunkCount = 分块数，同步成功即有值——失败抛错不入索引）
 */
async function syncWikiDocument(
  client: FeishuClient,
  node: WikiNode & { path: string[] },
  slug: string,
  env: WikiSyncEnv,
  objEditTimeIso: string,
): Promise<WikiNodeMeta> {
  const blocks = await client.getDocumentBlocks(node.obj_token);
  const imageBaseUrl = `${env.R2_PUBLIC_URL}/${env.R2_BASE_PATH}/wiki/${slug}/images`;
  const { markdown, images } = convertBlocksToMarkdown(blocks, imageBaseUrl);

  // 图片下载：3 次重试 + 魔数判型（与 sync.ts syncDocument 同模式）
  const imageDir = `${env.R2_BASE_PATH}/wiki/${slug}/images`;
  const uploadedImages: ImageInfo[] = [];
  for (const img of images) {
    let uploaded: ImageInfo | null = null;
    for (let attempt = 1; attempt <= 3 && !uploaded; attempt++) {
      try {
        const imageData = await client.downloadImage(img.token);
        if (imageData.byteLength === 0) throw new Error('Empty image');

        const bytes = new Uint8Array(imageData);
        const type = detectImageType(bytes);
        const correctedFilename = img.filename.replace(/\.\w+$/, `.${type.ext}`);
        await env.R2.put(`${imageDir}/${correctedFilename}`, imageData, {
          httpMetadata: { contentType: type.contentType },
        });
        uploaded = { ...img, filename: correctedFilename };
        uploadedImages.push(uploaded);
      } catch (err) {
        console.error(`    图片下载失败 ${img.filename} (${attempt}/3):`, err);
        if (attempt < 3) await new Promise(r => setTimeout(r, 1000 * attempt));
      }
    }
    if (!uploaded) console.error(`    [FATAL] 图片 ${img.filename} 全部重试失败`);
  }

  // 已上传图片的扩展名修正回写 Markdown；失败的图片替换为占位文案
  let finalMarkdown = markdown;
  const uploadedMap = new Map(uploadedImages.map(img => [img.token, img]));
  for (const img of images) {
    const uploaded = uploadedMap.get(img.token);
    if (uploaded && uploaded.filename !== img.filename) {
      finalMarkdown = finalMarkdown.replaceAll(img.filename, uploaded.filename);
    }
  }
  const uploadedTokens = new Set(uploadedImages.map(img => img.token));
  for (const img of images) {
    if (!uploadedTokens.has(img.token)) {
      finalMarkdown = finalMarkdown.replace(
        new RegExp(`!\\[${img.filename.replace('.', '\\.')}\\]\\([^)]+\\)`, 'g'),
        `*[图片加载失败: ${img.filename}]*`,
      );
    }
  }

  const dir = `${env.R2_BASE_PATH}/wiki/${slug}`;
  await env.R2.put(`${dir}/content.md`, finalMarkdown, {
    httpMetadata: { contentType: 'text/markdown' },
  });

  // 分块落盘（R3）：chunks.json 供 worker reindex 读出 embed；块数记入 meta/索引供对账与删除
  const chunks = chunkMarkdown(finalMarkdown, node.title);
  await env.R2.put(`${dir}/chunks.json`, JSON.stringify({ chunks }, null, 2), {
    httpMetadata: { contentType: 'application/json' },
  });

  const meta: WikiNodeMeta = {
    nodeToken: node.node_token,
    objToken: node.obj_token,
    objType: node.obj_type,
    title: node.title,
    slug,
    path: node.path,
    hasChild: node.has_child,
    objEditTime: objEditTimeIso,
    checkpoint: objEditTimeIso, // 与判断同口径：checkpoint 记本轮列表观测值
    chunkCount: chunks.length,
  };

  // 单页 meta.json：wiki.json 条目超集（含 chunkCount）
  await env.R2.put(`${dir}/meta.json`, JSON.stringify({ ...meta, syncedAt: new Date().toISOString() }, null, 2), {
    httpMetadata: { contentType: 'application/json' },
  });

  console.log(`  Done: ${slug}`);
  return meta;
}

// ─── 主流程 ───

/**
 * 执行 Wiki 同步：全树拉取 → delta → 删除清理 → 变更 docx 重拉 → 写索引。
 * 默认增量，forceSync=true 全量；only 非空时标题命中关键字的 docx 跳过增量判断。
 * FEISHU_WIKI_SPACE_ID 为空/空白时直接跳过（上线开关语义）
 */
export async function performWikiSync(env: WikiSyncEnv, forceSync = false, only: string[] = []): Promise<WikiSyncResult> {
  const spaceId = (env.FEISHU_WIKI_SPACE_ID || '').trim();
  if (!spaceId) {
    console.log('[wiki-sync] FEISHU_WIKI_SPACE_ID 未配置，跳过 wiki 同步');
    return { nodeCount: 0, synced: 0, skipped: 0, deleted: 0 };
  }

  const client = new FeishuClient(env.FEISHU_APP_ID, env.FEISHU_APP_SECRET);
  console.log(`[wiki-sync] 开始${forceSync ? '全量' : '增量'}同步: 空间 ${spaceId} (${new Date().toISOString()})`);

  // 1. 拉全树（顺序 DFS，唯一列表口径）
  const tree = await collectWikiTree(client, spaceId);
  console.log(`[wiki-sync] 树节点 ${tree.length} 个 (docx: ${tree.filter(n => n.obj_type === 'docx').length})`);

  // 2. 加载已有索引（读取失败按空索引重建；空间 ID 变化视为新空间，不执行删除）
  const existingIndex = await loadWikiIndex(env.R2, env.R2_BASE_PATH);
  let existingMap = new Map<string, WikiNodeMeta>();
  if (existingIndex) {
    if (existingIndex.spaceId && existingIndex.spaceId !== spaceId) {
      console.warn(`[wiki-sync] 已有索引属于其他空间 (${existingIndex.spaceId})，按空索引重建（本轮不删除）`);
    } else {
      existingMap = new Map(existingIndex.nodes.map(n => [n.nodeToken, n]));
    }
  }
  console.log(`[wiki-sync] 已缓存 ${existingMap.size} 个节点`);

  // 3. slug 分配（nodeToken 维度持久化，改名不改 slug）
  const slugMap = assignSlugs(
    tree.filter(n => n.obj_type === 'docx').map(n => ({ nodeToken: n.node_token, title: n.title })),
    existingMap,
  );

  // 4. delta 计算
  const delta = computeWikiDelta(tree, existingMap, forceSync, only);
  const upsertTokens = new Set(delta.upserts.map(n => n.node_token));
  const deltaUpsertMap = new Map(delta.upserts.map(u => [u.node_token, u])); // 同步成功后回填 chunkCount
  console.log(`[wiki-sync] 需同步 ${delta.upserts.length}, 未变更 ${delta.unchanged.length}, 待删除 ${delta.deletes.length}`);

  // 5. 先删后写：树上消失的 docx 先清 R2 目录（list 前缀逐个 delete）。
  //    放在正文同步之前，避免新节点复用同 slug 时目录被本轮删除误伤
  let deleted = 0;
  for (const d of delta.deletes) {
    try {
      const keys = await listAllKeys(env.R2, `${env.R2_BASE_PATH}/wiki/${d.slug}/`);
      for (const key of keys) await env.R2.delete(key);
      deleted++;
      console.log(`  已删除: ${d.title} (${d.slug}, ${keys.length} 个对象)`);
    } catch (err) {
      console.error(`[wiki-sync] 删除失败 ${d.slug}:`, err);
    }
  }

  // ─── 向量 delta 装配（中途快照与末尾完整写共用；定义在循环前以便快照调用） ───
  const deltaKey = `${env.R2_BASE_PATH}/wiki-vector-delta.json`;
  const cachedChunkCount = (token: string): number => existingMap.get(token)?.chunkCount ?? 0;
  // 同步成功（chunkCount 已回填）的 upsert 条目；失败节点无 chunks.json，不入 delta
  const deltaUpsertsNow = (): WikiVectorDeltaFile['upserts'] =>
    delta.upserts
      .filter(u => u.chunkCount !== undefined)
      .map(u => ({
        nodeToken: u.node_token,
        slug: slugMap.get(u.node_token) || '',
        title: u.title,
        chunkCount: u.chunkCount!,
        path: u.path,
      }));
  // 树上消失的文档：按缓存块数生成待删向量 id 段（无缓存视为从未向量化 → 0 个 id）
  const structuralDeltaDeletes = (): WikiVectorDeltaFile['deletes'] =>
    delta.deletes.map(d => ({ ...d, chunkCount: cachedChunkCount(d.nodeToken) }));
  // 缩容剪枝：重拉后块数变少的文档，旧的高位 id 段成为孤儿向量，记入 deletes
  // （worker 先删后插：先清旧段再插新段，幂等重试收敛）。
  // 中途快照与末尾完整写共用：被杀于最后快照之后时剪枝条目已在盘中，AC4 不被破坏
  const pruneDeltaDeletes = (): WikiVectorDeltaFile['deletes'] =>
    delta.upserts
      .filter(u => u.chunkCount !== undefined && u.chunkCount < cachedChunkCount(u.node_token))
      .map(u => ({
        nodeToken: u.node_token,
        slug: slugMap.get(u.node_token) || '',
        title: u.title,
        chunkCount: existingMap.get(u.node_token)!.chunkCount!,
      }));
  // 旧 delta 是否未消费：中途快照与末尾完整写都会覆盖它，覆盖时日志提示（只读一次，循环外）
  const oldDelta = await env.R2.get(deltaKey);
  let deltaOverwriteWarned = false;
  const putDeltaFile = async (
    upserts: WikiVectorDeltaFile['upserts'],
    deletes: WikiVectorDeltaFile['deletes'],
    generatedAt: string,
  ): Promise<void> => {
    if (oldDelta && !deltaOverwriteWarned) {
      deltaOverwriteWarned = true;
      console.warn('[wiki-sync] 旧 wiki-vector-delta.json 未被 worker 消费，本轮将覆盖；旧 delta 中未被本轮包含的待处理条目将丢失（必要时 --force/--only 补拉）');
    }
    await env.R2.put(
      deltaKey,
      JSON.stringify({ generatedAt, upserts, deletes } satisfies WikiVectorDeltaFile, null, 2),
      { httpMetadata: { contentType: 'application/json' } },
    );
    console.log(`[wiki-sync] 向量 delta 落盘: upserts=${upserts.length}, deletes=${deletes.length}`);
  };

  // 6. 顺序处理每个节点，组装新索引
  const nodes: WikiNodeMeta[] = [];
  const startedAt = new Date().toISOString();
  let synced = 0, skipped = 0;

  for (const node of tree) {
    const objEditTime = node.objEditTimeIso;
    try {
      if (node.obj_type !== 'docx') {
        // 非 docx：仅进导航树，不拉正文
        nodes.push({
          nodeToken: node.node_token,
          objToken: node.obj_token,
          objType: node.obj_type,
          title: node.title,
          slug: '',
          path: node.path,
          hasChild: node.has_child,
          objEditTime,
          checkpoint: objEditTime,
        });
      } else if (!upsertTokens.has(node.node_token)) {
        // 未变更 docx：沿用 slug 与缓存 chunkCount，标题/path 取本轮树值，检查点推进到本轮观测值
        console.log(`  [skip] ${node.title} (未修改)`);
        nodes.push({
          nodeToken: node.node_token,
          objToken: node.obj_token,
          objType: node.obj_type,
          title: node.title,
          slug: slugMap.get(node.node_token)!,
          path: node.path,
          hasChild: node.has_child,
          objEditTime,
          checkpoint: objEditTime,
          chunkCount: existingMap.get(node.node_token)?.chunkCount,
        });
        skipped++;
      } else {
        // 变更 docx：重拉正文；chunkCount 回填进 delta（失败抛错 → chunkCount 缺失 → 不进 delta.upserts）
        console.log(`  同步: ${node.title}`);
        const syncedMeta = await syncWikiDocument(client, node, slugMap.get(node.node_token)!, env, objEditTime);
        const deltaEntry = deltaUpsertMap.get(node.node_token);
        if (deltaEntry) deltaEntry.chunkCount = syncedMeta.chunkCount;
        nodes.push(syncedMeta);
        synced++;
      }
    } catch (err) {
      // 单节点失败不阻塞；失败节点不入索引 → 下轮无 checkpoint 视为新增自动重拉
      console.error(`[wiki-sync] 处理失败 ${node.title}:`, err);
    }

    // 中断恢复：每 10 个节点中途快照（对齐 performSync 行为）。
    // delta 先于 wiki.json 落盘（顺序即恢复语义）：若被杀于两写之间，落盘状态为
    // 「checkpoint 旧 + delta 新」→ 下轮这些节点重判变更重拉并覆盖 delta，自动收敛；
    // 反序则会「checkpoint 新 + delta 缺」→ 已重拉文档的向量更新永久丢失
    // （feishu-sync-incremental.md 同级事故）。剪枝条目随 delta 一并落盘，
    // 被杀于最后快照之后也不会产生孤儿向量破坏 AC4
    if (nodes.length > 0 && nodes.length % 10 === 0) {
      const midUpserts = deltaUpsertsNow();
      const midDeletes: WikiVectorDeltaFile['deletes'] = [
        ...structuralDeltaDeletes(),
        ...pruneDeltaDeletes(),
      ];
      if (midUpserts.length > 0 || midDeletes.length > 0) {
        await putDeltaFile(midUpserts, midDeletes, startedAt);
      }
      await env.R2.put(
        `${env.R2_BASE_PATH}/wiki.json`,
        JSON.stringify({ spaceId, syncedAt: startedAt, nodes } satisfies WikiIndex, null, 2),
        { httpMetadata: { contentType: 'application/json' } },
      );
    }
  }

  // 7. 写完整索引
  await env.R2.put(
    `${env.R2_BASE_PATH}/wiki.json`,
    JSON.stringify({ spaceId, syncedAt: new Date().toISOString(), nodes } satisfies WikiIndex, null, 2),
    { httpMetadata: { contentType: 'application/json' } },
  );

  // 8. 向量 delta 完整落盘（R3，worker /wiki/reindex 消费）：含缩容剪枝条目。
  //    每轮覆盖（worker 消费成功后删除）；本轮无变更且旧 delta 未消费时保留旧文件。
  //    中途被杀时循环内快照已写入的累积 delta 保持原样，worker 仍可消费
  const deltaUpserts = deltaUpsertsNow();
  const deltaDeletes: WikiVectorDeltaFile['deletes'] = [
    ...structuralDeltaDeletes(),
    ...pruneDeltaDeletes(),
  ];

  if (deltaUpserts.length > 0 || deltaDeletes.length > 0) {
    await putDeltaFile(deltaUpserts, deltaDeletes, new Date().toISOString());
  } else if (oldDelta) {
    console.log('[wiki-sync] 本轮无变更，保留未消费的 wiki-vector-delta.json 待 worker /wiki/reindex 处理');
  }

  console.log(`[wiki-sync] 同步完成: ${nodes.length} 个节点 (同步: ${synced}, 跳过: ${skipped}, 删除: ${deleted})`);

  return { nodeCount: nodes.length, synced, skipped, deleted };
}
