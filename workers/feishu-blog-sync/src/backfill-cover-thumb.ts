/**
 * R2 存量封面缩略图回填脚本（一次性迁移工具，可重复执行）
 *
 * 背景：同步器早期把缩略图生成为 400×300（4:3 居中裁切），2026-12 起改为 800×450（16:9，不裁切）。
 * 增量同步不会重写未变化的文章，存量缩略图用本脚本从各文章目录的封面对象按新规格重新生成。
 * 缩略图规则与同步器共用 src/lib/cover-image.ts 的 buildCoverThumbnail，不另写一份。
 *
 * 用法（在 workers/feishu-blog-sync 下执行）：
 *   npx tsx src/backfill-cover-thumb.ts            # 预演（默认）：全程只读，只打印统计
 *   npx tsx src/backfill-cover-thumb.ts --apply    # 把待重写的 cover-thumb.webp 写回
 *
 * 环境变量（命名与校验方式同 src/cli.ts）：
 *   必填：R2_ENDPOINT / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY
 *   可选：R2_BUCKET_NAME（默认 lizizai-blog）、R2_BASE_PATH（默认 blog-data）
 *
 * 行为：
 * - 先校验环境变量，再发任何请求；缺必填项时以退出码 1 结束。
 * - 列出 <R2_BASE_PATH>/articles/ 下全部对象（分页），只取直接位于文章目录下的封面：
 *   <R2_BASE_PATH>/articles/<分类>/<slug>/cover.<ext>（ext 为 png/jpg/jpeg/webp/gif，大小写不敏感）。
 *   podcast/、slides/ 等子目录里的同名文件不算。
 * - 逐个封面对象处理，看同目录的 cover-thumb.webp：
 *     不存在 → 跳过并计数（索引里没有它的 URL，重写没有意义）；
 *     用 sharp 读元数据，已是 800×450 → 计入「已是新规格」；
 *     否则读封面、按新规格生成缩略图 → 计入「待重写」。预演只打印字节数，--apply 才写回
 *     （contentType: image/webp，原地覆盖同名对象）。
 * - 单个对象读写失败不中断，结束后列出并汇总；有失败时退出码 1。
 *   「待重写」按内容计，不受写回成败影响（预演与 apply 对同一份数据给出相同的数）；
 *   写回失败的对象同时计入「待重写」和「失败」。
 * - 不落回滚清单：缩略图是从封面对象派生的数据，旧规格随时可以重新生成。
 *   第二次执行只会处理上次遗漏的。
 */

import sharp from 'sharp';
import { R2Client } from './lib/r2-client';
import { COVER_THUMB_HEIGHT, COVER_THUMB_WIDTH, buildCoverThumbnail } from './lib/cover-image';

// ─── 扫描范围与执行参数 ───

/** ListObjectsV2 单页上限（S3 API 允许的最大值） */
const LIST_PAGE_SIZE = 1000;
/** 并发数 */
const CONCURRENCY = 4;
/** 缩略图对象名，与 sync.ts 的封面步骤一致 */
const THUMB_NAME = 'cover-thumb.webp';

/**
 * 文章目录下（不含子目录）的封面：相对 articles/ 前缀恰好三段 <分类>/<slug>/cover.<ext>。
 * 前两段不含斜杠，所以 podcast/cover.png、slides/xxx/cover.png 这类子目录里的同名文件不会命中
 */
const COVER_KEY_RE = /^[^/]+\/[^/]+\/cover\.(png|jpe?g|webp|gif)$/i;

interface Config {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  basePath: string;
}

/** 单个封面的处理结果，三种情况互斥 */
type CoverOutcome =
  | { status: 'skipped' }  // 同目录没有 cover-thumb.webp
  | { status: 'fresh' }    // 缩略图已是新规格
  | { status: 'stale'; thumb: ArrayBuffer };  // 待重写，thumb 是按新规格生成好的缩略图

interface Failure {
  key: string;
  error: string;
}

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
    basePath: process.env.R2_BASE_PATH || 'blog-data',
  };
}

function errMsg(err: unknown): string {
  // 脚本自己抛的通用 Error 不带 "Error: " 前缀；SDK 错误保留 name（如 AccessDenied）
  if (err instanceof Error) return err.name === 'Error' ? err.message : `${err.name}: ${err.message}`;
  return String(err);
}

/** 分页列出 <prefix>/ 下全部对象 key */
async function listAllKeys(r2: R2Client, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await r2.list({ prefix, limit: LIST_PAGE_SIZE, cursor });
    for (const obj of page.objects) keys.push(obj.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

/**
 * 读取并判定单个封面。全程只读：待重写时把新缩略图生成好返回，写回由调用方在 --apply 下执行
 */
async function inspectCover(r2: R2Client, coverKey: string, thumbKey: string): Promise<CoverOutcome> {
  const thumbObj = await r2.get(thumbKey);
  if (!thumbObj) return { status: 'skipped' };

  const meta = await sharp(await thumbObj.arrayBuffer()).metadata();
  if (meta.width === COVER_THUMB_WIDTH && meta.height === COVER_THUMB_HEIGHT) {
    return { status: 'fresh' };
  }

  const coverObj = await r2.get(coverKey);
  if (!coverObj) throw new Error('封面对象读取不到（可能刚被删除）');
  const thumb = await buildCoverThumbnail(await coverObj.arrayBuffer());
  return { status: 'stale', thumb };
}

async function main() {
  const config = loadConfig();
  const apply = process.argv.slice(2).includes('--apply');
  const articlesPrefix = `${config.basePath}/articles/`;

  const r2 = new R2Client({
    endpoint: config.endpoint,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    bucket: config.bucket,
  });

  console.log(`[backfill] 模式: ${apply ? 'apply（写回待重写的 cover-thumb.webp）' : 'dry-run（默认，全程只读，不发出任何写请求）'}`);
  console.log(`[backfill] 桶: ${config.bucket}  前缀: ${articlesPrefix}  目标规格: ${COVER_THUMB_WIDTH}×${COVER_THUMB_HEIGHT} WebP`);

  console.log('[backfill] 列出对象...');
  const keys = await listAllKeys(r2, articlesPrefix);
  const coverKeys = keys.filter(k => COVER_KEY_RE.test(k.slice(articlesPrefix.length)));
  console.log(`[backfill] 对象总数 ${keys.length}，文章目录下的封面 ${coverKeys.length} 个，开始处理（并发 ${CONCURRENCY}）`);

  let fresh = 0, stale = 0, skipped = 0, written = 0;
  const failures: Failure[] = [];

  // 手写 worker pool：共享一个游标，多个 worker 各自取下一个 key，互不重复
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < coverKeys.length) {
      const coverKey = coverKeys[cursor++];
      const thumbKey = coverKey.slice(0, coverKey.lastIndexOf('/') + 1) + THUMB_NAME;
      try {
        const outcome = await inspectCover(r2, coverKey, thumbKey);
        if (outcome.status === 'skipped') {
          skipped += 1;
          console.log(`[backfill] 跳过（同目录没有 ${THUMB_NAME}）: ${coverKey}`);
        } else if (outcome.status === 'fresh') {
          fresh += 1;
        } else {
          stale += 1;
          const size = `${(outcome.thumb.byteLength / 1024).toFixed(1)}KB`;
          if (apply) {
            await r2.put(thumbKey, outcome.thumb, { httpMetadata: { contentType: 'image/webp' } });
            written += 1;
            console.log(`[backfill] 已写入: ${thumbKey} ← ${coverKey} (${size})`);
          } else {
            console.log(`[backfill] 待重写: ${thumbKey} ← ${coverKey} (${size})`);
          }
        }
      } catch (err) {
        failures.push({ key: coverKey, error: errMsg(err) });
      }
    }
  };
  // allSettled：某个 worker 意外抛错时也等其余 worker 跑完，避免写回进行到一半被丢下
  const settled = await Promise.allSettled(Array.from({ length: Math.min(CONCURRENCY, coverKeys.length) }, () => worker()));
  const crashed = settled.find(r => r.status === 'rejected');
  if (crashed) throw (crashed as PromiseRejectedResult).reason;

  console.log('\n════════ 汇总 ════════');
  console.log(`封面 ${coverKeys.length} / 已是新规格 ${fresh} / 待重写 ${stale} / 已写入 ${written} / 跳过 ${skipped} / 失败 ${failures.length}`);
  if (!apply && stale > 0) {
    console.log('（预演，未写入任何对象；确认无误后加 --apply 执行）');
  }
  if (failures.length > 0) {
    console.error('[backfill] 以下对象读写失败，已跳过:');
    for (const f of failures) console.error(`  - ${f.key}: ${f.error}`);
    // 用 exitCode 而不是 exit()：保证上面的汇总先刷出
    process.exitCode = 1;
  }
}

main().catch(err => {
  console.error('[backfill] 致命错误:', err);
  process.exit(1);
});
