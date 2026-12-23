/**
 * 飞书博客同步 CLI 入口
 *
 * 用法：npx tsx src/cli.ts [--force] [--only <关键字[,关键字]>] [--wiki-only] [--vector-only]
 *   --force        全量同步（文章与知识库均全量）
 *   --only a,b     只对文件夹名/标题包含关键字的文章跳过增量判断，其余照常增量
 *   --wiki-only    只跑知识库（Wiki）同步，跳过文章同步与文章向量索引
 *   --vector-only  只跑文章向量索引（indexArticles），跳过飞书扫描与 wiki 同步——
 *                  输入是已落盘的 articles.json，与飞书无关，故也不校验飞书凭证
 * 在 GitHub Actions 或本地执行
 */

import { performSync, type SyncEnv, type SyncResult } from './sync';
import { performWikiSync, type WikiSyncEnv } from './wiki-sync';
import { indexArticles } from './article-vector';
import { R2Client } from './lib/r2-client';

/**
 * 解析 --only：支持 `--only a,b` 与 `--only=a,b`，按逗号拆分、去空白、丢空项。
 * 重复给出时合并；`--only` 后面没有跟值时当作没给。
 */
function parseOnlyArgs(args: string[]): string[] {
  const keywords: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    let value: string | undefined;
    if (arg === '--only') {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        i++;
      }
    } else if (arg.startsWith('--only=')) {
      value = arg.slice('--only='.length);
    }
    for (const part of (value || '').split(',')) {
      const keyword = part.trim();
      if (keyword.length > 0) keywords.push(keyword);
    }
  }
  return keywords;
}

async function main() {
  const args = process.argv.slice(2);
  const vectorOnly = args.includes('--vector-only');

  // 验证必要环境变量（--vector-only 不触碰飞书，飞书凭证不做要求）
  const required = ['R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'];
  if (!vectorOnly) required.push('FEISHU_APP_ID', 'FEISHU_APP_SECRET');
  const missing = required.filter(k => !process.env[k]);
  if (missing.length > 0) {
    console.error(`缺少环境变量: ${missing.join(', ')}`);
    process.exit(1);
  }

  // 从环境变量构建配置
  const env: SyncEnv = {
    R2: new R2Client({
      endpoint: process.env.R2_ENDPOINT!,
      accessKeyId: process.env.R2_ACCESS_KEY_ID!,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
      bucket: process.env.R2_BUCKET_NAME || 'lizizai-blog',
    }),
    FEISHU_APP_ID: process.env.FEISHU_APP_ID || '',
    FEISHU_APP_SECRET: process.env.FEISHU_APP_SECRET || '',
    FEISHU_FOLDER_TOKEN: process.env.FEISHU_FOLDER_TOKEN || 'RnSDfNdqZlcEtud4JjpcjtpKncg',
    R2_BASE_PATH: process.env.R2_BASE_PATH || 'blog-data',
    // 写侧兜底与生产 workflow 一致（自定义域，2026-10-01 从 r2.dev 迁移，消除限流；
    // 2026-12 旧基础设施域名到期失效，换绑到主域子域）
    R2_PUBLIC_URL: process.env.R2_PUBLIC_URL || 'https://cdn.lizizai.xyz',
  };

  const forceSync = args.includes('--force');
  const only = parseOnlyArgs(args);
  const wikiOnly = args.includes('--wiki-only');
  const onlyGiven = args.some(a => a === '--only' || a.startsWith('--only='));
  if (onlyGiven && only.length === 0) {
    console.warn('[sync] 警告: --only 后面没有有效关键字（空串或只有空白），已忽略');
  }

  // Wiki 同步环境：在文章 env 之上附加空间 ID（--force/--only 语义对 wiki 路径同样生效）。
  // FEISHU_WIKI_SPACE_ID 为空/空白时 performWikiSync 内部直接跳过（上线开关语义）
  const wikiEnv: WikiSyncEnv = { ...env, FEISHU_WIKI_SPACE_ID: process.env.FEISHU_WIKI_SPACE_ID || '' };

  if (vectorOnly) {
    // --vector-only：只跑文章向量索引（输入是已落盘的 articles.json，与飞书无关）
    console.log(`[sync] --vector-only：跳过飞书扫描与 wiki 同步，仅跑文章向量索引 (${new Date().toISOString()})`);
  } else if (wikiOnly) {
    // --wiki-only：定向重跑知识库同步，跳过文章同步与文章向量索引
    console.log(`[sync] --wiki-only：跳过文章同步，仅同步知识库 (${new Date().toISOString()})`);
  } else {
    console.log(`[sync] 开始${forceSync ? '全量' : '增量'}同步: ${new Date().toISOString()}`);
    if (only.length > 0 && !forceSync) {
      console.log(`[sync] 定向强制同步: ${only.join(',')}（其余按增量）`);
    }
    const result: SyncResult = await performSync(env, forceSync, only);
    console.log(
      `[sync] 完成: ${result.articleCount} 篇文章 (同步: ${result.synced}, 跳过: ${result.skipped}`
      + `${only.length > 0 && !forceSync ? `, 定向强制: ${result.forced}` : ''})`,
    );

    // 给了 --only 却一篇都没命中，多半是关键字写错：打印警告并以退出码 2 结束，
    // 在 Actions 里直接能看出来。--force 下所有文章本来就都同步了，关键字写错不影响结果，只警告不改变退出码
    if (only.length > 0 && result.forced === 0) {
      console.error(`[sync] 警告: --only 关键字没有命中任何文章: ${only.join(',')}${forceSync ? '（本轮为全量同步，不影响结果）' : '（检查关键字是否写错）'}`);
      if (!forceSync) process.exitCode = 2;
    }
  }

  // 文章向量索引线：常规轮在文章同步尾部追加（输入刚落盘的 articles.json 与飞书无关，
  // force/only 透传）；--vector-only 时为本轮唯一任务；--wiki-only 时跳过
  if (!wikiOnly) {
    const vectorResult = await indexArticles(env, forceSync, only);
    console.log(
      `[article-vector] 完成: ${vectorResult.articleCount} 篇文章 (索引: ${vectorResult.indexed}`
      + `, 跳过: ${vectorResult.skipped}, 删除: ${vectorResult.deleted}, 失败: ${vectorResult.failed})`,
    );
  }

  if (!vectorOnly) {
    // Wiki 同步：常规轮在文章同步后追加执行；--wiki-only 时为本轮唯一任务
    const wikiResult = await performWikiSync(wikiEnv, forceSync, only);
    console.log(
      `[wiki-sync] 完成: ${wikiResult.nodeCount} 个节点 (同步: ${wikiResult.synced}`
      + `, 跳过: ${wikiResult.skipped}, 删除: ${wikiResult.deleted})`,
    );
  }
}

main().catch(err => {
  console.error('[sync] 致命错误:', err);
  process.exit(1);
});
