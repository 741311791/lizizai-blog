/**
 * R2 存量 URL 主机名改写脚本（一次性迁移工具）
 *
 * 背景：同步器把绝对 URL 写进 R2 的 articles.json 与各文章 meta.json / content.md，
 * 增量同步不会重写未变化的文章，存量不会自愈。2026-12 旧基础设施域名到期失效后，
 * R2 自定义域换绑到主域子域，用本脚本做字符串替换（秒级），不走 force 全量同步。
 *
 * 用法（在 workers/feishu-blog-sync 下执行）：
 *   npx tsx src/rewrite-r2-host.ts            # dry-run（默认）：全程只读，只打印统计
 *   npx tsx src/rewrite-r2-host.ts --apply    # 写回内容有变化的文本对象，并落盘回滚清单
 *
 * 环境变量（命名与校验方式同 src/cli.ts）：
 *   必填：R2_ENDPOINT / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY
 *   可选：R2_BUCKET_NAME（默认 lizizai-blog）、R2_REGION（默认 auto）、R2_BASE_PATH（默认 blog-data）
 *
 * 行为：
 * - 按 REWRITE_RULES 的数组顺序依次替换 URL 前缀：后一条规则作用于前一条的输出。
 * - 只处理文本扩展名的对象（js / svg 这类文本资源也在内，只按扩展名判断，不看 ContentType）；
 *   图片、音频等其余对象不读、不写、不删，并在开头按扩展名列出，便于确认没有文本类型被当成二进制漏掉。
 * - 只替换内容发生变化的文本对象，写回时保留原对象的 ContentType / CacheControl / Metadata。
 * - 残留报告只统计、不修改，分两组：
 *     规则之外的旧域名主机名（如互动服务）→ 需人工评估；
 *     规则里的主机名以不符合前缀的形式残留（如 JSON 转义的斜杠、不带协议）→ 这些没有被替换。
 * - 单个对象读写失败不中断，结束后汇总；有失败时退出码 1。
 *   命中/替换数按内容计，不受写回成败影响（dry-run 与 apply 对同一份数据给出相同的数）。
 * - 回滚清单记录生效的规则，以及每个对象的总替换次数、各规则各自的次数、写前/写后字节数。
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  S3Client,
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';

// ─── 替换规则（迁移目标有变只改这里）───

interface RewriteRule {
  /** 规则名，写进回滚清单的按规则计数 */
  name: string;
  /** 旧 URL 前缀（旧基础设施域名已失效）。带结尾斜杠：只换主机名，路径布局不变 */
  from: string;
  /** 新 URL 前缀（R2 自定义域，主域子域） */
  to: string;
}

/**
 * 有序规则：后一条规则作用于前一条的输出。
 * 两个旧主机名提供的是同一个桶里、同一路径布局的对象，所以都指向同一个新前缀。
 */
const REWRITE_RULES: readonly RewriteRule[] = [
  // 旧 R2 自定义域
  { name: 'r2', from: 'https://lizizai-blog.lihehua.xyz/', to: 'https://cdn.lizizai.xyz/' },
  // 旧同步 Worker 的自定义域：早期同步把图片 URL 写在这个主机名下
  { name: 'sync-worker', from: 'https://feishu-blog-sync.lihehua.xyz/', to: 'https://cdn.lizizai.xyz/' },
];

/** 规则里的旧主机名（小写）。它们的完整前缀已被规则替换，不计入「规则之外」的残留 */
const RULE_OLD_HOSTS = new Set(REWRITE_RULES.map(rule => new URL(rule.from).hostname.toLowerCase()));

/**
 * 旧域名下残留的主机名：<host>.lihehua.xyz 或裸域 lihehua.xyz，大小写不敏感。
 * 结尾的否定前瞻排除 lihehua.xyz.example.com 这类更长的主机名。
 */
const OLD_DOMAIN_HOST_RE = /(?:[a-z0-9-]+\.)*lihehua\.xyz(?!\.?[a-z0-9-])/gi;

// ─── 扫描范围与执行参数 ───

/**
 * 只处理这些文本扩展名（大小写不敏感）。
 * json / md / html / css 是同步器写出的正文与索引；js / svg 是 slides 的 shared/ 与 HTML 文章附属资源里
 * 可能出现的文本文件（sync.ts 的 getContentType 有对应条目），同样可能写死绝对 URL。
 */
const TEXT_EXTENSIONS = new Set([
  '.json', '.md', '.html', '.css', '.js', '.svg',
  '.txt', '.xml', '.srt', '.vtt', '.webmanifest',
]);
/** ListObjectsV2 单页上限（S3 API 允许的最大值） */
const LIST_MAX_KEYS = 1000;
/** 并发数 */
const CONCURRENCY = 8;
/** 每扫描多少个文本对象打一行进度 */
const PROGRESS_EVERY = 200;
/** 残留主机名报告里每个主机名最多列出的示例 key 数 */
const RESIDUAL_SAMPLE_LIMIT = 5;
/** 回滚清单目录（相对本脚本的上一级，即 workers/feishu-blog-sync/.rewrite-manifests/，已 gitignore） */
const MANIFEST_DIR = path.resolve(__dirname, '../.rewrite-manifests');

interface Config {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  region: string;
  basePath: string;
}

interface ObjectResult {
  key: string;
  /** 总替换次数（各规则之和），0 表示未命中 */
  replacements: number;
  /** 各规则的替换次数，下标与 REWRITE_RULES 一致 */
  byRule: number[];
  bytesBefore: number;
  bytesAfter: number;
  /** 替换后文本里仍残留的旧域名主机名 → 出现次数 */
  residualHosts: Record<string, number>;
  /** 仅 apply 且写回成功时为 true */
  written: boolean;
}

interface Failure {
  key: string;
  error: string;
}

interface ManifestEntry {
  key: string;
  /** 总替换次数（各规则之和） */
  replacements: number;
  /** 规则名 → 替换次数。没有命中的规则也记 0，保证每条记录字段形状一致 */
  byRule: Record<string, number>;
  bytesBefore: number;
  bytesAfter: number;
}

interface Manifest {
  file: string;
  data: {
    generatedAt: string;
    bucket: string;
    prefix: string;
    /** 生效的规则，按应用顺序 */
    rules: RewriteRule[];
    objects: ManifestEntry[];
  };
}

interface ResidualAggregate {
  count: number;
  objects: number;
  samples: string[];
}

/** apply 模式下创建的回滚清单；放在模块级是为了中途致命退出时也能报出清单路径 */
let manifest: Manifest | null = null;

/** 校验环境变量并取值（命名与校验方式同 cli.ts），缺必填项时以退出码 1 结束 */
function loadConfig(): Config {
  const required = ['R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'];
  const missing = required.filter(k => !process.env[k]);
  if (missing.length > 0) {
    console.error(`缺少环境变量: ${missing.join(', ')}`);
    process.exit(1);
  }

  return {
    endpoint: process.env.R2_ENDPOINT!,
    accessKeyId: process.env.R2_ACCESS_KEY_ID!,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
    bucket: process.env.R2_BUCKET_NAME || 'lizizai-blog',
    region: process.env.R2_REGION || 'auto',
    basePath: process.env.R2_BASE_PATH || 'blog-data',
  };
}

function errMsg(err: unknown): string {
  // 脚本自己抛的通用 Error 不带 "Error: " 前缀；SDK 错误保留 name（如 AccessDenied）
  if (err instanceof Error) return err.name === 'Error' ? err.message : `${err.name}: ${err.message}`;
  return String(err);
}

/** 文件名里最后一个点之后的扩展名（小写、含点）；文件名没有扩展名时返回 null */
function extOfKey(key: string): string | null {
  const name = key.slice(key.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : null;
}

/** 按扩展名判断是否文本对象，大小写不敏感 */
function isTextKey(key: string): boolean {
  const ext = extOfKey(key);
  return ext !== null && TEXT_EXTENSIONS.has(ext);
}

/** 按扩展名计数，个数多的在前；没有扩展名的归到空串 */
function countByExtension(keys: string[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const key of keys) {
    const ext = extOfKey(key) ?? '';
    counts.set(ext, (counts.get(ext) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** 分页列出 <prefix>/ 下全部对象 key */
async function listAllKeys(s3: S3Client, bucket: string, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const resp = await s3.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      MaxKeys: LIST_MAX_KEYS,
      ContinuationToken: cursor,
    }));
    for (const obj of resp.Contents || []) {
      if (obj.Key) keys.push(obj.Key);
    }
    cursor = resp.IsTruncated ? resp.NextContinuationToken : undefined;
  } while (cursor);
  return keys;
}

/** 替换后文本里仍残留的旧域名主机名 → 出现次数（主机名统一小写） */
function countResidualHosts(text: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const m of text.matchAll(OLD_DOMAIN_HOST_RE)) {
    const host = m[0].toLowerCase();
    counts[host] = (counts[host] || 0) + 1;
  }
  return counts;
}

/** 清单先写临时文件再 rename，保证清单文件任何时刻都是完整 JSON */
function flushManifest(target: Manifest): void {
  const tmp = `${target.file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(target.data, null, 2));
  fs.renameSync(tmp, target.file);
}

/** apply 模式在任何写回之前先落一份空清单：清单目录不可写时在此失败，不会出现「已写回但无清单」 */
function createManifest(config: Config, prefix: string): Manifest {
  fs.mkdirSync(MANIFEST_DIR, { recursive: true });
  // 时间戳里的 : 和 . 换成 -，避免在部分文件系统上不合法
  const file = path.join(MANIFEST_DIR, `manifest-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  const created: Manifest = {
    file,
    data: {
      generatedAt: new Date().toISOString(),
      bucket: config.bucket,
      prefix,
      rules: REWRITE_RULES.map(rule => ({ name: rule.name, from: rule.from, to: rule.to })),
      objects: [],
    },
  };
  flushManifest(created);
  return created;
}

/** 清单里的按规则计数：规则名 → 次数，规则顺序同 REWRITE_RULES */
function toByRuleRecord(counts: number[]): Record<string, number> {
  const out: Record<string, number> = {};
  REWRITE_RULES.forEach((rule, i) => { out[rule.name] = counts[i]; });
  return out;
}

/**
 * 读取并改写单个对象。只有带清单（即 --apply）且确有替换时才写回，其余情况全程只读。
 * 写回带上 GetObject 响应里的 ContentType / CacheControl / Metadata：
 * PutObject 会整体替换对象元数据，不带会在写回后丢失。
 *
 * 读取失败时抛错（没有结果可报）。写回失败时不抛错，而是返回 error 并带上已读出的结果：
 * 命中与替换是内容属性，汇总里的命中/替换数不因写回失败而少计，由调用方另记为失败。
 */
async function processKey(
  s3: S3Client, bucket: string, key: string, manifest: Manifest | null,
): Promise<{ result: ObjectResult; error?: string }> {
  let resp;
  try {
    resp = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  } catch (err) {
    throw new Error(`读取失败: ${errMsg(err)}`);
  }
  if (!resp.Body) throw new Error('读取失败: GetObject 未返回响应体');

  const bytesBefore = await resp.Body.transformToByteArray();
  const before = Buffer.from(bytesBefore).toString('utf-8');
  // 解码再编码必须还原出原字节，否则不是合法 UTF-8 文本，写回会损坏内容 → 按失败处理
  if (!Buffer.from(before, 'utf-8').equals(bytesBefore)) {
    throw new Error('非 UTF-8 文本，已跳过（写回会损坏内容）');
  }

  // 按数组顺序依次应用规则：后一条规则作用于前一条的输出
  let after = before;
  const byRule: number[] = [];
  for (const rule of REWRITE_RULES) {
    const parts = after.split(rule.from);
    byRule.push(parts.length - 1);
    if (parts.length > 1) after = parts.join(rule.to);
  }
  const replacements = byRule.reduce((sum, n) => sum + n, 0);
  const result: ObjectResult = {
    key,
    replacements,
    byRule,
    bytesBefore: bytesBefore.byteLength,
    bytesAfter: Buffer.byteLength(after, 'utf-8'),
    residualHosts: countResidualHosts(after),
    written: false,
  };
  if (!manifest || replacements === 0) return { result };

  try {
    await s3.send(new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: Buffer.from(after, 'utf-8'),
      ContentType: resp.ContentType,
      CacheControl: resp.CacheControl,
      Metadata: resp.Metadata,
    }));
  } catch (err) {
    return { result, error: `写回失败: ${errMsg(err)}` };
  }
  result.written = true;

  // 每写回一个对象就把清单落盘：中途异常退出时，已写回的对象仍可按清单回滚
  manifest.data.objects.push({
    key,
    replacements,
    byRule: toByRuleRecord(byRule),
    bytesBefore: result.bytesBefore,
    bytesAfter: result.bytesAfter,
  });
  flushManifest(manifest);
  return { result };
}

/**
 * 汇总残留主机名 → 次数 / 对象数 / 示例 key。
 * inRules 为 true 取规则里的主机名（以不符合前缀的形式残留），为 false 取规则之外的主机名。
 */
function aggregateResiduals(results: ObjectResult[], inRules: boolean): Map<string, ResidualAggregate> {
  const byHost = new Map<string, ResidualAggregate>();
  for (const r of results) {
    for (const [host, count] of Object.entries(r.residualHosts)) {
      if (RULE_OLD_HOSTS.has(host) !== inRules) continue;
      const entry = byHost.get(host) || { count: 0, objects: 0, samples: [] };
      entry.count += count;
      entry.objects += 1;
      if (entry.samples.length < RESIDUAL_SAMPLE_LIMIT) entry.samples.push(r.key);
      byHost.set(host, entry);
    }
  }
  // 出现次数多的排在前面
  return new Map([...byHost].sort((a, b) => b[1].count - a[1].count));
}

/** 各规则的替换次数合计，下标与 REWRITE_RULES 一致 */
function sumByRule(results: ObjectResult[]): number[] {
  const totals: number[] = REWRITE_RULES.map(() => 0);
  for (const r of results) {
    r.byRule.forEach((n, i) => { totals[i] += n; });
  }
  return totals;
}

/** 「r2 1326，sync-worker 4」这样的按规则计数 */
function formatByRule(counts: number[]): string {
  return REWRITE_RULES.map((rule, i) => `${rule.name} ${counts[i]}`).join('，');
}

function printResiduals(title: string, hosts: Map<string, ResidualAggregate>): void {
  console.log(`${title}:`);
  if (hosts.size === 0) {
    console.log('  无');
    return;
  }
  for (const [host, r] of hosts) {
    console.log(`  ${host}: ${r.count} 次 / ${r.objects} 个对象，示例: ${r.samples.join(', ')}`);
  }
}

async function main() {
  const config = loadConfig();
  const apply = process.argv.slice(2).includes('--apply');
  const prefix = `${config.basePath}/`;

  const s3 = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    // 与 lib/r2-client.ts 一致：虚拟主机寻址（bucket 在子域名中）
    forcePathStyle: false,
    // R2 不走默认凭据链，必须显式传（顶层传参不生效）
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });

  console.log(`[rewrite] 模式: ${apply ? 'apply（写回内容有变化的文本对象）' : 'dry-run（默认，全程只读，不发出任何写请求）'}`);
  console.log(`[rewrite] 桶: ${config.bucket}  前缀: ${prefix}`);
  REWRITE_RULES.forEach((rule, i) => {
    console.log(`[rewrite] 规则 ${i + 1}/${REWRITE_RULES.length} [${rule.name}]: ${rule.from} → ${rule.to}`);
  });

  console.log('[rewrite] 列出对象...');
  const keys = await listAllKeys(s3, config.bucket, prefix);
  const textKeys = keys.filter(isTextKey);
  console.log(`[rewrite] 对象总数 ${keys.length}，文本对象 ${textKeys.length}，开始扫描（并发 ${CONCURRENCY}）`);
  // 残留报告只覆盖文本对象：把没看过的对象按扩展名列出来，免得有文本类型被当成二进制悄悄跳过
  const skipped = countByExtension(keys.filter(k => !isTextKey(k)));
  if (skipped.length > 0) {
    const total = skipped.reduce((sum, [, n]) => sum + n, 0);
    console.log(`[rewrite] 未扫描的非文本对象 ${total} 个（不读、不写）: ${skipped.map(([ext, n]) => `${ext || '<无扩展名>'} ${n}`).join('，')}`);
  }

  manifest = apply ? createManifest(config, prefix) : null;

  const results: ObjectResult[] = [];
  const failures: Failure[] = [];

  // 手写 worker pool：共享一个游标，多个 worker 各自取下一个 key，互不重复
  let cursor = 0;
  // 进度按「已完成数」打，不按游标：最后一个被领走的 key 完成时，其它 key 可能还在处理中
  let completed = 0;
  const worker = async (): Promise<void> => {
    while (cursor < textKeys.length) {
      const key = textKeys[cursor++];
      try {
        const { result, error } = await processKey(s3, config.bucket, key, manifest);
        results.push(result);
        if (error) failures.push({ key, error });
      } catch (err) {
        failures.push({ key, error: errMsg(err) });
      }
      completed += 1;
      if (completed % PROGRESS_EVERY === 0 || completed === textKeys.length) {
        const hits = results.filter(r => r.replacements > 0).length;
        const written = results.filter(r => r.written).length;
        console.log(
          `[rewrite] 已扫描 ${completed}/${textKeys.length}（命中 ${hits}`
          + (apply ? `，写回 ${written}` : '')
          + (failures.length > 0 ? `，失败 ${failures.length}` : '')
          + '）',
        );
      }
    }
  };
  // allSettled：某个 worker 意外抛错时也等其余 worker 跑完，避免写回进行到一半被丢下
  const settled = await Promise.allSettled(Array.from({ length: Math.min(CONCURRENCY, textKeys.length) }, () => worker()));
  const crashed = settled.find(r => r.status === 'rejected');
  if (crashed) throw (crashed as PromiseRejectedResult).reason;

  const hits = results.filter(r => r.replacements > 0);
  const written = results.filter(r => r.written);
  const totalReplacements = results.reduce((sum, r) => sum + r.replacements, 0);

  console.log('\n════════ 汇总 ════════');
  console.log(`对象总数:   ${keys.length}`);
  console.log(`文本对象数: ${textKeys.length}`);
  console.log(`命中对象数: ${hits.length}`);
  console.log(`替换总数:   ${totalReplacements}（${formatByRule(sumByRule(results))}）`);
  printResiduals('残留旧域名主机名 · 规则之外（只报告，未修改）', aggregateResiduals(results, false));
  printResiduals('残留旧域名主机名 · 规则之内但不符合前缀（没有被替换，只报告）', aggregateResiduals(results, true));
  if (manifest) {
    console.log(`写回对象数: ${written.length}`);
    console.log(`回滚清单:   ${manifest.file}（${manifest.data.objects.length} 条）`);
  }
  // 成功数 = 文本对象数 − 失败数：写回失败的对象同时在 results（计入命中/替换）和 failures 里，不能直接数 results
  console.log(`\n[rewrite] 结束: 成功 ${textKeys.length - failures.length}，失败 ${failures.length}`);

  if (failures.length > 0) {
    console.error('[rewrite] 以下对象读写失败，已跳过:');
    for (const f of failures) console.error(`  - ${f.key}: ${f.error}`);
    // 用 exitCode 而不是 exit()：保证上面的汇总先刷出
    process.exitCode = 1;
  }

  s3.destroy();
}

main().catch(err => {
  console.error('[rewrite] 致命错误:', err);
  if (manifest) console.error('[rewrite] 已写回的对象见回滚清单:', manifest.file);
  process.exit(1);
});
