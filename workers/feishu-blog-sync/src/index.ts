/**
 * 飞书博客同步 Worker（只读服务）
 *
 * 同步逻辑已迁移到 GitHub Actions，Worker 仅保留只读端点：
 * - /health  健康检查
 * - /status  同步状态（读取 R2 中的 articles.json）
 * - /debug/feishu  调试飞书文件夹结构
 * - /wiki/reindex  消费 wiki/article 双向量 delta → embed + Vectorize（SYNC_TOKEN，POST）
 * - /debug/wiki    wiki+article 索引/分块/向量计数核对（SYNC_TOKEN，GET）
 * - /wiki/search   全站语义搜索（公开，GET；限流）
 * - /wiki/ask      知识检索页 AI 问答（公开，POST；流式 + 限流；LLM 可选）
 */

import { type SyncEnv, type R2Bucket } from './sync';
import { type AiBinding, type VectorizeBinding } from './wiki-vector';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Sync-Token',
};

export interface Env {
  R2: R2Bucket;
  FEISHU_APP_ID: string;
  FEISHU_APP_SECRET: string;
  FEISHU_FOLDER_TOKEN: string;
  R2_BASE_PATH: string;
  R2_PUBLIC_URL: string;
  SYNC_TOKEN: string;
  // wiki 向量管线（Phase 2）：wrangler.toml [ai] / [vectorize] binding
  AI: AiBinding;
  VECTORIZE: VectorizeBinding;
  // AI 问答（/wiki/ask）的 LLM provider Key：都是可选的——任何一把到位即可用，
  // 全缺时端点走 Workers AI 兜底 / 纯检索降级，部署不阻塞
  SILICONFLOW_API_KEY?: string;
  ZHIPU_API_KEY?: string;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // wiki 语义搜索（Phase 3，R5）：公开查询端点（自带白名单 CORS + OPTIONS 204 预检）。
    // 置于全局 OPTIONS 之前：本端点用 Origin 白名单，不吃全局 '*' 预检
    if (url.pathname === '/wiki/search') {
      const { handleWikiSearch } = await import('./wiki-search');
      return handleWikiSearch(request, env);
    }

    // AI 问答（12-24 R1）：公开 POST 端点（AI SDK UI message stream；自带白名单 CORS + OPTIONS 204）。
    // 同样置于全局 OPTIONS 之前（Origin 白名单）；动态 import 使 ai 等 LLM 依赖只在问答请求时加载
    if (url.pathname === '/wiki/ask') {
      const { handleWikiAsk } = await import('./wiki-ask');
      return handleWikiAsk(request, env);
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // 健康检查
    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ status: 'ok' }), {
        status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
      });
    }

    // 调试：查看飞书文件夹结构
    if (url.pathname === '/debug/feishu' && request.method === 'GET') {
      const token = request.headers.get('X-Sync-Token') || url.searchParams.get('token');
      if (token !== env.SYNC_TOKEN) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }

      const { FeishuClient } = await import('./feishu');
      const client = new FeishuClient(env.FEISHU_APP_ID, env.FEISHU_APP_SECRET);
      const folderToken = url.searchParams.get('folder') || env.FEISHU_FOLDER_TOKEN;
      const items = await client.listFiles(folderToken);

      return new Response(JSON.stringify({ folderToken, items }, null, 2), {
        status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
      });
    }

    // wiki + article 双 delta reindex（12-22 R3）：SYNC_TOKEN 鉴权方式照抄 /debug/feishu。
    // 顺序消费：wiki 先行（存量小、常近零成本），article 后行（全量首轮 ≈30 subrequest；
    // 免费层单请求 50 上限，两线同轮消费相加）。两侧独立成功态：一侧失败不阻塞另一侧尝试，
    // 失败侧保留各自 delta 下轮幂等重试（一侧已成功则下轮空转近零成本）。
    // 响应：顶层 upserts/deletes/vectors 为两线合计（向后兼容旧调用方），分侧详情在
    // wiki / articles 字段（含各自 processed/错误详情）；任一侧失败整体 ok:false → 500
    if (url.pathname === '/wiki/reindex' && request.method === 'POST') {
      const token = request.headers.get('X-Sync-Token') || url.searchParams.get('token');
      if (token !== env.SYNC_TOKEN) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }

      const { reindexWikiVectors, reindexArticleVectors } = await import('./wiki-vector');
      const wiki = await reindexWikiVectors(env);
      const articles = await reindexArticleVectors(env);
      const ok = wiki.ok && articles.ok;
      return new Response(JSON.stringify({
        ok,
        upserts: wiki.upserts + articles.upserts,
        deletes: wiki.deletes + articles.deletes,
        vectors: wiki.vectors + articles.vectors,
        wiki,
        articles,
      }), {
        // 部分失败（ok:false）保留失败侧 delta 待下轮重试，用 500 让调用方（Actions 日志/手动 curl）可见
        status: ok ? 200 : 500,
        headers: { 'Content-Type': 'application/json', ...corsHeaders },
      });
    }

    // wiki 计数核对（AC4）：wiki.json 节点数 / 分块总数 / Vectorize 向量数应一致
    if (url.pathname === '/debug/wiki' && request.method === 'GET') {
      const token = request.headers.get('X-Sync-Token') || url.searchParams.get('token');
      if (token !== env.SYNC_TOKEN) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }

      let indexNodes = 0;
      let chunkTotal = 0;
      try {
        const obj = await env.R2.get(`${env.R2_BASE_PATH || 'blog-data'}/wiki.json`);
        if (obj) {
          // chunkTotal 取 wiki.json 条目的 chunkCount（Phase 2 起索引条目带块数），
          // 无需逐个读 meta.json——取舍：索引可能落后单页 meta 一行（同轮先写 meta 后写索引），
          // 但核对总在同步完成后进行；读单文件比逐节点读快且稳
          const index = JSON.parse(new TextDecoder().decode(await obj.arrayBuffer())) as { nodes?: Array<{ chunkCount?: number }> };
          indexNodes = index.nodes?.length ?? 0;
          chunkTotal = (index.nodes ?? []).reduce((sum, n) => sum + (n.chunkCount || 0), 0);
        }
      } catch (err) {
        return new Response(JSON.stringify({ error: `wiki.json 读取失败: ${String(err)}` }), {
          status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }

      // article 向量分项（12-22 R6）：读 article-vector-state.json 汇总条数与块数。
      // 对账口径（AC1）：wiki.chunkTotal + articles.chunkTotal == vectorTotal——
      // 两线共用同一 Vectorize 索引，describe 不分命名空间，靠 state 分项做差对账
      let articles: { stateCount: number; chunkTotal: number } = { stateCount: 0, chunkTotal: 0 };
      let articlesError: string | undefined;
      try {
        const obj = await env.R2.get(`${env.R2_BASE_PATH || 'blog-data'}/article-vector-state.json`);
        if (obj) {
          const state = JSON.parse(new TextDecoder().decode(await obj.arrayBuffer())) as {
            articles?: Record<string, { chunkCount?: number }>;
          };
          const entries = Object.values(state.articles ?? {});
          articles = {
            stateCount: entries.length,
            chunkTotal: entries.reduce((sum, e) => sum + (e.chunkCount || 0), 0),
          };
        }
      } catch (err) {
        // state 缺失/损坏不拖垮整个 debug 响应（article 线可能尚未上线）
        articlesError = String(err);
      }

      // describe 失败不拖垮整个 debug 响应（本地 wrangler dev 无 binding 等场景）
      let vectorCount: number | null = null;
      let vectorError: string | undefined;
      let describeRaw: Record<string, unknown> | undefined;
      try {
        const info = await env.VECTORIZE.describe() as unknown as Record<string, unknown>;
        describeRaw = info;
        // 字段名兼容：不同版本返回 vectorsCount / vectorCount（取第一个数值型命中）
        for (const key of ['vectorsCount', 'vectorCount', 'vectors_count']) {
          const v = (info as Record<string, unknown>)[key];
          if (typeof v === 'number') { vectorCount = v; break; }
        }
      } catch (err) {
        vectorError = String(err);
      }

      return new Response(JSON.stringify({
        indexNodes,
        chunkTotal,
        vectorCount,
        articles,
        ...(articlesError ? { articlesError } : {}),
        ...(vectorError ? { vectorError } : {}),
        ...(describeRaw ? { describeRaw } : {}),
      }, null, 2), {
        status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
      });
    }

    // 同步状态（读取 R2 中的 articles.json）
    if (url.pathname === '/status') {
      try {
        const obj = await env.R2.get(`${env.R2_BASE_PATH || 'blog-data'}/articles.json`);
        if (!obj) {
          return new Response(JSON.stringify({ synced: false }), {
            status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
          });
        }
        const data = JSON.parse(new TextDecoder().decode(await obj.arrayBuffer()));
        return new Response(JSON.stringify({
          synced: true,
          articleCount: data.length,
          lastSync: new Date().toISOString(),
        }), {
          status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err) }), {
          status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }
    }

    return new Response(JSON.stringify({ error: 'Not Found' }), {
      status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  },
};
