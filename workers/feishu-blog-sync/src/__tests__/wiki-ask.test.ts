/**
 * wiki-ask.ts（知识检索页 AI 问答端点，R1/R2/R3/R4/R6）单元测试
 *
 * 覆盖：请求校验（问题缺失/过短/过长/坏 JSON/超大/方法/Content-Length 预检）、两种请求形态、history 裁剪、
 * 限流（5/min，独立桶）与日上限、failover（429/5xx/402/网络错误/鉴权错误/违规/首 token 超时 → 切换；粘性与回绕；
 * 思维链不算内容）、provider 链（DeepSeek 官方 deepseek-flash → 智谱 glm-4.7-flash → 智谱 glm-4.5-flash，后两家共用一把 Key；
 * 缺 Key 时两个智谱条目一起跳过）、关闭思维链参数、agent 循环（tool_call → 检索 → 回答）与步数上限、
 * 首步一次并发两个工具调用（两路命中不同文档 / 同一查询去重 / arguments 跨增量 / 一路检索失败，46n–46q）、
 * 每一步的 tool_choice（首步 required / 中间 auto / 末步 none）、第 1 步的 text 不下发、
 * 来源 data part 与模型可见编号一致/去重、作答步恢复（提交后 429 / 卡死 / 空回答 / 违规 → 无工具作答；
 * 有 Key 的候选最多占上限 - 1 个、Workers AI 恒为最后一个候选且必选；全部失败才报错；断开不恢复；
 * 恢复后的流能被真实客户端状态机消费）、全链失败降级、Workers AI 无工具管线、客户端断开、CORS。
 *
 * failover 相关用例经 mock fetch 打到**真实的** @ai-sdk/openai-compatible 代码——
 * 线上只能实测到真实 Key 的那几家（且只覆盖当时恰好出现的失败形态），其余路径靠这里覆盖。
 * 确定性、不联网、不使用真实 Key（Key 一律是测试字面量）。
 *
 * 没有「首步强制调工具」时，mock 可以一上来就吐正文；现在 agent 的第 1 步必须先调工具，
 * 所以 mock 按请求体特征分步应答（见 isFirstStep / isToolless / polite / scripted）。
 * 智谱两个条目共用地址与 Key，mock 按请求体的 model 把它们分到 'zhipu' / 'zhipu-4.5-flash'（见 routeUpstream）。
 *
 * 运行: npx tsx src/__tests__/wiki-ask.test.ts
 * 判定通过的标准：退出码 0 **且** 日志里有「通过: N  失败: 0」汇总行——
 * 有用例悬挂时 Node 会以退出码 0 静默结束，骨架里的 beforeExit 护栏会把这种情况判成失败。
 */

import {
  buildContextEntries,
  extractQuestion,
  formatContextForModel,
  handleWikiAsk,
  normalizeHistory,
  orderRecoveryCandidates,
  resetWikiAskStateForTests,
  secondsToNextUtcDay,
  SourceTable,
  SOURCES_DATA_ID,
  SOURCES_DATA_TYPE,
  takeDailySlot,
  toModelMessages,
  trimHistory,
  ToolCallLeakFilter,
  RECOVERY_MAX_ATTEMPTS,
  type ChatTurn,
  type WikiAskEnv,
  type WikiAskOptions,
} from '../wiki-ask';
import { KEYED_PROVIDERS, getLastGoodProviderIdForTests, markProviderGood } from '../llm-providers';
import { readUIMessageStream } from 'ai';
import { handleWikiSearch, type SiteHit } from '../wiki-search';

let passed = 0;
let failed = 0;

function assert(condition: boolean, msg: string) {
  if (condition) { passed++; }
  else { console.error(`  FAIL: ${msg}`); failed++; }
}

// 防假通过：某个用例的 Promise 永远不落定（且没有活动定时器）时，Node 会在事件循环清空后以退出码 0 结束，
// 日志看起来像「跑到一半全绿」。没有测试框架兜底，这里自己核对 main() 是否真的跑完
let finished = false;
process.on('beforeExit', () => {
  if (finished) return;
  console.error(`  FAIL: 测试进程提前结束——有用例悬挂未完成（已通过 ${passed}，已失败 ${failed}）`);
  process.exitCode = 1;
});

// ─── 检索侧 mock（与 wiki-search.test.ts 同构） ───

function mockR2(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const readKeys: string[] = [];
  return {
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

const wikiMatch = (slug: string, score: number, chunkIdx = 0): Record<string, unknown> => ({
  id: `tok-${slug}#${chunkIdx}`,
  score,
  metadata: { slug, title: `Wiki-${slug}`, path: '指南 › 基础', nodeToken: `tok-${slug}`, chunkIdx },
});
const articleMatch = (slug: string, category: string, score: number, chunkIdx = 0): Record<string, unknown> => ({
  id: `article:${slug}#${chunkIdx}`,
  score,
  metadata: { type: 'article', slug, title: `文章-${slug}`, category },
});

const chunksJson = (...texts: string[]) =>
  JSON.stringify({ chunks: texts.map((t, i) => ({ idx: i, text: t, heading: '' })) });

const LONG_BODY = '丙的正文。'.repeat(200); // 1000 字：验证给模型的块正文截到 500 字
const BASE_R2 = {
  'blog-data/articles/ai-daily/post-a/chunks.json': chunksJson('「今日概览 › 头部厂商动态」\nA0-文章甲的正文内容，讲融资。'),
  'blog-data/wiki/doc-b/chunks.json': chunksJson('「指南 › 部署」\nB0-文档乙的正文内容，讲部署。'),
  'blog-data/articles/notes/post-c/chunks.json': chunksJson(`「笔记」\nC0-${LONG_BODY}`),
};

const MATCH_A = articleMatch('post-a', 'ai-daily', 0.9);
const MATCH_B = wikiMatch('doc-b', 0.8);
const MATCH_C = articleMatch('post-c', 'notes', 0.7);
/** 第四篇：并发工具调用用例给第二路查询一组**不同**的命中（46n），需要连同 BASE_R2_D 一起用 */
const MATCH_D = articleMatch('post-d', 'notes', 0.6);
const DEFAULT_MATCHES = [MATCH_A, MATCH_B, MATCH_C];
const BASE_R2_D = {
  ...BASE_R2,
  'blog-data/articles/notes/post-d/chunks.json': chunksJson('「笔记」\nD0-文章丁的正文内容，讲部署。'),
};

/** Workers AI binding 假对象：embedding 输入 → 向量；stream:true → chat 给的结果（不给 → 非流式空响应） */
function mockAIBinding(chat?: (inputs: Record<string, unknown>) => ReadableStream | Record<string, unknown>) {
  const runs: Array<{ model: string; inputs: Record<string, unknown> }> = [];
  const embedQueries: string[] = [];
  const binding = {
    run: async (model: string, inputs: Record<string, unknown>) => {
      runs.push({ model, inputs });
      if ((inputs as { stream?: unknown }).stream === true) {
        return chat ? chat(inputs) : { choices: [] };
      }
      const texts = (inputs as { text: string[] }).text;
      for (const t of texts) embedQueries.push(t);
      return { data: texts.map(() => [0.1, 0.2, 0.3]) };
    },
  };
  return { runs, embedQueries, binding };
}

type MatchesByQuery = Record<string, Record<string, unknown>[]>;

/** 假 Vectorize：固定 matches，或按「最近一次 embed 的查询」包含的关键词分流 */
function mockVectorize(ai: ReturnType<typeof mockAIBinding>, matches: Record<string, unknown>[] | MatchesByQuery) {
  let capturedTopK: number | undefined;
  const binding = {
    query: async (_vector: number[], options: { topK?: number }) => {
      capturedTopK = options?.topK;
      if (Array.isArray(matches)) return { matches };
      const q = ai.embedQueries[ai.embedQueries.length - 1] ?? '';
      for (const [needle, m] of Object.entries(matches)) if (q.includes(needle)) return { matches: m };
      return { matches: [] };
    },
  } as any;
  return { binding, getTopK: () => capturedTopK };
}

/**
 * 并发安全的检索 mock（并发工具调用用例专用）：embedding 给每个查询一个可区分的向量，Vectorize 按向量
 * 反查查询再分流。mockVectorize 的 MatchesByQuery 读的是「最近一次 embed 的查询」——两个工具调用并发检索时，
 * 第一路的 Vectorize 查询会读到第二路的查询而串台，所以并发用例不能用那一份。failEmbed：指定查询的 embed 抛错。
 */
function mockRetrieval(
  matchesFor: (query: string) => Record<string, unknown>[],
  opts: { failEmbed?: (query: string) => boolean } = {}
) {
  const embedQueries: string[] = [];
  const queryByVec = new Map<number, string>();
  let vectorizeRuns = 0;
  const AI = {
    run: async (_model: string, inputs: Record<string, unknown>) => {
      if ((inputs as { stream?: unknown }).stream === true) return { choices: [] };
      const vectors: number[][] = [];
      for (const text of (inputs as { text: string[] }).text) {
        if (opts.failEmbed?.(text)) throw new Error('TEST: embed boom');
        const key = embedQueries.length;
        embedQueries.push(text);
        queryByVec.set(key, text);
        vectors.push([0.1, 0.2, key]);
      }
      return { data: vectors };
    },
  };
  const VECTORIZE = {
    query: async (vector: number[]) => {
      vectorizeRuns++;
      return { matches: matchesFor(queryByVec.get(vector[2]) ?? '') };
    },
  } as any;
  return { AI, VECTORIZE, embedQueries, get vectorizeRuns() { return vectorizeRuns; } };
}

function makeEnv(
  ai: ReturnType<typeof mockAIBinding>,
  vectorize: unknown,
  keys: { DEEPSEEK_API_KEY?: string; ZHIPU_API_KEY?: string } = {},
  r2 = mockR2(BASE_R2)
): WikiAskEnv {
  return { R2: r2.r2, AI: ai.binding, VECTORIZE: vectorize, R2_BASE_PATH: 'blog-data', ...keys, _r2: r2 } as unknown as WikiAskEnv;
}

/** 用 mockRetrieval（并发安全版）组 env；Workers AI 的 chat 不给 → 非流式空响应（与 mockAIBinding() 相同） */
function makeEnvFrom(
  retrieval: ReturnType<typeof mockRetrieval>,
  keys: { DEEPSEEK_API_KEY?: string; ZHIPU_API_KEY?: string },
  r2 = mockR2(BASE_R2)
): WikiAskEnv {
  return { R2: r2.r2, AI: retrieval.AI, VECTORIZE: retrieval.VECTORIZE, R2_BASE_PATH: 'blog-data', ...keys } as unknown as WikiAskEnv;
}

/** 两把 Key = 三个有 Key 的条目（智谱的 glm-4.7-flash 与 glm-4.5-flash 共用 ZHIPU_API_KEY） */
const BOTH_KEYS = { DEEPSEEK_API_KEY: 'test-deepseek-key', ZHIPU_API_KEY: 'test-zhipu-key' };
/** 只有一把智谱 Key = 两个条目（zhipu、zhipu-4.5-flash） */
const ZHIPU_ONLY = { ZHIPU_API_KEY: 'test-zhipu-key' };
/** 整条链里只有 DeepSeek 一个有 Key 的条目 */
const DEEPSEEK_ONLY = { DEEPSEEK_API_KEY: 'test-deepseek-key' };

// ─── 上游 LLM mock（OpenAI-compatible SSE） ───

const enc = () => new TextEncoder();

function chunkLine(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: 'test-model',
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

/** 一段正常的文本回答流 */
const textSse = (text: string): string =>
  chunkLine({ role: 'assistant', content: text }) + chunkLine({}, 'stop') + 'data: [DONE]\n\n';

/** 一个完整的 site_search 工具调用流（单增量带全量 name + arguments） */
const toolCallSse = (args: Record<string, unknown>, callId = 'call_1'): string =>
  chunkLine({
    role: 'assistant', content: '',
    tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: 'site_search', arguments: JSON.stringify(args) } }],
  }, 'tool_calls') + 'data: [DONE]\n\n';

/** 一步里并发两个 site_search 调用（不同查询）——DeepSeek 官方在 tool_choice=required 下的实测行为（2027-01-01） */
const dualToolCallSse = (query1 = '融资', query2 = '部署'): string =>
  chunkLine({
    role: 'assistant', content: '',
    tool_calls: [
      { index: 0, id: 'call_1', type: 'function', function: { name: 'site_search', arguments: JSON.stringify({ query: query1 }) } },
      { index: 1, id: 'call_2', type: 'function', function: { name: 'site_search', arguments: JSON.stringify({ query: query2 }) } },
    ],
  }, 'tool_calls') + 'data: [DONE]\n\n';

/**
 * 两个工具调用的**真实流式形态**：arguments 跨多个增量给、第二个调用只有第一块带 id / name
 * （上游按 token 吐 arguments；toolCallSse / dualToolCallSse 是一整块给全的简化形态）。query1 须含一个空格
 */
const streamedDualToolCallSse = (query1 = '融资 新闻', query2 = '部署'): string => {
  const [head, ...tail] = query1.split(' ');
  return [
    chunkLine({ role: 'assistant', content: '', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'site_search', arguments: '' } }] }),
    chunkLine({ tool_calls: [{ index: 0, function: { arguments: '{"query":"' } }] }),
    chunkLine({ tool_calls: [{ index: 0, function: { arguments: head } }] }),
    chunkLine({ tool_calls: [{ index: 0, function: { arguments: `${tail.length ? ` ${tail.join(' ')}` : ''}"}` } }] }),
    chunkLine({ tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name: 'site_search', arguments: JSON.stringify({ query: query2 }) } }] }),
    chunkLine({}, 'tool_calls'),
    'data: [DONE]\n\n',
  ].join('');
};

/** 只有 finish、没有任何内容（思维链吃光预算 / 空回答的真实形态） */
const emptySse = () => chunkLine({}, 'length') + 'data: [DONE]\n\n';

function sseResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** 永不出数据的 200 流（模拟首 token 迟迟不来） */
const hangResponse = () => new Response(new ReadableStream({ start() { /* never enqueues */ } }), {
  status: 200, headers: { 'content-type': 'text/event-stream' },
});

/**
 * 先流出一段正文，随后连接异常断开。
 * 时序必须真实：数据先送达并被下游消费，连接**随后**才断。provider 内部用 pipeThrough 解析 SSE，
 * 源一出错，TransformStream 队列里尚未被读走的 part 会被丢弃——「入队同一刻就出错」不是真实断流形态，
 * 那样连单消费者直接消费都会丢字。所以：第一次拉取给数据；第二次拉取等一个事件循环再出错。
 */
function brokenStreamResponse(firstText: string): Response {
  let pulls = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (pulls++ === 0) {
        controller.enqueue(enc().encode(chunkLine({ role: 'assistant', content: firstText })));
        return undefined;
      }
      return new Promise<void>(resolve => {
        setTimeout(() => {
          controller.error(new Error('upstream connection reset'));
          resolve();
        }, 5);
      });
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** 先出一块正文，随后一直挂起（不出数据也不结束）——模拟「正文流出途中」的上游 */
function slowThenHangResponse(firstText: string): Response {
  let pulls = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (pulls++ === 0) {
        controller.enqueue(enc().encode(chunkLine({ role: 'assistant', content: firstText })));
        return undefined;
      }
      return new Promise<void>(() => { /* hangs until cancelled */ });
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** 一块思维链（reasoning_content，智谱 / DeepSeek 风格；deepseek-flash 与 glm-4.x-flash 默认都开思考） */
const reasoningSse = (text: string, finish: string | null = null): string =>
  chunkLine({ role: 'assistant', content: '', reasoning_content: text }, finish) + 'data: [DONE]\n\n';

/** 思维链 + 正文（关掉思维链失败时的真实形态） */
const reasoningThenTextSse = (reasoning: string, text: string): string =>
  chunkLine({ role: 'assistant', content: '', reasoning_content: reasoning })
  + chunkLine({ role: 'assistant', content: text })
  + chunkLine({}, 'stop') + 'data: [DONE]\n\n';

/** 思维链涓流：每 intervalMs 吐一块 reasoning，很久才结束——模拟「只出思维链且很慢」的上游 */
function reasoningTrickleResponse(intervalMs = 10): Response {
  let sent = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream({
    start(controller) {
      timer = setInterval(() => {
        // 上限只是不让测试进程被泄漏的定时器拖住；按默认参数要 4 秒才结束，远晚于看门狗时限
        if (sent++ >= 400) { if (timer) clearInterval(timer); controller.close(); return; }
        controller.enqueue(enc().encode(chunkLine({ role: 'assistant', content: '', reasoning_content: '嗯' })));
      }, intervalMs);
    },
    cancel() { if (timer) clearInterval(timer); },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** Workers AI binding 返回的流（OpenAI 风格 SSE，与 workers-ai-provider 的解析器对得上） */
function workersAiStream(text: string): ReadableStream {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(enc().encode(textSse(text)));
      controller.close();
    },
  });
}

const errorResponse = (status: number) => new Response(JSON.stringify({ error: { message: 'upstream said no', code: '1305' } }), {
  status, headers: { 'content-type': 'application/json' },
});

/**
 * DeepSeek 官方的错误体是 OpenAI 形态——嵌套的 error 对象（不是硅基流动那种顶层的 { code, message, data }）。
 * 2027-01-01 实测：模型名错误 → 400 { error: { type: "invalid_request_error", code: "invalid_request_error",
 * message: "The supported API model names are …", param: null } }；Key 无效 → 401 { error: { type: "authentication_error",
 * code: "authentication_error", … } }。余额不足按官方文档是 402（Insufficient Balance）。
 * 402 / 429 的 code 与各家 message 的具体文字只是占位（没抓过原文）：failover 只按状态码归类，不依赖错误体的形状。
 */
const deepseekError = (status: number, code: string, message: string) => new Response(
  JSON.stringify({ error: { message, type: code, param: null, code } }), { status, headers: { 'content-type': 'application/json' } },
);
const DS_MODEL_ERROR = 'The supported API model names are …';
const DS_AUTH_ERROR = 'Authentication Fails, Your api key is invalid';
const DS_BALANCE_ERROR = 'Insufficient Balance';

/** 有 Key 的 provider 条目 id（与 llm-providers.ts 的 KEYED_PROVIDERS 一一对应） */
type KeyedProviderId = 'deepseek' | 'zhipu' | 'zhipu-4.5-flash';

interface UpstreamCall {
  provider: KeyedProviderId;
  url: string;
  body: Record<string, any>;
  auth: string | null;
  signal: AbortSignal | null | undefined;
}

type UpstreamHandler = (call: UpstreamCall, index: number) => Response | Promise<Response>;

/**
 * 一次上游请求属于哪个条目：DeepSeek 看主机；智谱两个条目（glm-4.7-flash / glm-4.5-flash）共用地址与 Key，
 * 只能按请求体的 model 区分。
 */
function routeUpstream(url: string, body: Record<string, any>): KeyedProviderId {
  if (url.includes('deepseek')) return 'deepseek';
  return body.model === 'glm-4.5-flash' ? 'zhipu-4.5-flash' : 'zhipu';
}

/**
 * mock 没有对应 handler 时发生的调用。路由写错（或被测代码调了不该调的条目）时，这个 Error 会被生产代码
 * 归类成一次普通的 provider 失败（api_error）吞掉——用例未必会响，所以单独记下来在结算时断言为零（Z3）。
 */
const unexpectedUpstreamCalls: string[] = [];

/**
 * 假 fetch：把每次请求路由到对应条目的 handler，并记录（含请求体与 abort 信号）。
 * 用例只给了 zhipu 的 handler 时，zhipu-4.5-flash 沿用它（「智谱」默认指整个家族：同地址、同 Key，
 * 端点级故障对两个模型一样）；需要让两个模型表现不同时，单独给 'zhipu-4.5-flash' 一个 handler。
 */
function mockUpstream(handlers: Partial<Record<KeyedProviderId, UpstreamHandler>>) {
  const calls: UpstreamCall[] = [];
  const impl = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
    const provider = routeUpstream(url, body);
    const call: UpstreamCall = { provider, url, body, auth: new Headers(init?.headers).get('authorization'), signal: init?.signal };
    const index = calls.filter(c => c.provider === provider).length;
    calls.push(call);
    const handler = handlers[provider] ?? (provider === 'zhipu-4.5-flash' ? handlers.zhipu : undefined);
    if (!handler) {
      unexpectedUpstreamCalls.push(`${provider} ${url} (model ${String(body.model)})`);
      throw new Error(`unexpected upstream call: ${url} (model ${String(body.model)})`);
    }
    return handler(call, index);
  };
  return { fetch: impl as unknown as typeof fetch, calls };
}

function parseSse(text: string): Array<Record<string, any>> {
  return text
    .split('\n')
    .filter(l => l.startsWith('data: '))
    .map(l => l.slice(6))
    .filter(d => d !== '[DONE]')
    .map(d => JSON.parse(d));
}

// ─── 请求体特征（mock 据此分步应答） ───

/** agent 流第 1 步的请求体特征：prepareStep 给它带了 tool_choice=required */
const isFirstStep = (body: Record<string, any>): boolean => body.tool_choice === 'required';
/** 无工具管线的请求体特征（作答步恢复 / Workers AI 兜底）：不带 tools */
const isToolless = (body: Record<string, any>): boolean => !Array.isArray(body.tools);
/**
 * agent 最后一步（禁用工具）的请求体特征：tool_choice=none。注意 tools 仍留在请求里——
 * SDK 不会因为 none 摘掉工具定义，模型照样看得见（这正是它会把调用写成正文的原因之一）。
 */
const isFinalAgentStep = (body: Record<string, any>): boolean => body.tool_choice === 'none';
/** 无工具管线（作答步恢复 / Workers AI 兜底）的请求体特征：不带 tools */
const isRecovery = (body: Record<string, any>): boolean => isToolless(body);
const systemOf = (body: Record<string, any>): string =>
  String((body.messages as Array<Record<string, any>>).find(m => m.role === 'system')?.content ?? '');

/**
 * 线上抓到的泄漏正文（2026-12-25）：最后一步禁用工具后，GLM 照着对话历史里的调用格式，
 * 把工具调用当正文写了出来。按 SSE 增量切开，开标记跨块。
 */
const LEAK_PARTS = ['<tool_call>site_search<arg_', 'key>query</arg_key><arg_value>11 月', ' AI 日报 融资名单</arg_value>', '</tool_call>'];
const leakSse = (parts: string[] = LEAK_PARTS): string =>
  parts.map(part => chunkLine({ role: 'assistant', content: part })).join('') + chunkLine({}, 'stop') + 'data: [DONE]\n\n';
/** 正文按给定增量涓流而出 */
const trickleSse = (parts: string[]): string =>
  parts.map(part => chunkLine({ role: 'assistant', content: part })).join('') + chunkLine({}, 'stop') + 'data: [DONE]\n\n';
/** 三步脚本：检索 → 再检索 → 最后一步泄漏标记；无工具的恢复请求用 recovery 应答 */
const leakOnFinalStep = (query2: string, recovery: string): UpstreamHandler => call => {
  if (isFirstStep(call.body)) return sseResponse(toolCallSse({ query: '融资' }, 'c1'));
  if (isFinalAgentStep(call.body)) return sseResponse(leakSse());
  if (isRecovery(call.body)) return sseResponse(textSse(recovery));
  return sseResponse(toolCallSse({ query: query2 }, 'c2'));
};

/**
 * 合规模型：第 1 步（tool_choice=required）调工具，之后（含无工具的恢复请求）直接作答。
 * 按请求体而不是调用次序分步——provider 失败 / 粘性切换都会让「第几次调用」错位。
 */
const polite = (answer: string, query = '融资'): UpstreamHandler => call =>
  sseResponse(isFirstStep(call.body) ? toolCallSse({ query }) : textSse(answer));

/** agent 流第 1 步调工具；之后 agent 步用 agentStep 应答，无工具的恢复请求用 recovery 应答 */
const scripted = (agentStep: UpstreamHandler, recovery: UpstreamHandler, query = '融资'): UpstreamHandler => (call, index) => {
  if (isFirstStep(call.body)) return sseResponse(toolCallSse({ query }));
  return isToolless(call.body) ? recovery(call, index) : agentStep(call, index);
};

const textOf = (chunks: Array<Record<string, any>>): string =>
  chunks.filter(c => c.type === 'text-delta').map(c => c.delta).join('');

const sourcesOf = (chunks: Array<Record<string, any>>): Array<Array<Record<string, any>>> =>
  chunks.filter(c => c.type === SOURCES_DATA_TYPE).map(c => c.data);

/** 工具结果里给模型看的全文（后续请求的 messages 里 role=tool 的 content） */
function toolResultTexts(body: Record<string, any>): string[] {
  return (body.messages as Array<Record<string, any>>).filter(m => m.role === 'tool').map(m => String(m.content));
}

/** 每个text part 的 id 与文本（按 text-start 出现顺序） */
function textPartsOf(chunks: Array<Record<string, any>>): Array<{ id: string; text: string }> {
  const parts: Array<{ id: string; text: string }> = [];
  const byId = new Map<string, { id: string; text: string }>();
  for (const c of chunks) {
    if (c.type === 'text-start') { const p = { id: c.id, text: '' }; byId.set(c.id, p); parts.push(p); }
    else if (c.type === 'text-delta') { const p = byId.get(c.id); if (p) p.text += c.delta; }
    else if (c.type === 'text-end') byId.delete(c.id);
  }
  return parts;
}

/** 超出开头暂扣窗口（LEAK_HOLD_CHARS = 32）的断流片段：确实下发给了客户端的半截正文 */
const LONG_FRAG = '这是一段已经超出开头暂扣窗口、确实下发给了客户端的半截正文，随后上游断流。';

const citedNumbers = (text: string): number[] =>
  [...text.matchAll(/^\[(\d+)\] /gm)].map(m => Number(m[1]));

/** 用 ai@7 真实的客户端状态机重放一条流（useChat 消费的就是 readUIMessageStream），返回最终消息的 parts 与错误 */
async function replayClient(chunks: Array<Record<string, any>>): Promise<{ errors: string[]; parts: Array<Record<string, any>> }> {
  const errors: string[] = [];
  let last: any = null;
  const stream = new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); } });
  try {
    // terminateOnError：遇到 error chunk 或任何结构错误时迭代直接抛出，而不是静默吞掉
    for await (const m of readUIMessageStream({ stream, onError: (e: unknown) => errors.push(String((e as Error)?.message ?? e)), terminateOnError: true })) last = m;
  } catch (error) {
    errors.push(String((error as Error)?.message ?? error));
  }
  return { errors, parts: last?.parts ?? [] };
}

// ─── 请求构造 ───

let ipSeq = 0;
const nextIp = () => `10.66.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;

interface AskReqOpts {
  messages?: unknown;
  payload?: unknown;
  rawBody?: string;
  /** 直接指定 body（如永不产出数据的流——验证「不读 body」）；给出时忽略 rawBody/payload */
  body?: RequestInit['body'];
  /** 追加/覆盖请求头（如 content-length） */
  headers?: Record<string, string>;
  lang?: string;
  origin?: string | null;
  method?: string;
  ip?: string;
  signal?: AbortSignal;
  noBody?: boolean;
}

function askRequest(opts: AskReqOpts = {}): Request {
  const url = new URL('http://localhost:3000/wiki/ask');
  if (opts.lang !== undefined) url.searchParams.set('lang', opts.lang);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'CF-Connecting-IP': opts.ip ?? nextIp(),
    ...opts.headers,
  };
  if (opts.origin != null) headers.Origin = opts.origin; // null = 不带 Origin 头
  const body = opts.noBody
    ? undefined
    : opts.body !== undefined
      ? opts.body
      : opts.rawBody ?? JSON.stringify(opts.payload ?? { messages: opts.messages ?? [{ role: 'user', content: '最近的融资' }] });
  // 流式 body 需要 duplex:'half'（Node/undici 的要求；TS 的 RequestInit 类型里没有这个键）
  const init: Record<string, unknown> = { method: opts.method ?? 'POST', headers, body, signal: opts.signal };
  if (typeof body === 'object' && body !== null && 'getReader' in body) init.duplex = 'half';
  return new Request(url.toString(), init as RequestInit);
}

async function ask(env: WikiAskEnv, opts: AskReqOpts = {}, options: WikiAskOptions = {}): Promise<{
  status: number; headers: Headers; text: string; json: () => any; logs: string[];
}> {
  const logs: string[] = [];
  const res = await handleWikiAsk(askRequest(opts), env, { log: m => logs.push(m), ...options });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: () => JSON.parse(text), logs };
}

const simpleMsg = (role: string, content: unknown) => ({ role, content });
const uiMsg = (id: string, role: string, parts: unknown[]) => ({ id, role, parts });
const uiText = (text: string) => ({ type: 'text', text });

async function main() {
  resetWikiAskStateForTests();

  // 不联网的结构性保证：全局 fetch 换成哨兵。任何漏注入 mock 的路径都会立刻失败，而不是悄悄打到真实上游
  let realNetworkAttempts = 0;
  (globalThis as any).fetch = async () => {
    realNetworkAttempts++;
    throw new Error('TEST GUARD: unexpected real network call');
  };

  // 无泄漏的结构性保证：全程不允许出现未处理的 Promise 拒绝
  // （ai@7 在「流中途出错」的某些消费方式下会留下未处理的拒绝——本模块的路径不该触发）
  const unhandled: unknown[] = [];
  process.on('unhandledRejection', reason => { unhandled.push(reason); });

  console.log('\n── 测试: 纯函数（extractQuestion / normalizeHistory / trimHistory / toModelMessages） ──\n');

  {
    const r1 = extractQuestion([simpleMsg('user', '第一问'), simpleMsg('assistant', '答'), simpleMsg('user', '  追问的问题  '), simpleMsg('assistant', '未完成')]);
    assert(!!r1.ok && r1.question === '追问的问题' && r1.history.length === 2, `1a. 取最后一条 user 消息（即使其后还有 assistant；history = 其之前的消息），实际 ${JSON.stringify(r1)}`);
    const r2 = extractQuestion([simpleMsg('assistant', '只有回答')]);
    assert(!r2.ok && r2.code === 'QUESTION_INVALID', `1b. 无 user 消息 → QUESTION_INVALID，实际 ${JSON.stringify(r2)}`);
    const r3 = extractQuestion([simpleMsg('user', ' a ')]);
    assert(!r3.ok && r3.code === 'QUESTION_INVALID', '1c. 过短（<2）→ QUESTION_INVALID');
    const r4 = extractQuestion([simpleMsg('user', '长'.repeat(201))]);
    assert(!r4.ok && r4.code === 'QUESTION_INVALID', '1d. 过长（>200）→ QUESTION_INVALID');
    assert(extractQuestion([simpleMsg('user', '长'.repeat(200))]).ok, '1e. 恰好 200 字符可接受');
    const r5 = extractQuestion([uiMsg('u1', 'user', [{ type: 'file', url: 'x' }, uiText('带附件的'), uiText('问题')])]);
    assert(!!r5.ok && r5.question === '带附件的\n问题', `1f. UI 消息取 parts 里 text 拼接，文件 part 忽略，实际 ${JSON.stringify(r5)}`);
    const r6 = extractQuestion([uiMsg('u1', 'user', [{ type: 'file', url: 'x' }])]);
    assert(!r6.ok && r6.code === 'QUESTION_INVALID', '1g. 只有文件 part 没有文本 → 视为问题缺失');
  }

  {
    const turns = normalizeHistory([
      simpleMsg('system', '你是一个助手'),
      simpleMsg('user', '第一问'),
      { role: 'tool', content: 'SHOULD_NOT_APPEAR' },
      simpleMsg('assistant', '   '),
      uiMsg('a1', 'assistant', [{ type: 'tool-site_search', input: { query: '融资' }, output: { query: '融资', hitCount: 3 } }, uiText('这是回答')]),
    ]);
    assert(turns.length === 2 && turns[0].role === 'user' && turns[0].text === '第一问', `2a. system/tool 角色与空文本消息被丢弃，实际 ${JSON.stringify(turns)}`);
    assert(turns[1].text === '这是回答\n（已用站内检索查询：融资）', `2b. assistant 的 tool part 压成一句话摘要，实际 ${JSON.stringify(turns[1])}`);
    assert(!JSON.stringify(turns).includes('hitCount'), '2c. tool part 的 output 不进历史');
    const turns2 = normalizeHistory([simpleMsg('user', [{ type: 'text', text: '片段式' }])]);
    assert(turns2.length === 1 && turns2[0].text === '片段式', '2d. content 为 text 片段数组也可取文本');
  }

  {
    const t = (role: 'user' | 'assistant', text: string): ChatTurn => ({ role, text });
    const eight = Array.from({ length: 8 }, (_, i) => t(i % 2 === 0 ? 'user' : 'assistant', `消息${i}`));
    const kept = trimHistory(eight);
    assert(kept.length === 6 && kept[0].text === '消息2' && kept[5].text === '消息7', `3a. >6 条 → 保留最近 6 条且顺序不变，实际 ${JSON.stringify(kept.map(k => k.text))}`);
    const kept2 = trimHistory([t('user', '甲'.repeat(2000)), t('assistant', '乙'.repeat(1500)), t('user', '短')]);
    assert(kept2.length === 2 && kept2[0].text.startsWith('乙') && kept2[1].text === '短', `3b. >3000 字 → 丢最旧，实际 ${kept2.map(k => k.text.length)}`);
    assert(trimHistory([t('assistant', '巨'.repeat(3001))]).length === 0, '3c. 最新一条就超预算 → 全部丢弃');
    assert(trimHistory([t('user', 'a'.repeat(1500)), t('assistant', 'b'.repeat(1500))]).length === 2, '3d. 恰好 3000 字保留');
  }

  {
    const mm = toModelMessages([{ role: 'user', text: '第一问' }, { role: 'assistant', text: '答' }], '第二问');
    assert(mm.length === 3 && mm[2].role === 'user' && JSON.stringify(mm[2].content) === JSON.stringify([{ type: 'text', text: '第二问' }]), '4a. 历史在前，末尾为当前问题');
    assert(mm.every(m => m.role !== 'tool'), '4b. 模型消息里没有 tool 角色（检索结果不回传）');
  }

  console.log('\n── 测试: 来源表 / RAG 上下文 / 日上限计数 ──\n');

  {
    const hit = (slug: string, type: 'article' | 'wiki', text = '正文'): SiteHit => ({
      slug, title: `T-${slug}`, path: '', nodeToken: '', chunkIdx: 0, score: 0.9, type,
      url: `/zh/${type}/${slug}`, chunkText: text, chunkHeading: '甲 › 乙',
    });
    const table = new SourceTable();
    const a1 = table.register(hit('a', 'article'));
    const a2 = table.register(hit('a', 'article'));
    assert(!!a1 && !!a2 && a1.n === 1 && a2.n === 1 && table.size === 1, '5a. 同文档去重、编号稳定');
    const w = table.register(hit('a', 'wiki'));
    assert(!!w && w.n === 2, '5b. 跨 type 同 slug 不合并（type:slug 去重）');
    for (let i = 0; i < 12; i++) table.register(hit(`x${i}`, 'wiki'));
    assert(table.size === 10 && table.register(hit('overflow', 'wiki')) === null, '5c. 唯一来源上限 10，超出返回 null');
    assert(table.list().map(e => e.n).join(',') === '1,2,3,4,5,6,7,8,9,10', '5d. 来源表按编号顺序输出');

    const hits: SiteHit[] = [
      { ...hit('one', 'article'), category: 'ai-daily', chunkText: '一'.repeat(800) },
      { ...hit('two', 'wiki'), chunkText: '' },
      { ...hit('three', 'wiki'), chunkText: '第三条正文' },
    ];
    const t2 = new SourceTable();
    const entries = buildContextEntries(hits, t2);
    assert(entries.length === 2 && entries[0].n === 1 && entries[1].n === 2, `6a. 跳过无正文的条目，编号连续，实际 ${JSON.stringify(entries.map(e => e.n))}`);
    assert(entries[0].text.length === 500, `6b. 块正文截到 500 字，实际 ${entries[0].text.length}`);
    assert(entries[0].category === 'ai-daily' && !('category' in entries[1]), '6c. category 仅 article 携带');
    const text = formatContextForModel(entries);
    assert(text.startsWith('[1] T-one｜文章（分类：ai-daily）｜位置：甲 › 乙｜链接：/zh/article/one\n'), `6d. 每条以 [编号] 开头，实际 ${text.slice(0, 80)}`);
    assert(citedNumbers(text).join(',') === '1,2' && formatContextForModel([]) === '（未检索到任何站内内容）', '6e. 编号可解析；空结果有明确文案');
  }

  {
    const noon = Date.UTC(2026, 11, 25, 12);
    assert(takeDailySlot(2, noon) && takeDailySlot(2, noon) && !takeDailySlot(2, noon), '7a. 超过当日上限返回 false');
    assert(takeDailySlot(2, Date.UTC(2026, 11, 26, 0, 0, 1)), '7b. 次日（UTC）重置');
    assert(secondsToNextUtcDay(noon) === 43200 && secondsToNextUtcDay(Date.UTC(2026, 11, 25, 23, 59, 59)) === 1, '7c. Retry-After = 距下一个 UTC 零点秒数');
  }

  console.log('\n── 测试: 请求校验（400 / 413 / 405） ──\n');

  {
    const ai = mockAIBinding();
    const up = mockUpstream({ zhipu: () => sseResponse(textSse('不应被调用')) });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, BOTH_KEYS, mockR2(BASE_R2));

    const cases: Array<[string, AskReqOpts, number, string]> = [
      ['8a. 坏 JSON', { rawBody: '{not json' }, 400, 'INVALID_REQUEST'],
      ['8b. body 是数组', { rawBody: '[1,2]' }, 400, 'INVALID_REQUEST'],
      ['8c. body 是 null', { rawBody: 'null' }, 400, 'INVALID_REQUEST'],
      ['8d. messages 缺失', { payload: { prompt: 'x' } }, 400, 'INVALID_REQUEST'],
      ['8e. messages 空数组', { payload: { messages: [] } }, 400, 'INVALID_REQUEST'],
      ['8f. messages 非数组', { payload: { messages: '你好' } }, 400, 'INVALID_REQUEST'],
      ['8g. 无 user 消息', { payload: { messages: [simpleMsg('assistant', 'x')] } }, 400, 'QUESTION_INVALID'],
      ['8h. 问题过短', { payload: { messages: [simpleMsg('user', ' a ')] } }, 400, 'QUESTION_INVALID'],
      ['8i. 问题过长', { payload: { messages: [simpleMsg('user', '长'.repeat(201))] } }, 400, 'QUESTION_INVALID'],
      ['8j. 问题为空', { payload: { messages: [simpleMsg('user', '')] } }, 400, 'QUESTION_INVALID'],
    ];
    for (const [label, opts, status, code] of cases) {
      const r = await ask(env, opts);
      const body = r.json();
      assert(r.status === status && body.code === code && typeof body.error === 'string', `${label}，实际 ${r.status} ${r.text}`);
    }
    const big = await ask(env, { rawBody: JSON.stringify({ messages: [simpleMsg('user', '问'.repeat(40 * 1024))] }) });
    assert(big.status === 413 && big.json().code === 'PAYLOAD_TOO_LARGE', `8k. 超大请求体 → 413 PAYLOAD_TOO_LARGE，实际 ${big.status}`);
    const get = await ask(env, { method: 'GET', noBody: true });
    assert(get.status === 405 && get.json().code === 'METHOD_NOT_ALLOWED', `8l. 非 POST → 405，实际 ${get.status}`);
    assert(up.calls.length === 0 && ai.runs.length === 0, `8m. 校验失败不触发任何上游调用 / 检索，实际 upstream=${up.calls.length} ai=${ai.runs.length}`);
  }

  console.log('\n── 测试: CORS / lang ──\n');

  {
    const ai = mockAIBinding();
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding);
    const preflight = await handleWikiAsk(askRequest({ origin: 'https://lizizai.xyz', method: 'OPTIONS', noBody: true }), env);
    const methods = preflight.headers.get('Access-Control-Allow-Methods') ?? '';
    assert(preflight.status === 204 && preflight.headers.get('Access-Control-Allow-Origin') === 'https://lizizai.xyz', `9a. 预检 204 + ACAO 回显，实际 ${preflight.status}`);
    assert(methods.includes('POST') && methods.includes('OPTIONS'), `9b. Allow-Methods 含 POST，实际 "${methods}"`);
    assert(preflight.headers.get('Access-Control-Allow-Headers') === 'Content-Type', '9c. Allow-Headers = Content-Type（与 /wiki/search 同一套）');
    const evil = await handleWikiAsk(askRequest({ origin: 'https://evil.example', method: 'OPTIONS', noBody: true }), env);
    assert(evil.status === 204 && evil.headers.get('Access-Control-Allow-Origin') === null, '9d. 非白名单 Origin：预检仍 204 但不回 ACAO');
    const noOrigin = await handleWikiAsk(askRequest({ origin: null, method: 'OPTIONS', noBody: true }), env);
    assert(noOrigin.status === 204 && noOrigin.headers.get('Access-Control-Allow-Origin') === null, '9e. 无 Origin（curl/SSR）不回 ACAO');
    const local = await handleWikiAsk(askRequest({ origin: 'http://localhost:3001', method: 'OPTIONS', noBody: true }), env);
    assert(local.headers.get('Access-Control-Allow-Origin') === 'http://localhost:3001', '9f. 本地 dev（任意端口）在白名单内');
  }

  {
    const ai = mockAIBinding(() => workersAiStream('兜底回答'));
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding);
    const ok = await ask(env, { origin: 'https://www.lizizai.xyz' });
    assert(ok.status === 200 && (ok.headers.get('content-type') ?? '').startsWith('text/event-stream'), `10a. 流式响应 content-type，实际 ${ok.headers.get('content-type')}`);
    assert(ok.headers.get('Access-Control-Allow-Origin') === 'https://www.lizizai.xyz' && (ok.headers.get('Access-Control-Allow-Methods') ?? '').includes('POST'), '10b. SSE 响应带 CORS 头');
    assert(ok.headers.get('x-vercel-ai-ui-message-stream') === 'v1' && ok.headers.get('cache-control') === 'no-cache', '10c. AI SDK UI message stream 响应头');
    assert(ok.text.trimEnd().endsWith('data: [DONE]'), '10d. SSE 以 [DONE] 收尾');
    const evil = await ask(env, { origin: 'https://evil.example' });
    assert(evil.status === 200 && evil.headers.get('Access-Control-Allow-Origin') === null, '10e. 非白名单 Origin 的 SSE 不回 ACAO');
  }

  {
    const ai = mockAIBinding();
    const up = mockUpstream({ zhipu: polite('ok') });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    await ask(env, { lang: 'en' }, { fetch: up.fetch });
    const first = up.calls[0];
    assert(!!first && first.url === 'https://open.bigmodel.cn/api/paas/v4/chat/completions', `11a. 请求打到智谱 chat/completions，实际 ${first?.url}`);
    assert(String(first?.body.messages[0].content).includes('Answer in English'), '11b. lang=en → 英文系统提示');
    await ask(env, { lang: 'fr' }, { fetch: up.fetch });
    assert(String(up.calls[2]?.body.messages[0].content).includes('用中文回答'), `11c. lang 非白名单值（fr）→ 回落中文，实际 ${JSON.stringify(up.calls.map(c => c.body.messages[0]?.content?.slice(0, 12)))}`);
    assert(up.calls.length === 4 && realNetworkAttempts === 0, `11d. 全程只走 mock 上游（每个请求 = 检索步 + 回答步），实际 upstream=${up.calls.length} real=${realNetworkAttempts}`);
  }

  console.log('\n── 测试: 限流（5/min 独立桶）与每日软上限 ──\n');

  {
    // 无 Key + binding 不出流 → Workers AI 阶段空回答 → 降级 JSON：最省事的成功路径
    const ai = mockAIBinding();
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding);
    const ip = '10.66.9.9';
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await ask(env, { ip })).status);
    const sixth = await ask(env, { ip });
    assert(statuses.join(',') === '200,200,200,200,200', `12a. 前 5 次通过，实际 ${statuses.join(',')}`);
    assert(sixth.status === 429 && sixth.json().code === 'RATE_LIMITED' && sixth.headers.get('Retry-After') === '60', `12b. 第 6 次 429 + RATE_LIMITED + Retry-After: 60，实际 ${sixth.status} ${sixth.text} ${sixth.headers.get('Retry-After')}`);
    assert((sixth.headers.get('content-type') ?? '').startsWith('application/json') && typeof sixth.json().error === 'string', '12c. 429 是 { error, code } JSON');

    // 与 /wiki/search 的桶独立：ask 桶已耗尽的同一 IP 仍可搜索
    const s = await handleWikiSearch(new Request('http://localhost:3000/wiki/search?q=测试关键词&lang=zh', { headers: { 'CF-Connecting-IP': ip } }), env);
    assert(s.status === 200, `12d. ask 桶耗尽不影响 /wiki/search（独立桶），实际 ${s.status}`);
    // 反向：搜索桶耗尽的 IP 仍可问答
    const ip2 = '10.66.9.10';
    for (let i = 0; i < 12; i++) {
      await handleWikiSearch(new Request('http://localhost:3000/wiki/search?q=测试关键词&lang=zh', { headers: { 'CF-Connecting-IP': ip2 } }), env);
    }
    const a = await ask(env, { ip: ip2 });
    assert(a.status === 200, `12e. 搜索桶耗尽不影响 /wiki/ask，实际 ${a.status}`);
    // 校验失败（400）在限流之前返回，不消耗额度
    const ip3 = '10.66.9.11';
    for (let i = 0; i < 5; i++) await ask(env, { ip: ip3, rawBody: '{bad' });
    assert((await ask(env, { ip: ip3 })).status === 200, '12f. 校验失败（400）不消耗限流额度');
  }

  {
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding);
    const statuses: number[] = [];
    let lastRetryAfter: string | null = null;
    for (let i = 0; i < 4; i++) {
      const r = await ask(env, {}, { dailyCap: 3 });
      statuses.push(r.status);
      lastRetryAfter = r.headers.get('Retry-After');
    }
    const retryAfter = Number(lastRetryAfter);
    assert(statuses.join(',') === '200,200,200,429', `13a. 超过日上限 → 429，实际 ${statuses.join(',')}`);
    assert(retryAfter >= 1 && retryAfter <= 86400, `13b. Retry-After 为距下一 UTC 零点秒数，实际 ${lastRetryAfter}`);
    assert(ai.runs.filter(r => (r.inputs as { stream?: unknown }).stream === true).length === 3, `13c. 被拒的请求不触发 LLM 调用，实际 ${ai.runs.length}`);
    resetWikiAskStateForTests();
  }

  console.log('\n── 测试: failover —— 首个内容事件之前失败 → 切下一家（mock fetch → 真实 openai-compatible provider） ──\n');

  const ZHIPU_URL = 'https://open.bigmodel.cn/api/paas/v4/chat/completions';
  // DeepSeek 官方：OpenAI 兼容，但 base URL 是 https://api.deepseek.com——路径**没有** /v1 段（2027-01-01 实测；
  // openai-compatible 只在 baseURL 后面拼 /chat/completions，不会自动补版本段）
  const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';

  {
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const up = mockUpstream({ deepseek: () => errorResponse(429), zhipu: polite('备用回答') });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, BOTH_KEYS);
    const r = await ask(env, {}, { fetch: up.fetch });
    assert(r.status === 200 && textOf(parseSse(r.text)) === '备用回答', `14a. 首家 429 → 切到智谱并流式返回，实际 ${r.status} ${textOf(parseSse(r.text))}`);
    assert(up.calls.map(c => c.provider).join(',') === 'deepseek,zhipu,zhipu', `14b. 顺序 DeepSeek → 智谱（一次成功的问答 = 检索步 + 回答步），实际 ${up.calls.map(c => c.provider)}`);
    assert(up.calls[1].url === ZHIPU_URL && up.calls[1].auth === 'Bearer test-zhipu-key', '14c. 智谱用智谱的 Key 打智谱的地址');
    assert(up.calls[0].url === DEEPSEEK_URL && up.calls[0].auth === 'Bearer test-deepseek-key' && new URL(up.calls[0].url).host === 'api.deepseek.com', `14d. DeepSeek 用 DeepSeek 的 Key，打的是官方 api.deepseek.com（路径 /chat/completions、没有 /v1），实际 ${up.calls[0].url}`);
    assert(r.logs.some(l => l.includes('stage=agent provider=deepseek fail reason=http_429')), `14e. 日志记录切换原因，实际 ${JSON.stringify(r.logs)}`);
    assert(!r.text.includes('upstream said no') && !r.logs.some(l => l.includes('upstream said no')), '14f. 上游错误原文既不出站也不进日志');
    assert(!r.text.includes('test-zhipu-key') && !r.text.includes('test-deepseek-key'), '14g. 响应里不含 Key');
    assert(getLastGoodProviderIdForTests() === 'zhipu', '14h. 成功的一家成为 last-known-good');
  }

  {
    // 首步强制调工具下，「只有 finish、没有任何内容」= 模型没按要求调工具 → SDK 判为违规
    const cases: Array<[string, UpstreamHandler, string]> = [
      ['5xx（503）', () => errorResponse(503), 'http_503'],
      ['5xx（500）', () => errorResponse(500), 'http_500'],
      ['网络错误（fetch 抛错）', () => Promise.reject(new TypeError('fetch failed')), 'api_error'],
      ['鉴权错误 401', () => errorResponse(401), 'http_401'],
      ['鉴权错误 403', () => errorResponse(403), 'http_403'],
      ['404（模型不存在）', () => errorResponse(404), 'http_404'],
      ['408', () => errorResponse(408), 'http_408'],
      ['空回答（只有 finish，无任何内容）', () => sseResponse(emptySse()), 'tool_choice'],
    ];
    for (const [label, handler, reason] of cases) {
      resetWikiAskStateForTests();
      const ai = mockAIBinding();
      const up = mockUpstream({ deepseek: handler, zhipu: polite('备用回答') });
      const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, BOTH_KEYS);
      const r = await ask(env, {}, { fetch: up.fetch });
      const failLog = r.logs.find(l => l.includes('provider=deepseek fail'));
      assert(
        r.status === 200 && textOf(parseSse(r.text)) === '备用回答' && up.calls.length === 3 && !!failLog && failLog.includes(`reason=${reason}`),
        `15. ${label} → 切到智谱，实际 status=${r.status} calls=${up.calls.map(c => c.provider)} logs=${JSON.stringify(r.logs)}`
      );
    }
  }

  {
    resetWikiAskStateForTests();
    const upOnlyZhipu = mockUpstream({ zhipu: polite('ok') });
    await ask(makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, ZHIPU_ONLY), {}, { fetch: upOnlyZhipu.fetch });
    assert(upOnlyZhipu.calls.map(c => c.provider).join(',') === 'zhipu,zhipu', `16a. 只配智谱 Key → 只调智谱（glm-4.7-flash 一家就答上了，不涉及 4.5-flash），实际 ${upOnlyZhipu.calls.map(c => c.provider)}`);

    const upOnlyDs = mockUpstream({ deepseek: polite('ok') });
    await ask(makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, DEEPSEEK_ONLY), {}, { fetch: upOnlyDs.fetch });
    assert(upOnlyDs.calls.map(c => c.provider).join(',') === 'deepseek,deepseek', `16b. 只配 DeepSeek Key → 只调 DeepSeek，实际 ${upOnlyDs.calls.map(c => c.provider)}`);

    // Key 是空白串 → 视为未配置（不让一把空 Key 占掉一次尝试）
    const upBlank = mockUpstream({ zhipu: polite('ok') });
    const aiBlank = mockAIBinding();
    const rBlank = await ask(makeEnv(aiBlank, mockVectorize(aiBlank, DEFAULT_MATCHES).binding, { DEEPSEEK_API_KEY: '   ', ZHIPU_API_KEY: 'test-zhipu-key' }), {}, { fetch: upBlank.fetch });
    assert(rBlank.status === 200 && upBlank.calls.length === 2 && upBlank.calls.every(c => c.provider === 'zhipu'), `16c. 空白 Key 视为未配置，实际 ${rBlank.status} ${upBlank.calls.map(c => c.provider)}`);

    // 只配 ZHIPU_API_KEY = 两个条目（glm-4.7-flash、glm-4.5-flash，同地址同 Key，只是 model 不同）：
    // glm-4.7-flash 首调 429（2026-12-25 实测约五成）→ 在首内容之前切到 glm-4.5-flash
    resetWikiAskStateForTests();
    const aiChain = mockAIBinding();
    const upChain = mockUpstream({
      zhipu: () => errorResponse(429),
      'zhipu-4.5-flash': polite('4.5-flash 接管的回答'),
    });
    const envChain = makeEnv(aiChain, mockVectorize(aiChain, DEFAULT_MATCHES).binding, ZHIPU_ONLY);
    const rChain = await ask(envChain, {}, { fetch: upChain.fetch });
    const chainCalls = upChain.calls;
    assert(textOf(parseSse(rChain.text)) === '4.5-flash 接管的回答', `16d. glm-4.7-flash 首调 429 → 自动切 glm-4.5-flash（同一把 Key），实际 "${textOf(parseSse(rChain.text))}"`);
    assert(chainCalls.map(c => c.body.model).join(',') === 'glm-4.7-flash,glm-4.5-flash,glm-4.5-flash', `16e. 请求体的 model：先 glm-4.7-flash，之后两次（检索步 + 回答步）都是 glm-4.5-flash，实际 ${chainCalls.map(c => c.body.model).join(',')}`);
    assert(chainCalls.map(c => c.provider).join(',') === 'zhipu,zhipu-4.5-flash,zhipu-4.5-flash', `16e2. 两个条目在日志 / last-known-good 里是两个 provider id，实际 ${chainCalls.map(c => c.provider).join(',')}`);
    assert(chainCalls.every(c => c.url === ZHIPU_URL && c.auth === 'Bearer test-zhipu-key'), `16f. 两个条目打同一个地址、用同一把 Key，实际 ${JSON.stringify(chainCalls.map(c => [c.url, c.auth]))}`);
    const body45 = chainCalls[1]?.body ?? {}; // 实现回归时（没有切到 4.5-flash）下面用清晰的 FAIL 报出，而不是在这里抛异常
    assert(JSON.stringify(body45.thinking) === JSON.stringify({ type: 'disabled' }) && !('enable_thinking' in body45) && body45.tool_choice === 'required' && body45.stream === true && body45.max_tokens === 1024, `16g. glm-4.5-flash：thinking.type=disabled、不带 enable_thinking、首步 tool_choice=required、stream + max_tokens=1024，实际 ${JSON.stringify({ model: body45.model, thinking: body45.thinking, enable_thinking: body45.enable_thinking, tool_choice: body45.tool_choice })}`);
    assert(rChain.logs.some(l => l.includes('stage=agent provider=zhipu fail reason=http_429')) && rChain.logs.some(l => l.includes('stage=agent provider=zhipu-4.5-flash ok')), `16h. 日志用 provider id 区分两个智谱条目，实际 ${JSON.stringify(rChain.logs)}`);
    assert(getLastGoodProviderIdForTests() === 'zhipu-4.5-flash', '16i. 接管的一家成为 last-known-good');

    // 缺 ZHIPU_API_KEY（或为空白）→ 两个智谱条目一起跳过
    resetWikiAskStateForTests();
    const upNoZhipu = mockUpstream({ deepseek: polite('只有 DeepSeek') });
    const aiNoZhipu = mockAIBinding();
    const rNoZhipu = await ask(makeEnv(aiNoZhipu, mockVectorize(aiNoZhipu, DEFAULT_MATCHES).binding, { DEEPSEEK_API_KEY: 'test-deepseek-key', ZHIPU_API_KEY: '   ' }), {}, { fetch: upNoZhipu.fetch });
    assert(rNoZhipu.status === 200 && upNoZhipu.calls.length === 2 && upNoZhipu.calls.every(c => c.provider === 'deepseek'), `16j. 空白的 ZHIPU_API_KEY → 两个智谱条目都跳过（只调 DeepSeek），实际 ${upNoZhipu.calls.map(c => c.provider)}`);
    const upNoKey = mockUpstream({ deepseek: () => { throw new Error('TEST: no key configured'); } });
    const aiNoKey = mockAIBinding();
    const rNoKey = await ask(makeEnv(aiNoKey, mockVectorize(aiNoKey, DEFAULT_MATCHES).binding), {}, { fetch: upNoKey.fetch });
    assert(rNoKey.status === 200 && upNoKey.calls.length === 0 && rNoKey.logs.some(l => l.includes('stage=agent skipped (no API key configured)')), `16k. 一把 Key 都没有 → 三个条目全部跳过、直接进 Workers AI 兜底，实际 ${JSON.stringify(rNoKey.logs)}`);
    resetWikiAskStateForTests();
  }

  {
    // 粘性：成功的一家成为下次的起点。
    // 「智谱 down」= 端点级故障，glm-4.7-flash 与 glm-4.5-flash 一样会失败（只给 zhipu 的 handler，4.5-flash 沿用）
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const state = { deepseekDown: true, zhipuDown: false };
    const up = mockUpstream({
      deepseek: (call, index) => (state.deepseekDown ? errorResponse(429) : polite('DeepSeek 回答')(call, index)),
      zhipu: (call, index) => (state.zhipuDown ? errorResponse(500) : polite('智谱回答')(call, index)),
    });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, BOTH_KEYS);

    const r1 = await ask(env, {}, { fetch: up.fetch });
    assert(textOf(parseSse(r1.text)) === '智谱回答' && up.calls.map(c => c.provider).join(',') === 'deepseek,zhipu,zhipu', `17a. 第 1 次从 DeepSeek 开始、429 后切智谱，实际 ${up.calls.map(c => c.provider)}`);

    let from = up.calls.length;
    const r2 = await ask(env, {}, { fetch: up.fetch });
    assert(textOf(parseSse(r2.text)) === '智谱回答' && up.calls.slice(from).map(c => c.provider).join(',') === 'zhipu,zhipu', `17b. 粘性：智谱成功过 → 下次直接从智谱开始，实际 ${up.calls.slice(from).map(c => c.provider)}`);

    state.zhipuDown = true;
    state.deepseekDown = false;
    from = up.calls.length;
    const r3 = await ask(env, {}, { fetch: up.fetch });
    // 从 last-known-good（zhipu）起：zhipu → zhipu-4.5-flash → 越界回绕到 deepseek
    assert(textOf(parseSse(r3.text)) === 'DeepSeek 回答' && up.calls.slice(from).map(c => c.provider).join(',') === 'zhipu,zhipu-4.5-flash,deepseek,deepseek', `17c. 智谱这次失败（两个模型都失败）→ 按规范顺序试完再回绕到 DeepSeek，实际 ${up.calls.slice(from).map(c => c.provider)}`);
    assert(getLastGoodProviderIdForTests() === 'deepseek', '17d. last-known-good 更新为最近成功的一家');

    state.zhipuDown = false;
    from = up.calls.length;
    await ask(env, {}, { fetch: up.fetch });
    assert(up.calls.slice(from).map(c => c.provider).join(',') === 'deepseek,deepseek', `17e. 现在从 DeepSeek 开始，实际 ${up.calls.slice(from).map(c => c.provider)}`);

    assert(KEYED_PROVIDERS.map(p => `${p.id}(${p.model})`).join(' → ') === 'deepseek(deepseek-flash) → zhipu(glm-4.7-flash) → zhipu-4.5-flash(glm-4.5-flash)', `17f. 链的规范顺序 = deepseek(deepseek-flash) → zhipu(glm-4.7-flash) → zhipu-4.5-flash(glm-4.5-flash) → workers-ai（末位兜底不在 KEYED_PROVIDERS 里），实际 ${KEYED_PROVIDERS.map(p => `${p.id}(${p.model})`).join(' → ')}`);

    // 从链尾（zhipu-4.5-flash）起且它失败 → 回绕到链首
    resetWikiAskStateForTests();
    // 先让 zhipu-4.5-flash 成功一次（zhipu 首调失败 → 4.5-flash 接管），它成为 last-known-good
    const upWarm = mockUpstream({ zhipu: () => errorResponse(429), 'zhipu-4.5-flash': polite('4.5 的回答') });
    const aiWarm = mockAIBinding();
    await ask(makeEnv(aiWarm, mockVectorize(aiWarm, DEFAULT_MATCHES).binding, ZHIPU_ONLY), {}, { fetch: upWarm.fetch });
    assert(getLastGoodProviderIdForTests() === 'zhipu-4.5-flash', `17g. 链尾的 zhipu-4.5-flash 成功后成为 last-known-good，实际 ${getLastGoodProviderIdForTests()}`);
    // 同一个 isolate（last-known-good 保留）且两把 Key 都在：从 4.5-flash 开始；它这次失败 → 越界回绕到链首 deepseek
    const aiTail = mockAIBinding();
    const upTail = mockUpstream({ deepseek: polite('DeepSeek 回答'), 'zhipu-4.5-flash': () => errorResponse(429) });
    const rTail = await ask(makeEnv(aiTail, mockVectorize(aiTail, DEFAULT_MATCHES).binding, BOTH_KEYS), {}, { fetch: upTail.fetch });
    assert(textOf(parseSse(rTail.text)) === 'DeepSeek 回答' && upTail.calls.map(c => c.provider).join(',') === 'zhipu-4.5-flash,deepseek,deepseek', `17h. 从链尾开始、失败后回绕到链首，实际 ${upTail.calls.map(c => c.provider)}`);
    resetWikiAskStateForTests();

    // 线上 isolate 内存里可能还记着一个已经不在链里的 provider id：2027-01-01 硅基流动整体移除，旧 isolate 的
    // last-known-good 可能仍是 'siliconflow'（它随 isolate 存活，不随新代码部署重置）。陈旧 id 按「记不住」处理
    // → 回落到规范顺序（从链首 deepseek 起），不报错、不漏掉任何一家；随后被成功的一家覆盖
    resetWikiAskStateForTests();
    markProviderGood('siliconflow');
    const staleIdSet = getLastGoodProviderIdForTests() === 'siliconflow'; // 前置：陈旧 id 确实写进了 isolate 内存
    const upStale = mockUpstream({ deepseek: () => errorResponse(429), zhipu: polite('陈旧 id 回落后由智谱接管的回答') });
    const rStale = await ask(makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, BOTH_KEYS), {}, { fetch: upStale.fetch });
    assert(staleIdSet && textOf(parseSse(rStale.text)) === '陈旧 id 回落后由智谱接管的回答' && upStale.calls.map(c => c.provider).join(',') === 'deepseek,zhipu,zhipu', `17i. last-known-good 是已不在链里的 id（siliconflow）→ 从链首 deepseek 起按规范顺序尝试，实际 ${upStale.calls.map(c => c.provider)}`);
    assert(rStale.logs.some(l => l.includes('stage=agent provider=deepseek fail reason=http_429')) && getLastGoodProviderIdForTests() === 'zhipu', `17j. 陈旧 id 被成功的一家覆盖（下次从智谱开始），实际 ${JSON.stringify(rStale.logs)} last=${getLastGoodProviderIdForTests()}`);
    resetWikiAskStateForTests();
  }

  {
    // 首 token 超时：上游 200 但迟迟不出内容
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const up = mockUpstream({ deepseek: () => hangResponse(), zhipu: polite('超时后切换的回答') });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, BOTH_KEYS);
    const t0 = Date.now();
    const r = await ask(env, {}, { fetch: up.fetch, firstEventTimeoutMs: 40 });
    const elapsed = Date.now() - t0;
    assert(r.status === 200 && textOf(parseSse(r.text)) === '超时后切换的回答', `18a. 首 token 超时 → 切到智谱，实际 ${r.status} ${textOf(parseSse(r.text))}`);
    assert(elapsed < 5000, `18b. 没有真等 20 秒（注入 40ms），实际 ${elapsed}ms`);
    assert(r.logs.some(l => l.includes('provider=deepseek fail reason=timeout')), `18c. 日志 reason=timeout，实际 ${JSON.stringify(r.logs)}`);
    assert(!!up.calls[0].signal && up.calls[0].signal.aborted === true, '18d. 放弃时用 AbortController 取消了上游请求（不泄漏连接）');
  }

  {
    // 正文已流出后出错（Response 已提交，收不回来）：不能换 provider 重跑 agent；
    // 已流出的内容保留，随后用已检索到的上下文做无工具的恢复作答（新 text part 接在同一条流里）。
    // 只配 ZHIPU_API_KEY = 两个条目：恢复先试另一家（glm-4.5-flash，同一个 handler 沿用）
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const up = mockUpstream({
      zhipu: scripted(() => brokenStreamResponse(LONG_FRAG), () => sseResponse(textSse('恢复补全的答案[1]。'))),
    });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, ZHIPU_ONLY);
    const r = await ask(env, {}, { fetch: up.fetch });
    const chunks = parseSse(r.text);
    const types = chunks.map(c => c.type);
    assert(r.status === 200 && (r.headers.get('content-type') ?? '').startsWith('text/event-stream'), `19a. 仍是流式响应，实际 ${r.status} ${r.headers.get('content-type')}`);
    assert(up.calls.length === 3 && isToolless(up.calls[2].body), `19b. 提交后不再有第二个 agent 运行：第 3 次调用是无工具的恢复，实际 ${JSON.stringify(up.calls.map(c => [c.provider, Array.isArray(c.body.tools), c.body.tool_choice]))}`);
    assert(textOf(chunks) === `${LONG_FRAG}恢复补全的答案[1]。`, `19c. 已流出的内容保留，恢复答案接在其后，实际 "${textOf(chunks)}"`);
    assert(textPartsOf(chunks).map(p => p.text).join('|') === `${LONG_FRAG}|恢复补全的答案[1]。`, `19c2. 恢复答案是新的 text part（半截的那段先被闭合），实际 ${JSON.stringify(textPartsOf(chunks))}`);
    assert(types[0] === 'start' && types[types.length - 1] === 'finish' && types.filter(t => t === 'start' || t === 'finish').length === 2, `19d. start / finish 各恰好一次且 finish 在最后（恢复流自己的 start/finish 不下发），实际 ${types.filter(t => t === 'start' || t === 'finish').join(',')}`);
    assert(!chunks.some(c => c.type === 'error'), `19d2. 恢复成功 → 没有 error chunk，实际 ${JSON.stringify(chunks.filter(c => c.type === 'error'))}`);
    assert(!r.text.includes('upstream connection reset'), '19e. 上游错误原文不出站');
    assert(!r.text.includes('模型这次没有生成回答'), '19f. 恢复成功不再补兜底文案');
    assert(getLastGoodProviderIdForTests() === 'zhipu-4.5-flash', `19g. 恢复出内容的一家（这里是另一家 glm-4.5-flash）记为 last-known-good，实际 ${getLastGoodProviderIdForTests()}`);
    assert(r.logs.some(l => l.includes('stage=agent provider=zhipu interrupted reason=api_error detail=stream broke after HTTP 200')) && r.logs.some(l => l.includes('stage=recover reason=api_error attempt=zhipu-4.5-flash ok')), `19h. 日志可见「提交后中断 → 恢复」的来龙去脉（流在 200 之后断开不记成 http_200），实际 ${JSON.stringify(r.logs)}`);
    assert(sourcesOf(chunks).length === 1 && chunks.findIndex(c => c.type === 'text-delta') > chunks.findIndex(c => c.type === SOURCES_DATA_TYPE), '19i. 来源快照仍在所有正文之前');

    // 恢复的两个有 Key 候选都失败 → 已流出的内容保留，以固定文案的 error chunk 收尾（不补兜底文案）
    resetWikiAskStateForTests();
    const up2 = mockUpstream({
      zhipu: scripted(() => brokenStreamResponse(LONG_FRAG), () => errorResponse(503)),
    });
    const env2 = makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, ZHIPU_ONLY);
    const r2 = await ask(env2, {}, { fetch: up2.fetch });
    const chunks2 = parseSse(r2.text);
    const err2 = chunks2.find(c => c.type === 'error');
    // agent×2 + 恢复×2（zhipu-4.5-flash、zhipu 各一次）+ Workers AI 一次（mock 不出流）
    assert(up2.calls.length === 4 && up2.calls.slice(2).map(c => c.provider).join(',') === 'zhipu-4.5-flash,zhipu' && textOf(chunks2) === LONG_FRAG, `19j. 恢复失败：半截正文保留、有 Key 的候选各试一次即止，实际 calls=${up2.calls.length} ${up2.calls.map(c => c.provider).join(',')} text="${textOf(chunks2)}"`);
    assert(!!err2 && err2.errorText === '回答生成中断，请稍后重试。' && chunks2[chunks2.length - 1].type === 'error', `19k. 恢复失败 → 以固定文案的 error chunk 收尾，实际 ${JSON.stringify(err2)} tail=${chunks2[chunks2.length - 1].type}`);
    assert(!r2.text.includes('模型这次没有生成回答') && !r2.text.includes('upstream said no'), '19l. 出错的流不补兜底文案、不含上游原文');
    assert(r2.logs.some(l => l.includes('stage=recover reason=api_error exhausted attempts=3')), `19m. 日志记录恢复耗尽（有 Key 两个 + Workers AI），实际 ${JSON.stringify(r2.logs)}`);
    resetWikiAskStateForTests();
  }

  {
    // 判定阶段读走的 part 不会丢（ai@7 结果流可重放）
    const up = mockUpstream({ zhipu: polite('第一个字不会被看门狗吃掉') });
    const env = makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const r = await ask(env, {}, { fetch: up.fetch });
    assert(textOf(parseSse(r.text)) === '第一个字不会被看门狗吃掉', `20a. 首个内容 part 完整到达客户端，实际 "${textOf(parseSse(r.text))}"`);
    const types = parseSse(r.text).map(c => c.type);
    assert(types[0] === 'start' && types[types.length - 1] === 'finish', `20b. UI message stream 以 start 开头、finish 收尾，实际 ${types.join(',')}`);
    assert(types.filter(t => t === 'start').length === 1 && types.filter(t => t === 'finish').length === 1, `20c. 正常收尾的流：start 与 finish 各恰好一次（finish 截留后由调用方放在最后，不重复写），实际 ${types.filter(t => t === 'start' || t === 'finish').join(',')}`);
  }

  console.log('\n── 测试: 请求体形态 / 关闭思维链参数（经 transformRequestBody 透传进 chat/completions 请求体） ──\n');

  {
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const up = mockUpstream({ deepseek: () => errorResponse(429), zhipu: polite('ok') });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, BOTH_KEYS);
    const question = '十一月的日报提到了哪些融资？';
    await ask(env, { messages: [simpleMsg('user', question)] }, { fetch: up.fetch });

    const ds = up.calls[0].body;
    const zp = up.calls[1].body;
    assert(ds.model === 'deepseek-flash' && JSON.stringify(ds.thinking) === JSON.stringify({ type: 'disabled' }), `21a. DeepSeek：deepseek-flash + thinking.type=disabled（deepseek-flash 默认开思考、强度 high，关掉），实际 ${JSON.stringify({ model: ds.model, thinking: ds.thinking })}`);
    assert(!('enable_thinking' in ds), `21b. DeepSeek 不带 enable_thinking（那是硅基流动 / Workers AI 的参数形态，链里已没有硅基流动），实际 ${JSON.stringify(ds.enable_thinking)}`);
    assert(zp.model === 'glm-4.7-flash' && JSON.stringify(zp.thinking) === JSON.stringify({ type: 'disabled' }), `21c. 智谱：glm-4.7-flash + thinking.type=disabled，实际 ${JSON.stringify({ model: zp.model, thinking: zp.thinking })}`);
    assert(!('enable_thinking' in zp), '21d. 智谱不带 enable_thinking（有 Key 的三个条目关思维链的参数同形，都是 thinking.type=disabled）');

    for (const [label, body] of [['DeepSeek', ds], ['智谱', zp]] as const) {
      assert(body.stream === true && body.max_tokens === 1024, `22a. ${label}：stream=true、max_tokens=1024，实际 ${JSON.stringify({ stream: body.stream, max_tokens: body.max_tokens })}`);
      assert(Array.isArray(body.tools) && body.tools[0]?.function?.name === 'site_search', `22b. ${label}：声明 site_search 工具，实际 ${JSON.stringify(body.tools)}`);
      const roles = (body.messages as Array<Record<string, unknown>>).map(m => m.role).join(',');
      const last = body.messages[body.messages.length - 1];
      assert(roles === 'system,user' && last.content === question, `22c. ${label}：system 在最前、问题在最后，实际 ${roles} / ${JSON.stringify(last.content)}`);
      const sys = String(body.messages[0].content);
      assert(sys.includes('[1]') && sys.includes('未在站内内容中找到') && sys.includes('不要编造'), `22d. ${label}：系统提示含编号引用规则与「未找到/不编造」要求`);
    }
  }

  {
    // 幻觉防线的硬规则（2026-12-26 线上真实检索数据实测）：免费的 Qwen3-8B 面对「用 Python 写快速排序」
    // 3/3 用站外知识作答；把「不相关就只答未找到、知道答案也不能答」写硬之后 12/12 拒答，站内问题 6/6 仍正常作答。
    // agent 提示词、最后一步指令、无工具管线（恢复 / Workers AI 兜底）的提示词三处都必须带上这条规则
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    for (const [lang, hardRule, finalRule] of [
      ['zh', '即使你知道答案也绝不能作答', '先确认检索结果与问题直接相关'],
      ['en', 'Never answer from your own knowledge', 'First confirm the retrieved results really match the question'],
    ] as const) {
      const up = mockUpstream({ zhipu: leakOnFinalStep('融资 名单', '答案') });
      await ask(makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, ZHIPU_ONLY), { lang }, { fetch: up.fetch });
      const agentSystems = up.calls.filter(c => Array.isArray(c.body.tools)).map(c => systemOf(c.body));
      const toollessSystems = up.calls.filter(c => isToolless(c.body)).map(c => systemOf(c.body));
      assert(agentSystems.length === 3 && agentSystems.every(sys => sys.includes(hardRule)), `22e. ${lang}：agent 每一步的系统提示都带「不相关就拒答、知道答案也不能答」的硬规则，实际 ${agentSystems.map(s => s.includes(hardRule)).join(',')}`);
      assert(toollessSystems.length >= 1 && toollessSystems.every(sys => sys.includes(hardRule)), `22f. ${lang}：无工具管线（恢复 / 兜底）的提示词同样带硬规则，实际 ${toollessSystems.map(s => s.includes(hardRule)).join(',')}`);
      assert(agentSystems.some(sys => sys.includes(finalRule)), `22g. ${lang}：最后一步的指令要求先确认检索结果与问题相关`);
    }
  }

  console.log('\n── 测试: agent 循环（tool_call → 检索 → 回答）与来源 data part ──\n');

  {
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const r2 = mockR2(BASE_R2);
    const up = mockUpstream({
      zhipu: (_call, index) => sseResponse(index === 0 ? toolCallSse({ query: '十一月 融资' }, 'call_1') : textSse('根据[1]，答案是 42[2]。')),
    });
    const vec = mockVectorize(ai, DEFAULT_MATCHES);
    const env = makeEnv(ai, vec.binding, { ZHIPU_API_KEY: 'test-zhipu-key' }, r2);
    const r = await ask(env, {}, { fetch: up.fetch });
    const chunks = parseSse(r.text);

    assert(r.status === 200 && textOf(chunks) === '根据[1]，答案是 42[2]。', `23a. 最终回答完整到达，实际 ${r.status} "${textOf(chunks)}"`);
    assert(up.calls.length === 2, `23b. 两次 LLM 调用（检索步 + 回答步），实际 ${up.calls.length}`);

    const toolCall = chunks.find(c => c.type === 'tool-input-available');
    assert(!!toolCall && toolCall.toolName === 'site_search' && toolCall.input?.query === '十一月 融资', `23c. 前端可见 tool-call part（用于「正在检索：{query}」），实际 ${JSON.stringify(toolCall)}`);
    const toolOut = chunks.find(c => c.type === 'tool-output-available');
    assert(!!toolOut && JSON.stringify(toolOut.output) === JSON.stringify({ query: '十一月 融资', hitCount: 3 }), `23d. tool part 的 output 只有摘要，实际 ${JSON.stringify(toolOut?.output)}`);
    assert(!r.text.includes('文章甲的正文内容'), '23e. 检索到的块正文不出站（不会随历史回传）');

    const sourcesParts = chunks.filter(c => c.type === SOURCES_DATA_TYPE);
    assert(sourcesParts.length === 1 && sourcesParts[0].id === SOURCES_DATA_ID && sourcesParts[0].transient === undefined, `23f. 来源 data part：type=${SOURCES_DATA_TYPE}、固定 id、非 transient，实际 ${JSON.stringify(chunks.filter(c => String(c.type).startsWith('data-')).map(c => ({ type: c.type, id: c.id })))}`);
    const src = sourcesParts[0].data;
    assert(src.map((s: any) => s.n).join(',') === '1,2,3' && src.map((s: any) => s.title).join(',') === '文章-post-a,Wiki-doc-b,文章-post-c', `24a. 来源编号稳定递增 [1..n]、按命中顺序，实际 ${JSON.stringify(src.map((s: any) => [s.n, s.title]))}`);
    assert(src[0].url === '/zh/article/post-a' && src[0].category === 'ai-daily' && src[0].type === 'article' && src[0].chunkHeading === '今日概览 › 头部厂商动态', `24b. article 来源卡片字段，实际 ${JSON.stringify(src[0])}`);
    assert(src[1].url === '/zh/wiki/doc-b' && src[1].type === 'wiki' && !('category' in src[1]), `24c. wiki 来源不带 category，实际 ${JSON.stringify(src[1])}`);

    const firstTextIdx = chunks.findIndex(c => c.type === 'text-delta');
    const sourcesIdx = chunks.findIndex(c => c.type === SOURCES_DATA_TYPE);
    assert(sourcesIdx > -1 && sourcesIdx < firstTextIdx, `24d. 来源先于正文到达，实际 sources@${sourcesIdx} text@${firstTextIdx}`);

    // 检索确实发生：embed 用的是模型改写后的 query；topK 20；块读取 ≤ 6
    assert(ai.embedQueries.join(',') === '十一月 融资', `24e. 用模型改写后的查询做 embed，实际 ${JSON.stringify(ai.embedQueries)}`);
    assert(vec.getTopK() === 20, `24f. Vectorize topK=20（共享检索内核），实际 ${vec.getTopK()}`);
    const chunkReads = r2.readKeys.filter(k => k.endsWith('/chunks.json'));
    assert(chunkReads.length === 3 && chunkReads.length <= 6, `24g. 只读前 6 条命中的 chunks.json，实际 ${JSON.stringify(chunkReads)}`);

    // 模型看到的工具结果 = 第二个请求里 role=tool 的 content
    const toolTexts = toolResultTexts(up.calls[1].body);
    assert(toolTexts.length === 1, `25a. 工具结果作为 tool 消息回喂模型，实际 ${toolTexts.length}`);
    assert(toolTexts[0].includes('A0-文章甲的正文内容，讲融资。') && toolTexts[0].includes('B0-文档乙的正文内容，讲部署。'), '25b. 模型拿到检索到的块正文');
    assert(citedNumbers(toolTexts[0]).join(',') === '1,2,3', `25c. 模型可见的编号 = 前端来源表的编号，实际 ${citedNumbers(toolTexts[0])}`);
    const block3 = toolTexts[0].split('\n\n').find(b => b.startsWith('[3] ')) ?? '';
    assert(block3.length <= '[3] 文章-post-c｜文章（分类：notes）｜位置：笔记｜链接：/zh/article/post-c\n'.length + 500, `25d. 每块截到 500 字，实际 ${block3.length}`);
    assert(!JSON.stringify(up.calls[1].body.messages).includes('hitCount'), '25e. 回喂给模型的只有带编号的全文，不含 UI 摘要字段');
  }

  {
    // 两次检索：重复文档沿用原编号；同一请求内相同查询只检索一次
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const up = mockUpstream({
      zhipu: (_call, index) => sseResponse(index === 0 ? toolCallSse({ query: '融资' }, 'call_1') : index === 1 ? toolCallSse({ query: '部署' }, 'call_2') : textSse('综合[1][3]。')),
    });
    const vec = mockVectorize(ai, { 融资: [MATCH_A, MATCH_B], 部署: [MATCH_B, MATCH_C] });
    const env = makeEnv(ai, vec.binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const r = await ask(env, {}, { fetch: up.fetch });
    const chunks = parseSse(r.text);
    const parts = sourcesOf(chunks);

    assert(up.calls.length === 3, `26a. 三步（检索、再检索、回答），实际 ${up.calls.length}`);
    assert(parts.length === 2 && parts.every(p => Array.isArray(p)), `26b. 每次来源表变化下发一次快照，实际 ${parts.length}`);
    assert(chunks.filter(c => c.type === SOURCES_DATA_TYPE).every(c => c.id === SOURCES_DATA_ID), '26c. 快照使用同一 id（客户端原地覆盖 → 消息上恒为最新）');
    assert(parts[0].map((s: any) => `${s.n}:${s.title}`).join(',') === '1:文章-post-a,2:Wiki-doc-b', `26d. 第 1 次快照，实际 ${JSON.stringify(parts[0].map((s: any) => [s.n, s.title]))}`);
    assert(parts[1].map((s: any) => `${s.n}:${s.title}`).join(',') === '1:文章-post-a,2:Wiki-doc-b,3:文章-post-c', `26e. 第 2 次快照：已登记文档编号不变、新文档追加，实际 ${JSON.stringify(parts[1].map((s: any) => [s.n, s.title]))}`);
    const texts = toolResultTexts(up.calls[2].body);
    assert(texts.length === 2 && citedNumbers(texts[0]).join(',') === '1,2' && citedNumbers(texts[1]).join(',') === '2,3', `26f. 每次工具结果各自编号、重复文档沿用原编号，实际 ${JSON.stringify(texts.map(t => citedNumbers(t)))}`);
    assert(!texts[1].includes('文章-post-a'), '26g. 第 2 次工具结果只含该次命中');
    assert(textOf(chunks) === '综合[1][3]。', `26h. 最终回答，实际 "${textOf(chunks)}"`);
    assert(ai.embedQueries.join(',') === '融资,部署', `26i. 两个不同查询各检索一次，实际 ${JSON.stringify(ai.embedQueries)}`);

    // 相同查询只检索一次；来源表没变就不重发快照
    const ai2 = mockAIBinding();
    const up2 = mockUpstream({
      zhipu: (_call, index) => sseResponse(index === 0 ? toolCallSse({ query: '融资' }, 'c1') : index === 1 ? toolCallSse({ query: '融资' }, 'c2') : textSse('好')),
    });
    const env2 = makeEnv(ai2, mockVectorize(ai2, { 融资: [MATCH_A] }).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const r2 = await ask(env2, {}, { fetch: up2.fetch });
    assert(ai2.embedQueries.length === 1 && sourcesOf(parseSse(r2.text)).length === 1, `26j. 同一请求内相同查询只检索一次、快照不重发，实际 embed=${ai2.embedQueries.length} snapshots=${sourcesOf(parseSse(r2.text)).length}`);
  }

  {
    // 步数上限：模型一直要调工具
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const up = mockUpstream({ zhipu: () => sseResponse(toolCallSse({ query: '融资' }, 'call_x')) });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, ZHIPU_ONLY);
    const r = await ask(env, {}, { fetch: up.fetch });
    const chunks = parseSse(r.text);
    // agent 3 次（都在 zhipu）+ 恢复 2 次（两个智谱条目各一次，都是无工具请求）+ Workers AI 一次
    assert(up.calls.length === 5 && up.calls.slice(0, 3).every(c => c.provider === 'zhipu'), `27a. 一直要调工具 → agent 恰在第 3 步停（3 次 LLM 调用）+ 有 Key 的候选各 1 次无工具恢复，实际 ${up.calls.map(c => c.provider).join(',')}`);
    assert(up.calls[2].body.tool_choice === 'none', `27b. 最后一步强制 tool_choice=none（让模型必须作答），实际 ${JSON.stringify(up.calls[2].body.tool_choice)}`);
    assert(JSON.stringify([up.calls[0].body.tool_choice, up.calls[1].body.tool_choice]) === JSON.stringify(['required', 'auto']), `27c. 第 1 步 required、第 2 步不强制（SDK 在调过工具之后的步骤默认 auto），实际 ${JSON.stringify([up.calls[0].body.tool_choice, up.calls[1].body.tool_choice])}`);
    assert(up.calls.slice(3).every(c => isToolless(c.body)), `27c2. 第 4、5 次调用是不带工具的恢复，实际 ${JSON.stringify(up.calls.slice(3).map(c => [c.provider, c.body.tools]))}`);
    // mock 模型无视 tool_choice=none：ai@7 判为模型违规（ToolChoiceViolationError）→ 转入恢复；
    // 恢复请求里 mock 还是要调工具（无工具可调 → 一个字没有）→ Workers AI 也空 → 固定文案的 error chunk
    const err27 = chunks.find(c => c.type === 'error');
    assert(!!err27 && err27.errorText === '回答生成中断，请稍后重试。', `27d. 恢复也答不上来 → 以固定文案的 error chunk 收尾（不是空气泡），实际 ${JSON.stringify(err27)}`);
    assert(!r.text.includes('ToolChoiceViolation') && textOf(chunks) === '', '27e. SDK/上游错误名不出站、无半截正文');
    assert(ai.embedQueries.length === 1, `27f. 同一查询只检索一次，实际 ${ai.embedQueries.length}`);
    assert(sourcesOf(chunks).length === 1, `27g. 来源表未变化不重复下发，实际 ${sourcesOf(chunks).length}`);
    assert(r.logs.some(l => l.includes('interrupted reason=tool_choice')) && r.logs.some(l => l.includes('stage=recover reason=tool_choice')), `27h. 日志：违规 → 恢复，实际 ${JSON.stringify(r.logs.filter(l => l.includes('tool_choice')))}`);
  }

  {
    // 合规模型：前两步调工具，第三步（已禁用工具）作答
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const up = mockUpstream({
      zhipu: (_c, index) => sseResponse(index < 2 ? toolCallSse({ query: '融资' }, `call_${index}`) : textSse('第三步的最终回答[1]。')),
    });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const r = await ask(env, {}, { fetch: up.fetch });
    assert(up.calls.length === 3 && textOf(parseSse(r.text)) === '第三步的最终回答[1]。', `28a. 步数用满仍能作答，实际 calls=${up.calls.length} text="${textOf(parseSse(r.text))}"`);
    assert(!parseSse(r.text).some(c => c.type === 'error'), '28b. 合规模型不出 error chunk');
  }

  {
    // 某一步空回答后正常收尾（无 text、无 error）→ 先走恢复；恢复也空 → 兜底文案
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const up = mockUpstream({ zhipu: scripted(() => sseResponse(emptySse()), () => sseResponse(emptySse())) });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, ZHIPU_ONLY);
    const r = await ask(env, {}, { fetch: up.fetch });
    const chunks = parseSse(r.text);
    const t = textOf(chunks);
    // agent 2 次 + 恢复 2 次（两个智谱条目各一次）+ Workers AI 一次（mock 不出流）
    assert(up.calls.length === 4 && up.calls.slice(2).every(c => isToolless(c.body)) && t.includes('模型这次没有生成回答'), `28c. 正常收尾却无正文 → 先恢复（有 Key 的候选各一次）、恢复也空 → 兜底文案，实际 calls=${up.calls.length} text="${t}"`);
    assert(chunks[0].type === 'start' && chunks[chunks.length - 1].type === 'finish' && !chunks.some(c => c.type === 'error'), `28d. 流结构完整：start 开头、finish 收尾、无 error，实际 ${chunks.map(c => c.type).filter(t => t === 'start' || t === 'finish' || t === 'error').join(',')}`);
    const fb = chunks.findIndex(c => c.type === 'text-delta');
    assert(fb > -1 && fb < chunks.length - 1, '28e. 兜底文案在 finish 之前写入');
    assert(r.logs.some(l => l.includes('stage=recover reason=empty exhausted')), `28f. 日志：空回答 → 恢复耗尽，实际 ${JSON.stringify(r.logs)}`);

    // 同样的空回答，但恢复答上来了 → 用户拿到的是恢复答案，不是兜底文案
    resetWikiAskStateForTests();
    const up2 = mockUpstream({ zhipu: scripted(() => sseResponse(emptySse()), () => sseResponse(textSse('恢复给出的答案[2]。'))) });
    const env2 = makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const r2 = await ask(env2, {}, { fetch: up2.fetch });
    const chunks28 = parseSse(r2.text);
    assert(textOf(chunks28) === '恢复给出的答案[2]。' && !r2.text.includes('模型这次没有生成回答'), `28g. 空回答后恢复成功 → 恢复答案，实际 "${textOf(chunks28)}"`);
    // agent 流自己那次正常收尾的 finish 被 pump 截留（没写出去），恢复答案之后只写一次 finish
    const fin28 = chunks28.map(c => c.type).filter(t => t === 'start' || t === 'finish');
    assert(fin28.join(',') === 'start,finish' && chunks28[chunks28.length - 1].type === 'finish', `28h. 「正常收尾但无正文 → 恢复答上来」：start / finish 各恰好一次，实际 ${fin28.join(',')}`);
  }

  console.log('\n── 测试: Workers AI 兜底（无工具管线）/ 全链失败降级 ──\n');

  {
    resetWikiAskStateForTests();
    const ai = mockAIBinding(() => workersAiStream('兜底回答[1]。'));
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding); // 无 Key
    const r = await ask(env, {});
    const chunks = parseSse(r.text);
    const chatRuns = ai.runs.filter(x => (x.inputs as { stream?: unknown }).stream === true);
    assert(r.status === 200 && textOf(chunks) === '兜底回答[1]。', `29a. 无 Key → Workers AI 流式回答，实际 ${r.status} "${textOf(chunks)}"`);
    assert(chatRuns.length === 1 && chatRuns[0].model === '@cf/zai-org/glm-4.7-flash', `29b. 模型 id = @cf/zai-org/glm-4.7-flash，实际 ${JSON.stringify(chatRuns.map(c => c.model))}`);
    const inputs = chatRuns[0].inputs as Record<string, unknown>;
    assert(JSON.stringify(inputs.chat_template_kwargs) === JSON.stringify({ enable_thinking: false }), `29c. 关闭思维链：chat_template_kwargs.enable_thinking=false，实际 ${JSON.stringify(inputs.chat_template_kwargs)}`);
    assert(!('reasoning_effort' in inputs), '29d. 不发 reasoning_effort（该模型 schema 无此参数）');
    assert(inputs.stream === true && inputs.max_tokens === 1024 && inputs.tools === undefined, `29e. 流式、max_tokens=1024、无工具，实际 ${JSON.stringify({ stream: inputs.stream, max_tokens: inputs.max_tokens, tools: inputs.tools })}`);
    const sys = (inputs.messages as Array<Record<string, unknown>>)[0];
    assert(sys.role === 'system' && String(sys.content).includes('检索到的站内内容') && String(sys.content).includes('A0-文章甲的正文内容'), '29f. 原始问题预检索的上下文进了系统提示');
    assert(ai.embedQueries.length === 1 && ai.embedQueries[0] === '最近的融资', `29g. 整个请求只检索一次（用原始问题），实际 ${JSON.stringify(ai.embedQueries)}`);
    const firstText = chunks.findIndex(c => c.type === 'text-delta');
    assert(sourcesOf(chunks).length === 1 && sourcesOf(chunks)[0].length === 3 && chunks.findIndex(c => c.type === SOURCES_DATA_TYPE) < firstText, '29h. 来源快照先于正文下发');
    assert(r.logs.some(l => l.includes('stage=workers-ai provider=workers-ai ok')), `29i. 日志记录兜底阶段，实际 ${JSON.stringify(r.logs)}`);
    assert(getLastGoodProviderIdForTests() === null, '29j. Workers AI 不参与 last-known-good（只记有 Key 的链）');
    const types29 = chunks.map(c => c.type);
    assert(types29.filter(t => t === 'start').length === 1 && types29.filter(t => t === 'finish').length === 1 && types29[types29.length - 1] === 'finish', `29k. 兜底流正常收尾：start 与 finish 各恰好一次、finish 在最后，实际 ${types29.filter(t => t === 'start' || t === 'finish').join(',')}`);
    const startIdx = chunks.findIndex(c => c.type === 'start');
    const sourcesIdx = chunks.findIndex(c => c.type === SOURCES_DATA_TYPE);
    assert(startIdx >= 0 && sourcesIdx > startIdx, `29l. 来源快照排在 start 之后（早于 start 的 data part 会被客户端状态机丢弃），实际 start=${startIdx} sources=${sourcesIdx}`);
    // 2026-12-25 线上实测：兜底线的来源曾排在 start 之前，重放后最终消息里没有来源——必须用真实状态机守住
    const replayed29 = await replayClient(chunks);
    const srcParts29 = replayed29.parts.filter(p => p.type === SOURCES_DATA_TYPE);
    assert(replayed29.errors.length === 0 && srcParts29.length === 1 && Array.isArray(srcParts29[0].data) && srcParts29[0].data.length === 3, `29m. 真实客户端状态机重放：最终消息保留来源 part（3 条），实际 errors=${JSON.stringify(replayed29.errors)} parts=${replayed29.parts.map(p => p.type).join(',')}`);
  }

  {
    // 有 Key 的 provider 全失败 → 走 Workers AI 无工具管线（「智谱 down」对两个模型一样：只给 zhipu 的 handler）
    resetWikiAskStateForTests();
    const ai = mockAIBinding(() => workersAiStream('兜底接管'));
    const up = mockUpstream({ deepseek: () => errorResponse(429), zhipu: () => errorResponse(500) });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, BOTH_KEYS);
    const r = await ask(env, {}, { fetch: up.fetch });
    assert(r.status === 200 && textOf(parseSse(r.text)) === '兜底接管', `30a. 有 Key 的三个条目都失败 → Workers AI 接管，实际 ${r.status} "${textOf(parseSse(r.text))}"`);
    assert(up.calls.map(c => c.provider).join(',') === 'deepseek,zhipu,zhipu-4.5-flash' && ai.runs.some(x => (x.inputs as { stream?: unknown }).stream === true), `30b. 按规范顺序试完三个条目再进兜底，实际 ${up.calls.map(c => c.provider)}`);
    assert(r.logs.some(l => l.includes('provider=zhipu fail reason=http_500')) && r.logs.some(l => l.includes('provider=zhipu-4.5-flash fail reason=http_500')) && r.logs.some(l => l.includes('stage=workers-ai provider=workers-ai ok')), `30c. 日志可见阶段切换（两个智谱条目各一条），实际 ${JSON.stringify(r.logs)}`);
  }

  {
    // 全链失败 → 降级纯检索 JSON（与 /wiki/search 同形）
    resetWikiAskStateForTests();
    const ai = mockAIBinding(); // chat → 非流式空对象 → 空回答
    const up = mockUpstream({ deepseek: () => errorResponse(429), zhipu: () => errorResponse(503) });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, BOTH_KEYS);
    const r = await ask(env, { messages: [simpleMsg('user', '十一月的融资')] }, { fetch: up.fetch });
    const body = r.json();
    const embedAfterAsk = ai.embedQueries.length;
    assert(r.status === 200 && (r.headers.get('content-type') ?? '').startsWith('application/json'), `31a. 降级为 200 JSON（前端看 Content-Type 判别），实际 ${r.status} ${r.headers.get('content-type')}`);
    assert(body.aiEnabled === false && body.code === 'LLM_UNAVAILABLE' && body.total === 3 && body.results.length === 3, `31b. { aiEnabled:false, code, results, total }，实际 ${JSON.stringify({ ...body, results: body.results?.length })}`);
    const search = await handleWikiSearch(new Request(`http://localhost:3000/wiki/search?q=${encodeURIComponent('十一月的融资')}&lang=zh`, { headers: { 'CF-Connecting-IP': nextIp() } }), env);
    const searchBody = (await search.json()) as any;
    assert(JSON.stringify(body.results) === JSON.stringify(searchBody.results), `31c. results 与 /wiki/search 同一检索结果逐字段一致（含 snippet 清洗与长度），实际 ${JSON.stringify(body.results[0])}`);
    assert(body.results[0].snippet.length <= 120 && typeof body.results[0].url === 'string', '31d. 结果带 120 字以内的 snippet 与 url');
    assert(embedAfterAsk === 1, `31e. 全链失败只额外检索一次（兜底与降级共用同一份结果），实际 ${embedAfterAsk}`);
    assert(r.logs.some(l => l.includes('stage=degrade')), `31f. 日志记录降级，实际 ${JSON.stringify(r.logs)}`);
    assert(!r.text.includes('upstream said no'), '31g. 降级 JSON 不含上游错误原文');
    assert((await ask(env, { messages: [simpleMsg('user', '空结果问题')] }, { fetch: up.fetch })).status === 200, '31h. 降级后端点仍可用');
  }

  {
    // 检索也失败 → 503
    const brokenAi = {
      runs: [], embedQueries: [],
      binding: { run: async () => { throw new Error('workers ai down'); } },
    } as unknown as ReturnType<typeof mockAIBinding>;
    const env = makeEnv(brokenAi, mockVectorize(brokenAi, DEFAULT_MATCHES).binding);
    const r = await ask(env, {});
    assert(r.status === 503 && r.json().code === 'UNAVAILABLE', `32a. LLM 与检索同时失败 → 503 UNAVAILABLE，实际 ${r.status} ${r.text}`);
    assert(!r.text.includes('workers ai down'), '32b. 503 响应不含内部错误原文');
  }

  {
    // 检索本身失败（embed 挂了）而 Workers AI 对话可用：没有任何上下文可答 → 不做无工具兜底作答
    // （硬答只会得到一句「未在站内内容中找到」，把检索服务故障说成了「站内没有这部分内容」）→ 503，零对话调用
    const calls: string[] = [];
    const binding = {
      run: async (_model: string, inputs: Record<string, unknown>) => {
        if (inputs.stream === true) { calls.push('chat'); return workersAiStream('不该出现的「未在站内内容中找到」'); }
        calls.push('embed'); throw new Error('embed down');
      },
    };
    const fakeAi = { runs: [], embedQueries: [], binding } as unknown as ReturnType<typeof mockAIBinding>;
    const r = await ask(makeEnv(fakeAi, mockVectorize(fakeAi, DEFAULT_MATCHES).binding), {});
    assert(r.status === 503 && r.json().code === 'UNAVAILABLE', `32c. 检索失败时不做 Workers AI 兜底作答 → 503 UNAVAILABLE，实际 ${r.status} ${r.text}`);
    assert(calls.join(',') === 'embed', `32d. 只尝试了一次检索、零对话调用，实际 ${JSON.stringify(calls)}`);
    assert(r.logs.some(l => l.includes('stage=workers-ai pre-search fail stage=embed')) && r.logs.some(l => l.includes('stage=degrade retrieval also failed → 503')), `32e. 日志：预检索失败 → 503，实际 ${JSON.stringify(r.logs)}`);
  }

  console.log('\n── 测试: 两种请求形态 / history 进模型 / 客户端断开 ──\n');

  {
    const ai = mockAIBinding();
    const up = mockUpstream({ zhipu: polite('ok') });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });

    // useChat 原生形态：UIMessage[]（parts）
    const uiMessages = [
      uiMsg('u1', 'user', [uiText('第一问')]),
      uiMsg('a1', 'assistant', [{ type: 'tool-site_search', toolCallId: 't1', state: 'output-available', input: { query: '第一问' }, output: { query: '第一问', hitCount: 2 } }, uiText('第一答')]),
      uiMsg('u2', 'user', [uiText('第二问')]),
    ];
    const r1 = await ask(env, { payload: { id: 'chat-1', messages: uiMessages, trigger: 'submit-message', messageId: 'u2' } }, { fetch: up.fetch });
    const m1 = up.calls[0]?.body.messages ?? [];
    assert(r1.status === 200 && m1.length === 4 && m1[3]?.content === '第二问', `33a. UI 消息形态：system + 2 条历史 + 问题，实际 ${r1.status} ${JSON.stringify(m1.map((m: any) => m.role))}`);
    assert(m1[2]?.role === 'assistant' && m1[2]?.content === '第一答\n（已用站内检索查询：第一问）', `33b. 历史 tool part 压成摘要，实际 ${JSON.stringify(m1[2]?.content)}`);

    // 简单形态：{ role, content }
    const r2 = await ask(env, { payload: { messages: [simpleMsg('user', '旧问题'), simpleMsg('assistant', '旧回答'), simpleMsg('user', '新问题')] } }, { fetch: up.fetch });
    const m2 = up.calls[2]?.body.messages ?? []; // 每个请求占 2 次调用（检索步 + 回答步）
    assert(r2.status === 200 && m2.length === 4 && m2[1]?.content === '旧问题' && m2[3]?.content === '新问题', `33c. 简单形态同样可用，实际 ${JSON.stringify(m2.map((m: any) => m.role))}`);

    // history 端到端裁剪：10 条历史 → 只带最近 6 条
    const many = Array.from({ length: 10 }, (_, i) => simpleMsg(i % 2 === 0 ? 'user' : 'assistant', `轮次${i}`));
    await ask(env, { payload: { messages: [...many, simpleMsg('user', '当前问题')] } }, { fetch: up.fetch });
    const m3 = up.calls[4]?.body.messages ?? [];
    assert(m3.length === 8 && m3[1]?.content === '轮次4' && m3[7]?.content === '当前问题', `33d. >6 条历史 → 只带最近 6 条，实际 ${JSON.stringify(m3.map((m: any) => m.content ?? m.role))}`);

    // history 里混入超长消息：加上最旧一条就会超 3000 字 → 最旧的被丢、较新的保留
    const longHist = [simpleMsg('user', '很'.repeat(3000)), simpleMsg('assistant', '短回答'), simpleMsg('user', '追问')];
    await ask(env, { payload: { messages: [...longHist, simpleMsg('user', '现在的问题')] } }, { fetch: up.fetch });
    const m4 = up.calls[6]?.body.messages ?? [];
    const histChars = m4.slice(1, -1).reduce((s: number, m: any) => s + String(m.content).length, 0);
    assert(m4.length === 4 && m4[1]?.content === '短回答' && m4[2]?.content === '追问', `33e. 超预算的最旧消息被丢、较新的保留，实际 ${JSON.stringify(m4.map((m: any) => (m.content ?? m.role).slice(0, 8)))}`);
    assert(histChars <= 3000, `33f. 进模型的历史总字数 ≤3000，实际 ${histChars}`);
  }

  {
    // 客户端已断开：不读 body、不做任何上游调用
    const ai = mockAIBinding();
    const up = mockUpstream({ deepseek: () => sseResponse(textSse('x')), zhipu: () => sseResponse(textSse('x')) });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, BOTH_KEYS);
    const ac = new AbortController();
    ac.abort(new Error('client gone'));
    const res = await handleWikiAsk(askRequest({ signal: ac.signal }), env, { fetch: up.fetch });
    assert(res.status === 499 && up.calls.length === 0 && ai.runs.length === 0, `34a. 已断开的客户端 → 499 且零上游调用，实际 ${res.status} upstream=${up.calls.length} ai=${ai.runs.length}`);
  }

  {
    // 等首 token 期间客户端断开 → 取消上游、不切下一家
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const up = mockUpstream({ deepseek: () => hangResponse(), zhipu: () => sseResponse(textSse('不该被调用')) });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, BOTH_KEYS);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error('client gone')), 20);
    const logs: string[] = [];
    const res = await handleWikiAsk(askRequest({ signal: ac.signal }), env, { fetch: up.fetch, log: m => logs.push(m), firstEventTimeoutMs: 5000 });
    clearTimeout(timer);
    assert(res.status === 499, `34b. 等待首 token 时断开 → 499，实际 ${res.status}`);
    assert(up.calls.length === 1 && up.calls[0].provider === 'deepseek' && up.calls[0].signal?.aborted === true, `34c. 取消了在途的上游请求且不再切换，实际 ${up.calls.map(c => c.provider)} aborted=${up.calls[0]?.signal?.aborted}`);
    assert(logs.some(l => l.includes('reason=aborted')), `34d. 日志 reason=aborted，实际 ${JSON.stringify(logs)}`);
    resetWikiAskStateForTests();
  }

  {
    // 正文流出途中客户端断开 → 中止在途的上游请求，且不留未处理的拒绝
    // （第 1 步调工具；第 2 步先出一块正文再挂起——agent 流第 1 步的 text 不下发，所以正文必须出在第 2 步）
    resetWikiAskStateForTests();
    const up = mockUpstream({
      zhipu: call => (isFirstStep(call.body) ? sseResponse(toolCallSse({ query: '融资' }, 'c1')) : slowThenHangResponse(LONG_FRAG)),
    });
    const env = makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const ac = new AbortController();
    const logs: string[] = [];
    const res = await handleWikiAsk(askRequest({ signal: ac.signal }), env, { fetch: up.fetch, log: m => logs.push(m) });
    assert(res.status === 200 && (res.headers.get('content-type') ?? '').startsWith('text/event-stream'), `34e. 上游已出内容 → Response 已建立为 SSE，实际 ${res.status}`);
    const reader = res.body!.getReader();
    let received = '';
    // 读到第一段正文出现为止（流仍在进行中）
    while (!received.includes(LONG_FRAG)) {
      const { done, value } = await reader.read();
      if (done) break;
      received += new TextDecoder().decode(value);
    }
    assert(received.includes(LONG_FRAG), `34f. 客户端已收到部分正文，实际 "${received.slice(0, 200)}"`);
    ac.abort(new Error('client gone'));
    reader.cancel().catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert(up.calls.length === 2 && up.calls[1].signal?.aborted === true, `34g. 客户端断开后在途的上游请求被取消（AbortController），且不转入恢复，实际 calls=${up.calls.length} aborted=${up.calls[1]?.signal?.aborted}`);
    assert(!logs.some(l => l.includes('stage=recover')), `34g2. 断开后不做恢复，实际 ${JSON.stringify(logs)}`);
    assert(unhandled.length === 0, `34h. 断开不产生未处理的 Promise 拒绝，实际 ${unhandled.length}`);
    resetWikiAskStateForTests();
  }

  console.log('\n── 测试: 作答步恢复（提交后失败 → 用已检索到的上下文做无工具作答） ──\n');

  const chatRuns = (ai: ReturnType<typeof mockAIBinding>) => ai.runs.filter(x => (x.inputs as { stream?: unknown }).stream === true);
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const countTypes = (chunks: Array<Record<string, any>>, type: string) => chunks.filter(c => c.type === type).length;

  {
    // 2026-12-25 线上实测的真缺陷：第一步（工具调用 + 检索 + 来源下发）成功，第二步（作答）429 → 整条流以 error 收尾，
    // 用户只看到一句过渡语 +「回答生成中断」。现在：第二步失败后用第一步检索到的内容做无工具作答，答案接在同一条流里。
    // 只配 ZHIPU_API_KEY = 两个条目：恢复先试另一家（这里恰好是同 Key 的 glm-4.5-flash），一答上来就停
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const r2 = mockR2(BASE_R2);
    const up = mockUpstream({ zhipu: scripted(() => errorResponse(429), () => sseResponse(textSse('恢复给出的答案，依据[1]。'))) });
    const vec = mockVectorize(ai, DEFAULT_MATCHES);
    const env = makeEnv(ai, vec.binding, ZHIPU_ONLY, r2);
    const r = await ask(env, {}, { fetch: up.fetch });
    const chunks = parseSse(r.text);
    const types = chunks.map(c => c.type);

    assert(r.status === 200 && (r.headers.get('content-type') ?? '').startsWith('text/event-stream'), `35a. 仍是流式响应，实际 ${r.status} ${r.headers.get('content-type')}`);
    assert(textOf(chunks) === '恢复给出的答案，依据[1]。', `35b. 第二步 429 后答案由恢复补上，实际 "${textOf(chunks)}"`);
    assert(up.calls.map(c => `${c.provider}:${Array.isArray(c.body.tools) ? 'agent' : 'toolless'}`).join(',') === 'zhipu:agent,zhipu:agent,zhipu-4.5-flash:toolless', `35c. 两家时恢复顺序 = 另一家 → 刚失败的那家 → Workers AI；另一家（glm-4.5-flash）一次答上来就停，实际 ${up.calls.map(c => `${c.provider}:${Array.isArray(c.body.tools) ? 'agent' : 'toolless'}`).join(',')}`);
    const rec = up.calls[2].body;
    assert(!Array.isArray(rec.tools) && rec.tool_choice === undefined, `35d. 恢复请求不带工具，实际 tools=${JSON.stringify(rec.tools)} tool_choice=${JSON.stringify(rec.tool_choice)}`);
    const recSystem = String(rec.messages[0].content);
    assert(recSystem.includes('检索到的站内内容') && recSystem.includes('A0-文章甲的正文内容，讲融资。') && citedNumbers(recSystem).join(',') === '1,2,3', `35e. 恢复的上下文 = 第一步检索到的内容（带与来源表一致的编号），实际 ${JSON.stringify(recSystem.slice(0, 80))}`);
    assert(rec.messages.map((m: any) => m.role).join(',') === 'system,user' && rec.messages[rec.messages.length - 1].content === '最近的融资', '35f. 恢复请求 = 无工具系统提示 + 历史 + 问题');
    assert(ai.embedQueries.length === 1, `35g. 不重新检索（embed 仍只有工具那一次），实际 ${JSON.stringify(ai.embedQueries)}`);
    assert(r2.readKeys.filter(k => k.endsWith('/chunks.json')).length === 3, `35g2. 不重复读块，实际 ${JSON.stringify(r2.readKeys)}`);
    assert(types[0] === 'start' && types[types.length - 1] === 'finish' && countTypes(chunks, 'start') === 1 && countTypes(chunks, 'finish') === 1, `35h. start / finish 各恰好一次、finish 在最后（恢复流自己的不下发），实际 ${types.filter(t => t === 'start' || t === 'finish').join(',')}`);
    assert(countTypes(chunks, 'error') === 0, `35i. 恢复成功 → 没有 error chunk，实际 ${JSON.stringify(chunks.filter(c => c.type === 'error'))}`);
    assert(countTypes(chunks, 'tool-input-available') === 1 && countTypes(chunks, 'tool-output-available') === 1, `35j. 工具 part 只有一份（没有第二次 agent 运行），实际 ${countTypes(chunks, 'tool-input-available')}/${countTypes(chunks, 'tool-output-available')}`);
    assert(sourcesOf(chunks).length === 1 && sourcesOf(chunks)[0].map((s: any) => s.n).join(',') === '1,2,3' && chunks.findIndex(c => c.type === SOURCES_DATA_TYPE) < chunks.findIndex(c => c.type === 'text-delta'), '35k. 已下发的来源快照保留，且仍在所有正文之前');
    assert(r.logs.some(l => l.includes('stage=agent provider=zhipu interrupted reason=http_429 detail=HTTP 429')) && r.logs.some(l => l.includes('stage=recover reason=http_429 attempt=zhipu-4.5-flash ok')) && r.logs.some(l => l.includes('stage=recover reason=http_429 done attempt=zhipu-4.5-flash')), `35l. 日志：提交后中断原因 → 每次恢复尝试 → 结果，实际 ${JSON.stringify(r.logs)}`);
    assert(!r.text.includes('upstream said no') && !r.logs.some(l => l.includes('upstream said no')), '35m. 上游错误原文既不出站也不进日志');
    assert(getLastGoodProviderIdForTests() === 'zhipu-4.5-flash', `35n. 恢复出内容的一家（这里是另一家 glm-4.5-flash）记为 last-known-good，实际 ${getLastGoodProviderIdForTests()}`);
  }

  {
    // 三个有 Key 的条目 + Workers AI：Workers AI 恒为最后一个候选且必选；有 Key 的候选最多占 RECOVERY_MAX_ATTEMPTS - 1 = 2 个
    resetWikiAskStateForTests();
    const ai = mockAIBinding(() => workersAiStream('兜底恢复的答案[3]。'));
    const up = mockUpstream({
      deepseek: scripted(() => errorResponse(429), () => errorResponse(429)), // agent：第一步调工具、第二步 429；恢复（若被轮到）：再 429
      zhipu: () => errorResponse(500),
      'zhipu-4.5-flash': () => errorResponse(503),
    });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, BOTH_KEYS);
    const r = await ask(env, {}, { fetch: up.fetch });
    const chunks = parseSse(r.text);
    assert(textOf(chunks) === '兜底恢复的答案[3]。', `36a. 有 Key 的候选都答不上来 → Workers AI 恢复接管，实际 "${textOf(chunks)}"`);
    assert(up.calls.map(c => c.provider).join(',') === 'deepseek,deepseek,zhipu,zhipu-4.5-flash', `36b. 顺序：deepseek agent×2 → 智谱 glm-4.7-flash → 智谱 glm-4.5-flash（都是「其它家」，按规范顺序）；刚失败的 deepseek 不再重试，实际 ${up.calls.map(c => c.provider)}`);
    assert(chatRuns(ai).length === 1 && up.calls.filter(c => isToolless(c.body)).length === 2, `36c. 恢复共 3 次尝试（= 上限：其它两家 + Workers AI），实际 keyed=${up.calls.filter(c => isToolless(c.body)).length} workers-ai=${chatRuns(ai).length}`);
    const inputs = chatRuns(ai)[0]?.inputs as Record<string, unknown> | undefined; // 实现回归（Workers AI 被截掉）时为 undefined → 下面用清晰的 FAIL 报出
    assert(!!inputs && JSON.stringify(inputs.chat_template_kwargs) === JSON.stringify({ enable_thinking: false }) && inputs.tools === undefined && String((inputs.messages as Array<Record<string, unknown>> | undefined)?.[0]?.content ?? '').includes('文章甲的正文内容'), `36d. Workers AI 恢复请求：带检索上下文、关闭思维链、无工具，实际 ${JSON.stringify(inputs ? { chat_template_kwargs: inputs.chat_template_kwargs, tools: inputs.tools } : null)}`);
    const attempts = r.logs.flatMap(l => {
      const m = l.match(/stage=recover reason=(\S+) attempt=(\S+) (ok|fail)(?: reason=(\S+))?/);
      return m ? [`${m[1]} / ${m[2]} ${m[3]}${m[4] ? ` ${m[4]}` : ''}`] : [];
    });
    assert(attempts.join(' | ') === 'http_429 / zhipu fail http_500 | http_429 / zhipu-4.5-flash fail http_503 | http_429 / workers-ai ok', `36e. 每次恢复尝试一条日志（触发原因 + 候选 + 结果，不含上游原文），实际 ${JSON.stringify(r.logs.filter(l => l.includes('stage=recover')))}`);
    assert(getLastGoodProviderIdForTests() === 'deepseek', '36f. 恢复没答上来的两家不改写 last-known-good');
    // 三家有 Key 时，旧规则「其它家 → 刚失败的那家 → Workers AI 再截断」会把 Workers AI 截掉；现在它必选、且排在最后。
    // 只看「尝试」日志（attempt=<id> ok|fail），不含 start / done / exhausted 那几行
    const recoverAttempts = r.logs.filter(l => /stage=recover reason=\S+ attempt=\S+ (ok|fail)/.test(l));
    assert(recoverAttempts.length === 3 && recoverAttempts[2].includes('attempt=workers-ai') && !recoverAttempts.some(l => l.includes('attempt=deepseek')), `36f2. 三家有 Key：恢复候选 = [其它家×2, Workers AI]——Workers AI 仍在列且排最后，被挤掉的是刚失败的 deepseek，实际 ${JSON.stringify(recoverAttempts.map(l => l.replace(/\(\d+ms\).*$/, '')))}`);
    assert(r.logs.some(l => l.includes('stage=recover reason=http_429 start attempts=3')), `36f3. 日志里的候选数恒为上限 3，实际 ${JSON.stringify(r.logs.filter(l => l.includes('start attempts=')))}`);

    // 另一家在恢复里答上来了 → 下次请求从它开始
    resetWikiAskStateForTests();
    const up2 = mockUpstream({
      deepseek: scripted(() => errorResponse(429), () => errorResponse(429)),
      zhipu: () => sseResponse(textSse('另一家补上的答案[2]。')),
    });
    const ai2 = mockAIBinding();
    const env2 = makeEnv(ai2, mockVectorize(ai2, DEFAULT_MATCHES).binding, BOTH_KEYS);
    const r2 = await ask(env2, {}, { fetch: up2.fetch });
    assert(textOf(parseSse(r2.text)) === '另一家补上的答案[2]。' && up2.calls.map(c => c.provider).join(',') === 'deepseek,deepseek,zhipu' && chatRuns(ai2).length === 0, `36g. 另一家一答上来就停：不再试下一个候选、不碰 Workers AI，实际 ${up2.calls.map(c => c.provider)}`);
    assert(getLastGoodProviderIdForTests() === 'zhipu', '36h. 恢复出内容的另一家成为 last-known-good');
  }

  {
    // 恢复链全部失败 → 到这一步才下发固定错误文案
    resetWikiAskStateForTests();
    const ai = mockAIBinding(); // chat → 非流式空对象 → 空回答
    const up = mockUpstream({ zhipu: scripted(() => errorResponse(429), () => errorResponse(500)) });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, ZHIPU_ONLY);
    const r = await ask(env, {}, { fetch: up.fetch });
    const chunks = parseSse(r.text);
    const err = chunks.find(c => c.type === 'error');
    // agent 2 次 + 恢复 3 次（另一家、刚失败的那家、Workers AI 各一次）
    assert(r.status === 200 && up.calls.length === 4 && chatRuns(ai).length === 1, `37a. 恢复链（另一家 + 刚失败的那家 + Workers AI）全部试过，实际 calls=${up.calls.length} workers-ai=${chatRuns(ai).length}`);
    assert(!!err && err.errorText === '回答生成中断，请稍后重试。' && chunks[chunks.length - 1].type === 'error', `37b. 才下发固定错误文案，且是最后一个 chunk，实际 ${JSON.stringify(err)} tail=${chunks[chunks.length - 1].type}`);
    assert(textOf(chunks) === '' && !r.text.includes('模型这次没有生成回答'), `37c. 没有半截正文、不补兜底文案，实际 "${textOf(chunks)}"`);
    assert(countTypes(chunks, 'error') === 1 && countTypes(chunks, 'start') === 1 && countTypes(chunks, 'finish') === 0, `37d. error 只有一次；出错的流不补 finish`);
    assert(sourcesOf(chunks).length === 1 && sourcesOf(chunks)[0].length === 3, '37e. 已下发的来源快照不回收（用户仍能看到检索到了什么）');
    assert(!r.text.includes('upstream said no') && !r.logs.some(l => l.includes('upstream said no')), '37f. 上游错误原文既不出站也不进日志');
    assert(r.logs.some(l => l.includes('stage=recover reason=http_429 exhausted attempts=3')), `37g. 日志记录恢复耗尽（有 Key 两个 + Workers AI），实际 ${JSON.stringify(r.logs)}`);
    // 两家有 Key 时的形状：[另一家, 刚失败的那家, workers-ai]
    const order37 = r.logs.flatMap(l => { const m = l.match(/stage=recover reason=\S+ attempt=(\S+) (?:ok|fail)/); return m ? [m[1]] : []; });
    assert(order37.join(',') === 'zhipu-4.5-flash,zhipu,workers-ai' && up.calls.slice(2).map(c => c.provider).join(',') === 'zhipu-4.5-flash,zhipu', `37h. 两家有 Key：恢复顺序 = 另一家 → 刚失败的那家 → Workers AI，实际 ${order37.join(',')}`);
  }

  {
    // 第二步挂死（上游 200 后一直不出字）→ 提交后空闲看门狗：取消上游，转入恢复
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const up = mockUpstream({ zhipu: scripted(() => hangResponse(), () => sseResponse(textSse('卡死后恢复的答案[2]。'))) });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, ZHIPU_ONLY);
    const t0 = Date.now();
    const r = await ask(env, {}, { fetch: up.fetch, idleTimeoutMs: 120 });
    const elapsed = Date.now() - t0;
    const chunks = parseSse(r.text);
    assert(textOf(chunks) === '卡死后恢复的答案[2]。', `38a. 第二步挂死 → 空闲超时 → 取消上游 → 恢复作答，实际 "${textOf(chunks)}"`);
    assert(up.calls.length === 3 && up.calls[1].signal?.aborted === true, `38b. 卡住的那次上游请求被取消，实际 calls=${up.calls.length} aborted=${up.calls[1]?.signal?.aborted}`);
    assert(r.logs.some(l => l.includes('stage=agent provider=zhipu interrupted reason=timeout detail=no chunk for 120ms after commit')) && r.logs.some(l => l.includes('stage=recover reason=timeout attempt=zhipu-4.5-flash ok')), `38c. 日志 reason=timeout，实际 ${JSON.stringify(r.logs)}`);
    assert(elapsed < 5000, `38d. 没有真等 45 秒（注入 120ms），实际 ${elapsed}ms`);
    assert(!chunks.some(c => c.type === 'error' || c.type === 'abort'), `38e. 看门狗触发的取消不以 abort / error 下发给客户端，实际 ${JSON.stringify(chunks.filter(c => c.type === 'error' || c.type === 'abort'))}`);
  }

  {
    // 客户端断开：不恢复（没有观众了），也不写任何收尾文案
    resetWikiAskStateForTests();
    const ai = mockAIBinding(() => workersAiStream('不该被调用'));
    const up = mockUpstream({ zhipu: scripted(() => hangResponse(), () => sseResponse(textSse('不该出现的恢复'))) });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const ac = new AbortController();
    const logs: string[] = [];
    const res = await handleWikiAsk(askRequest({ signal: ac.signal }), env, { fetch: up.fetch, log: m => logs.push(m), idleTimeoutMs: 10_000 });
    for (let i = 0; up.calls.length < 2 && i < 200; i++) await sleep(5); // 等到第二步请求在途
    ac.abort(new Error('client gone'));
    const text = await res.text();
    await sleep(30);
    assert(res.status === 200 && up.calls.length === 2 && up.calls[1].signal?.aborted === true, `39a. 流进行中断开 → 取消在途的上游请求、不再尝试恢复，实际 status=${res.status} calls=${up.calls.length} aborted=${up.calls[1]?.signal?.aborted}`);
    assert(!logs.some(l => l.includes('stage=recover')) && chatRuns(ai).length === 0, `39b. 没有恢复、没有 Workers AI 调用，实际 ${JSON.stringify(logs)} workers-ai=${chatRuns(ai).length}`);
    assert(!text.includes('不该出现') && !text.includes('回答生成中断') && !text.includes('模型这次没有生成回答'), `39c. 断开后不写恢复正文 / 错误文案 / 兜底文案，实际 "${text.slice(0, 120)}"`);

    // 恢复进行中（恢复请求在途时）断开 → 同样立即停止：后面的候选不再尝试
    resetWikiAskStateForTests();
    const ai2 = mockAIBinding(() => workersAiStream('不该被调用'));
    const up2 = mockUpstream({ zhipu: scripted(() => errorResponse(429), () => hangResponse()) });
    const env2 = makeEnv(ai2, mockVectorize(ai2, DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const ac2 = new AbortController();
    const logs2: string[] = [];
    const res2 = await handleWikiAsk(askRequest({ signal: ac2.signal }), env2, { fetch: up2.fetch, log: m => logs2.push(m), idleTimeoutMs: 10_000 });
    for (let i = 0; up2.calls.length < 3 && i < 200; i++) await sleep(5); // 等到恢复请求在途
    ac2.abort(new Error('client gone'));
    const text2 = await res2.text();
    await sleep(30);
    assert(up2.calls.length === 3 && up2.calls[2].signal?.aborted === true && chatRuns(ai2).length === 0, `39d. 恢复途中断开 → 取消在途的恢复请求、不再试 Workers AI，实际 calls=${up2.calls.length} aborted=${up2.calls[2]?.signal?.aborted} workers-ai=${chatRuns(ai2).length}`);
    assert(!text2.includes('回答生成中断') && !text2.includes('模型这次没有生成回答') && !logs2.some(l => l.includes('exhausted')), `39e. 断开不写成错误/兜底收尾，实际 "${text2.slice(0, 120)}" ${JSON.stringify(logs2)}`);
  }

  {
    // 一次都没检索就失败（模型无视 tool_choice=required 直接作答）：无依据的直答不下发；
    // 恢复前用原始问题检索一次，新来源先发快照
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const up = mockUpstream({ zhipu: call => sseResponse(textSse(isToolless(call.body) ? '有依据的恢复答案[1]。' : '我没检索就知道答案。')) });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const r = await ask(env, {}, { fetch: up.fetch });
    const chunks = parseSse(r.text);
    assert(textOf(chunks) === '有依据的恢复答案[1]。', `40a. 违规的无依据直答不下发，用户只看到有检索依据的恢复答案，实际 "${textOf(chunks)}"`);
    assert(up.calls.length === 2 && isFirstStep(up.calls[0].body) && isToolless(up.calls[1].body), `40b. 第 1 步违规 → 同一家做一次无工具恢复，实际 ${up.calls.map(c => [Array.isArray(c.body.tools), c.body.tool_choice])}`);
    assert(ai.embedQueries.join(',') === '最近的融资', `40c. 没检索过 → 恢复前用原始问题检索一次，实际 ${JSON.stringify(ai.embedQueries)}`);
    assert(String(up.calls[1].body.messages[0].content).includes('A0-文章甲的正文内容'), '40d. 补检索的结果进了恢复的系统提示');
    assert(sourcesOf(chunks).length === 1 && sourcesOf(chunks)[0].length === 3 && chunks.findIndex(c => c.type === SOURCES_DATA_TYPE) < chunks.findIndex(c => c.type === 'text-delta'), '40e. 补检索的来源快照先于恢复正文下发');
    assert(r.logs.some(l => l.includes('interrupted reason=tool_choice')) && r.logs.some(l => l.includes('stage=recover reason=tool_choice done attempt=zhipu-4.5-flash')), `40f. 日志 reason=tool_choice（恢复由另一家 glm-4.5-flash 答出），实际 ${JSON.stringify(r.logs)}`);
    assert(!r.text.includes('我没检索就知道答案'), '40g. 无依据的原文不出站');

    // 没检索过 + 补检索本身失败（embed 挂了）：没有任何上下文可答 → 不做恢复、直接报错。
    // 硬答只会得到一句「未找到」，把检索服务故障说成「站内没有这部分内容」
    resetWikiAskStateForTests();
    const ai4 = mockAIBinding();
    let workersAiChatCalls = 0;
    (ai4.binding as { run: unknown }).run = async (_model: string, inputs: Record<string, unknown>) => {
      if ((inputs as { stream?: unknown }).stream === true) workersAiChatCalls++;
      throw new Error('embed down');
    };
    const up4 = mockUpstream({ zhipu: () => sseResponse(textSse('我没检索就知道答案。')) });
    const env4 = makeEnv(ai4, mockVectorize(ai4, DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const r4 = await ask(env4, {}, { fetch: up4.fetch });
    const chunks4 = parseSse(r4.text);
    assert(textOf(chunks4) === '' && chunks4.some(c => c.type === 'error') && r4.text.includes('回答生成中断，请稍后重试。'), `40h. 补检索失败 → 不恢复、以错误文案收尾，实际 "${textOf(chunks4)}" / ${r4.text.slice(-160)}`);
    assert(up4.calls.length === 1 && workersAiChatCalls === 0, `40i. 补检索失败后不再发起任何作答请求，实际 keyed=${up4.calls.length} workers-ai=${workersAiChatCalls}`);
    assert(r4.logs.some(l => l.includes('pre-search fail stage=embed') && l.includes('→ stop')) && !r4.logs.some(l => l.includes('attempt=')), `40j. 日志记下补检索失败且没有恢复尝试，实际 ${JSON.stringify(r4.logs)}`);
    assert(String(up4.calls[0].body.messages[0].content).includes('你是谁') && String(up4.calls[0].body.messages[0].content).includes('不要回答「未找到」'), '40k. 系统提示含「打招呼/问你是谁」的例外规则');

    // 合规模型也会在调工具的同一条响应里先说一句过渡语（线上实测的「我来帮您检索站内关于…的内容。」）：
    // agent 流第 1 步的 text 一律不下发
    resetWikiAskStateForTests();
    const ai3 = mockAIBinding();
    const chatter = chunkLine({ role: 'assistant', content: '我来帮您检索站内关于融资的内容。' }) + toolCallSse({ query: '融资' }, 'c1');
    const up3 = mockUpstream({
      zhipu: call => sseResponse(isFirstStep(call.body) ? chatter : isToolless(call.body) ? textSse('不该走恢复') : textSse('根据[1]，融资情况如下[2]。')),
    });
    const env3 = makeEnv(ai3, mockVectorize(ai3, DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const r3 = await ask(env3, {}, { fetch: up3.fetch });
    const chunks3 = parseSse(r3.text);
    assert(textOf(chunks3) === '根据[1]，融资情况如下[2]。' && up3.calls.length === 2, `40h. 第 1 步的过渡语不下发；第 2 步的答案正常流式下发，实际 calls=${up3.calls.length} text="${textOf(chunks3)}"`);
    assert(textPartsOf(chunks3).length === 1 && !r3.text.includes('我来帮您检索'), `40i. 客户端只看到一个 text part（过渡语没有留下空 part / 悬挂的 part），实际 ${JSON.stringify(textPartsOf(chunks3))}`);
    assert(sourcesOf(chunks3).length === 1 && chunks3.findIndex(c => c.type === SOURCES_DATA_TYPE) < chunks3.findIndex(c => c.type === 'text-delta'), '40j. 来源先于正文');
    assert(!r3.logs.some(l => l.includes('stage=recover')) && !chunks3.some(c => c.type === 'error'), `40k. 合规的流不会被误判成需要恢复，实际 ${JSON.stringify(r3.logs)}`);
  }

  {
    // 恢复后的流必须能被真实客户端状态机消费（useChat 的 readUIMessageStream 就是它）
    const replay = async (chunks: Array<Record<string, any>>) => {
      const errors: string[] = [];
      let last: any = null;
      const stream = new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); } });
      try {
        // terminateOnError：遇到 error chunk 时迭代直接抛出（而不是静默吞掉）——任何其它结构错误（比如
        // text-delta 没有对应的 text-start、重复的 text-end）同样会在这里抛出
        for await (const m of readUIMessageStream({ stream, onError: (e: unknown) => errors.push(String((e as Error)?.message ?? e)), terminateOnError: true })) last = m;
      } catch (error) {
        errors.push(String((error as Error)?.message ?? error));
      }
      return { errors, parts: (last?.parts ?? []).map((p: any) => p.type === 'text' ? `${p.type}(${p.state}):${p.text}` : p.type) };
    };
    resetWikiAskStateForTests();
    const up = mockUpstream({ zhipu: scripted(() => errorResponse(429), () => sseResponse(textSse('恢复给出的答案[1]。'))) });
    const env = makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const a = await replay(parseSse((await ask(env, {}, { fetch: up.fetch })).text));
    assert(a.errors.length === 0, `41a. 第二步 429 → 恢复：真实客户端状态机无错消费，实际 ${JSON.stringify(a.errors)}`);
    assert(a.parts.join(' | ') === 'step-start | tool-site_search | data-wiki-sources | text(done):恢复给出的答案[1]。', `41b. 客户端消息结构：工具 part + 来源 + 恢复答案（已闭合）；429 出在步骤开头，SDK 不会为那一步发 start-step，实际 ${a.parts.join(' | ')}`);

    resetWikiAskStateForTests();
    const up2 = mockUpstream({ zhipu: scripted(() => brokenStreamResponse(LONG_FRAG), () => sseResponse(textSse('补全的答案。'))) });
    const env2 = makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const b = await replay(parseSse((await ask(env2, {}, { fetch: up2.fetch })).text));
    assert(b.errors.length === 0 && b.parts.filter((p: string) => p.startsWith('text')).join(' | ') === `text(done):${LONG_FRAG} | text(done):补全的答案。`, `41c. 正文中途断开 → 恢复：半截的那段先被闭合、恢复答案是另一个 text part，实际 ${JSON.stringify(b)}`);

    resetWikiAskStateForTests();
    const up3 = mockUpstream({ zhipu: scripted(() => errorResponse(429), () => errorResponse(500)) });
    const env3 = makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const c = await replay(parseSse((await ask(env3, {}, { fetch: up3.fetch })).text));
    assert(c.errors.length > 0 && c.errors.every(e => e === '回答生成中断，请稍后重试。'), `41d. 恢复耗尽：客户端状态机只收到固定文案的 error（onError 回调 + 迭代抛出各一次），实际 ${JSON.stringify(c.errors)}`);

    resetWikiAskStateForTests();
    const up4 = mockUpstream({ zhipu: scripted(() => sseResponse(emptySse()), () => sseResponse(emptySse())) });
    const env4 = makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const d = await replay(parseSse((await ask(env4, {}, { fetch: up4.fetch })).text));
    assert(d.errors.length === 0 && d.parts.filter((p: string) => p.startsWith('text')).join(' | ') === 'text(done):已完成检索，但模型这次没有生成回答。请重试或换个问法。', `41e. 空回答 → 恢复也空 → 兜底文案（客户端无错），实际 ${JSON.stringify(d)}`);

    // 正文中途卡死（已流出半截后上游挂住）→ 提交后空闲看门狗取消上游 → 恢复：
    // 半截的那段必须先被 text-end 闭合（SDK 在 abort 时不会替我们闭合），恢复答案是另一个 text part
    resetWikiAskStateForTests();
    const up5 = mockUpstream({
      zhipu: call => {
        if (isFirstStep(call.body)) return sseResponse(toolCallSse({ query: '融资' }, 'c1'));
        return isToolless(call.body) ? sseResponse(textSse('恢复补全的答案[2]。')) : slowThenHangResponse(LONG_FRAG);
      },
    });
    const env5 = makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const r5 = await ask(env5, {}, { fetch: up5.fetch, idleTimeoutMs: 80 });
    const chunks5 = parseSse(r5.text);
    const e = await replay(chunks5);
    assert(up5.calls.length === 3 && up5.calls[1].signal?.aborted === true, `41f. 第 2 步流到一半挂住 → 空闲看门狗取消上游 → 恢复，实际 calls=${up5.calls.length} aborted=${up5.calls[1]?.signal?.aborted}`);
    assert(countTypes(chunks5, 'text-start') === 2 && countTypes(chunks5, 'text-end') === 2, `41g. 两个 text part 都已闭合（text-start 数 = text-end 数 = 2），实际 ${countTypes(chunks5, 'text-start')}/${countTypes(chunks5, 'text-end')}`);
    assert(e.errors.length === 0 && e.parts.filter((p: string) => p.startsWith('text')).join(' | ') === `text(done):${LONG_FRAG} | text(done):恢复补全的答案[2]。`, `41h. 真实客户端状态机：半截与恢复答案各是一个已闭合的 text part，实际 ${JSON.stringify(e)}`);
    assert(countTypes(chunks5, 'finish') === 1 && chunks5[chunks5.length - 1].type === 'finish' && countTypes(chunks5, 'error') === 0, `41i. finish 恰好一次且在最后、无 error，实际 ${JSON.stringify(chunks5.map(c => c.type))}`);
    assert(r5.logs.some(l => l.includes('interrupted reason=timeout') && l.includes('→ recover')) && r5.logs.some(l => l.includes('stage=recover reason=timeout done attempt=zhipu-4.5-flash')), `41j. 日志：空闲超时 → 恢复成功，实际 ${JSON.stringify(r5.logs)}`);
  }

  {
    // Workers AI 兜底流提交后失败：这一层没有「恢复」（recover 只在 agent 阶段提供）→ 已流出的内容保留，
    // 以固定文案的 error 收尾（一次、无 finish），不再发起任何对话调用
    resetWikiAskStateForTests();
    let pulls = 0;
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls++ === 0) {
          controller.enqueue(enc().encode(chunkLine({ role: 'assistant', content: LONG_FRAG })));
          return undefined;
        }
        return new Promise<void>(resolve => {
          setTimeout(() => {
            controller.error(new Error('binding broke'));
            resolve();
          }, 5);
        });
      },
    });
    const ai6 = mockAIBinding(() => broken);
    const r6 = await ask(makeEnv(ai6, mockVectorize(ai6, DEFAULT_MATCHES).binding), {});
    const chunks6 = parseSse(r6.text);
    assert(r6.status === 200 && textOf(chunks6) === LONG_FRAG && chatRuns(ai6).length === 1, `41k. 兜底流中途断开：不恢复（只此一次对话调用），实际 calls=${chatRuns(ai6).length} text="${textOf(chunks6)}"`);
    const err6 = chunks6.find(c => c.type === 'error');
    assert(!!err6 && err6.errorText === '回答生成中断，请稍后重试。' && chunks6[chunks6.length - 1].type === 'error' && countTypes(chunks6, 'error') === 1 && countTypes(chunks6, 'finish') === 0, `41l. 以固定文案的 error 收尾（一次、无 finish），实际 ${JSON.stringify(err6)} tail=${chunks6[chunks6.length - 1].type}`);
    assert(countTypes(chunks6, 'text-start') === 1 && countTypes(chunks6, 'text-end') === 1, `41m. 已流出的半截 text part 被闭合，实际 start=${countTypes(chunks6, 'text-start')} end=${countTypes(chunks6, 'text-end')}`);
    assert(sourcesOf(chunks6).length === 1 && !r6.text.includes('binding broke') && !r6.logs.some(l => l.includes('binding broke')), `41n. 来源快照保留、上游错误原文既不出站也不进日志，实际 ${JSON.stringify(r6.logs)}`);
    assert(r6.logs.some(l => l.includes('stage=workers-ai provider=workers-ai interrupted') && l.includes('→ fail')) && !r6.logs.some(l => l.includes('stage=recover')), `41o. 日志：兜底阶段失败不走 recover，实际 ${JSON.stringify(r6.logs)}`);
    resetWikiAskStateForTests();
  }

  {
    // 恢复顺序是纯函数：其它家（规范顺序）→ 刚失败的那家；有 Key 的候选最多 RECOVERY_MAX_ATTEMPTS - 1 个
    // （最后一个名额恒留给 Workers AI——它由 buildRecoveryCandidates 追加在最后，见 36 / 46 的端到端用例）
    const ids = (list: Array<{ id: string }>) => list.map(p => p.id).join(',');
    const four = ['a', 'b', 'c', 'd'].map(id => ({ id }));
    assert(ids(orderRecoveryCandidates(four, 'b')) === 'a,c', `42a. 4 家、b 失败：其它家按规范顺序排前，截到 RECOVERY_MAX_ATTEMPTS - 1 = 2 个 → 刚失败的 b 没有机会，实际 ${ids(orderRecoveryCandidates(four, 'b'))}`);
    assert(ids(orderRecoveryCandidates(four, 'd')) === 'a,b', `42b. 末尾一家失败同理，实际 ${ids(orderRecoveryCandidates(four, 'd'))}`);
    assert(ids(orderRecoveryCandidates(four, 'a')) === 'b,c', `42c. 首家失败同理，实际 ${ids(orderRecoveryCandidates(four, 'a'))}`);
    assert(ids(orderRecoveryCandidates([{ id: 'zhipu' }], 'zhipu')) === 'zhipu', '42d. 只有一家 → 它自己再试一次');
    assert(orderRecoveryCandidates([], 'x').length === 0, '42e. 没有有 Key 的 → 空（恢复只剩 Workers AI）');
    assert(ids(orderRecoveryCandidates([{ id: 'deepseek' }, { id: 'zhipu' }], 'zhipu')) === 'deepseek,zhipu' && ids(orderRecoveryCandidates([{ id: 'deepseek' }, { id: 'zhipu' }], 'deepseek')) === 'zhipu,deepseek', '42f. 两家：另一家在前、刚失败的一家在后');
    assert(RECOVERY_MAX_ATTEMPTS === 3 && KEYED_PROVIDERS.every(p => p.forceFirstStepTool === true), `42g. 配置：恢复上限 3 次；${KEYED_PROVIDERS.length} 个条目都首步强制调工具`);

    // 线上真实的链（三个有 Key 的条目）：谁失败，Workers AI 前面都恰好是另外两家（规范顺序）
    const chain = KEYED_PROVIDERS.map(p => ({ id: p.id }));
    assert(ids(orderRecoveryCandidates(chain, 'deepseek')) === 'zhipu,zhipu-4.5-flash', `42h. 三家、deepseek 失败 → [zhipu, zhipu-4.5-flash] + Workers AI，实际 ${ids(orderRecoveryCandidates(chain, 'deepseek'))}`);
    assert(ids(orderRecoveryCandidates(chain, 'zhipu')) === 'deepseek,zhipu-4.5-flash', `42i. 三家、zhipu 失败 → [deepseek, zhipu-4.5-flash] + Workers AI，实际 ${ids(orderRecoveryCandidates(chain, 'zhipu'))}`);
    assert(ids(orderRecoveryCandidates(chain, 'zhipu-4.5-flash')) === 'deepseek,zhipu', `42j. 三家、zhipu-4.5-flash 失败 → [deepseek, zhipu] + Workers AI，实际 ${ids(orderRecoveryCandidates(chain, 'zhipu-4.5-flash'))}`);

    // 不变量：无论多少家有 Key、谁失败，有 Key 的候选都不超过 RECOVERY_MAX_ATTEMPTS - 1 个 → 总有一个名额留给 Workers AI；
    // 且不重复、不凭空多出条目；刚失败的那家若在列必排最后（被截掉时先截它）
    let checked = 0;
    const violations: string[] = [];
    for (let n = 0; n <= 5; n++) {
      const keyedN = Array.from({ length: n }, (_, i) => ({ id: `p${i}` }));
      for (const failed of [...keyedN.map(p => p.id), 'not-in-chain']) {
        const out = orderRecoveryCandidates(keyedN, failed);
        checked++;
        const outIds = out.map(p => p.id);
        if (out.length > RECOVERY_MAX_ATTEMPTS - 1) violations.push(`n=${n} ${failed}: ${outIds} 超过上限`);
        if (new Set(outIds).size !== outIds.length || outIds.some(id => !keyedN.some(p => p.id === id))) violations.push(`n=${n} ${failed}: ${outIds} 有重复或多余条目`);
        if (outIds.includes(failed) && outIds[outIds.length - 1] !== failed) violations.push(`n=${n} ${failed}: ${outIds} 刚失败的那家不在最后`);
        if (n > 0 && failed !== 'not-in-chain' && out.length !== Math.min(n, RECOVERY_MAX_ATTEMPTS - 1)) violations.push(`n=${n} ${failed}: ${outIds} 没占满名额`);
      }
    }
    assert(checked === 21 && violations.length === 0, `42k. 不变量（0–5 家 × 每种失败方，共 ${checked} 种）：有 Key 的候选 ≤ ${RECOVERY_MAX_ATTEMPTS - 1}、无重复、刚失败的那家排最后，实际 ${JSON.stringify(violations)}`);

    // 配置本身（2027-01-01 链首换成 DeepSeek 官方后的定稿）。条目缺失时下面用清晰的 FAIL 报出，而不是在解构上抛异常
    const byId = (id: string) => KEYED_PROVIDERS.find(p => p.id === id);
    const ds = byId('deepseek');
    const zp = byId('zhipu');
    const zp45 = byId('zhipu-4.5-flash');
    const pick = (p: typeof KEYED_PROVIDERS[number] | undefined) => (p ? { id: p.id, baseURL: p.baseURL, model: p.model, apiKeyEnv: p.apiKeyEnv, extraBody: p.extraBody, forceFirstStepTool: p.forceFirstStepTool } : null);
    assert(KEYED_PROVIDERS.length === 3 && !!ds && ds.baseURL === 'https://api.deepseek.com' && ds.model === 'deepseek-flash' && ds.apiKeyEnv === 'DEEPSEEK_API_KEY' && JSON.stringify(ds.extraBody) === JSON.stringify({ thinking: { type: 'disabled' } }) && ds.forceFirstStepTool === true, `42l. DeepSeek：官方 api.deepseek.com（base URL 没有 /v1）+ deepseek-flash + thinking.type=disabled + 首步强制调工具，实际 ${JSON.stringify(pick(ds))}`);
    assert(zp?.model === 'glm-4.7-flash' && zp45?.model === 'glm-4.5-flash', `42m. 智谱两个条目的 id / model：zhipu = glm-4.7-flash、zhipu-4.5-flash = glm-4.5-flash，实际 ${JSON.stringify([pick(zp), pick(zp45)])}`);
    assert(!!zp && !!zp45 && zp.baseURL === 'https://open.bigmodel.cn/api/paas/v4' && zp.baseURL === zp45.baseURL && zp.apiKeyEnv === 'ZHIPU_API_KEY' && zp.apiKeyEnv === zp45.apiKeyEnv, `42n. 两个智谱条目共用地址与 Key（同一个 secret 名），实际 ${JSON.stringify([pick(zp), pick(zp45)])}`);
    assert(!!zp && !!zp45 && JSON.stringify(zp.extraBody) === JSON.stringify({ thinking: { type: 'disabled' } }) && JSON.stringify(zp45.extraBody) === JSON.stringify(zp.extraBody) && zp.forceFirstStepTool === true && zp45.forceFirstStepTool === true, `42o. 两个智谱条目：都关思维链、都首步强制调工具（required / none 在两个模型上均实测支持），实际 ${JSON.stringify([pick(zp), pick(zp45)])}`);
    assert(new Set(KEYED_PROVIDERS.map(p => p.id)).size === KEYED_PROVIDERS.length, '42p. provider id 互不相同（日志与 last-known-good 靠 id 区分条目，而不是靠地址）');
  }

  console.log('\n── 测试: 首步强制调工具 / 思维链不参与判定也不下发 / Content-Length 预检 ──\n');

  {
    // B：一次三步都合规的运行——每一步的 tool_choice
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const up = mockUpstream({
      zhipu: call => sseResponse(call.body.tool_choice === 'none'
        ? textSse('最后一步的答案[1]。')
        : toolCallSse({ query: isFirstStep(call.body) ? '融资' : '部署' }, `c_${up.calls.length}`)),
    });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const r = await ask(env, {}, { fetch: up.fetch });
    assert(textOf(parseSse(r.text)) === '最后一步的答案[1]。' && up.calls.length === 3, `43a. 检索 → 再检索 → 作答，实际 calls=${up.calls.length} text="${textOf(parseSse(r.text))}"`);
    assert(up.calls.map(c => c.body.tool_choice).join(',') === 'required,auto,none', `43b. 三步的 tool_choice：第 1 步 required（不检索就不能作答）、中间步 auto（不强制）、最后一步 none（必须作答），实际 ${JSON.stringify(up.calls.map(c => c.body.tool_choice))}`);
    assert(up.calls.every(c => Array.isArray(c.body.tools) && c.body.tools[0]?.function?.name === 'site_search'), '43c. agent 每一步都带着工具声明');
    const sysZh = String(up.calls[0].body.messages[0].content);
    assert(sysZh.includes('直接调用工具') && sysZh.includes('不要先输出'), `43d. 系统提示明确要求直接调工具、不要过渡语，实际 "${sysZh.slice(0, 120)}"`);
    await ask(env, { lang: 'en' }, { fetch: up.fetch });
    assert(String(up.calls[3].body.messages[0].content).includes('Call the tool directly'), '43e. 英文系统提示同样');
    assert(KEYED_PROVIDERS.every(p => p.forceFirstStepTool === true) && KEYED_PROVIDERS.map(p => p.id).join(',') === 'deepseek,zhipu,zhipu-4.5-flash', `43f. 三个条目当前都开启首步强制（DeepSeek 官方 deepseek-flash 与智谱两个模型均已实测支持；哪家不支持就把该项改成 false），实际 ${KEYED_PROVIDERS.map(p => `${p.id}:${p.forceFirstStepTool}`).join(',')}`);
  }

  {
    // C：只有思维链、没有正文 → 不算「有内容」。首步 tool_choice=required 下这种流也没有工具调用，
    // SDK 判为违规——因为思维链不是决定性事件，这个判定发生在提交之前，照常切下一家（而不是被当成
    // 可用而留在这一家、随后才在流里报错）
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const up = mockUpstream({ deepseek: () => sseResponse(reasoningSse('让我想想', 'length')), zhipu: polite('切换后的回答') });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, BOTH_KEYS);
    const r = await ask(env, {}, { fetch: up.fetch });
    assert(textOf(parseSse(r.text)) === '切换后的回答' && up.calls.map(c => c.provider).join(',') === 'deepseek,zhipu,zhipu', `44a. 只有思维链的流不算有内容 → 提交前就切换，实际 ${up.calls.map(c => c.provider)} "${textOf(parseSse(r.text))}"`);
    assert(r.logs.some(l => l.includes('provider=deepseek fail reason=tool_choice')), `44b. 日志：违规（没调工具），实际 ${JSON.stringify(r.logs)}`);
    assert(getLastGoodProviderIdForTests() === 'zhipu', '44c. 只出了思维链的一家不记为 last-known-good');

    // 无工具的流（恢复线）里只有思维链 → 没有违规可判，就看思维链算不算内容：不算 → 空回答 → 换下一个候选
    resetWikiAskStateForTests();
    const aiR = mockAIBinding();
    const upR = mockUpstream({ zhipu: scripted(() => errorResponse(429), () => sseResponse(reasoningSse('让我想想', 'length'))) });
    const envR = makeEnv(aiR, mockVectorize(aiR, DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const rR = await ask(envR, {}, { fetch: upR.fetch });
    assert(textOf(parseSse(rR.text)) === '' && rR.logs.some(l => l.includes('stage=recover reason=http_429 attempt=zhipu fail reason=empty')) && chatRuns(aiR).length === 1, `44b2. 恢复流只有思维链 → 判空回答 → 继续试 Workers AI，实际 ${JSON.stringify(rR.logs)}`);
    assert(parseSse(rR.text).some(c => c.type === 'error') && !rR.text.includes('让我想想'), '44b3. 全部答不上来 → 固定错误文案；思维链不出站');
  }

  {
    // C：思维链 + 正文 —— 正文照常下发，思维链一个字都不下发
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const thinkThenTool = chunkLine({ role: 'assistant', content: '', reasoning_content: '调用工具前先想想' }) + toolCallSse({ query: '融资' }, 'c1');
    const up = mockUpstream({
      zhipu: call => sseResponse(isFirstStep(call.body) ? thinkThenTool : reasoningThenTextSse('认真思考中', '带引用的最终答案[1]。')),
    });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });
    const r = await ask(env, {}, { fetch: up.fetch });
    const chunks = parseSse(r.text);
    assert(textOf(chunks) === '带引用的最终答案[1]。', `44d. 正文完整到达，实际 "${textOf(chunks)}"`);
    assert(!chunks.some(c => String(c.type).startsWith('reasoning-')), `44e. 没有任何 reasoning-* chunk 下发，实际 ${[...new Set(chunks.map(c => c.type))].join(',')}`);
    assert(!r.text.includes('认真思考中') && !r.text.includes('调用工具前先想想'), '44f. 思维链文本不出站');
    assert(up.calls.length === 2 && !r.logs.some(l => l.includes('stage=recover')), `44g. 思维链不触发切换或恢复，实际 ${JSON.stringify(r.logs)}`);
  }

  {
    // C：思维链涓流——一直有 chunk 在动，但没有任何内容。首内容看门狗是总时限，不被它续命
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const up = mockUpstream({ deepseek: () => reasoningTrickleResponse(5), zhipu: polite('不再干等的回答') });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, BOTH_KEYS);
    const t0 = Date.now();
    const r = await ask(env, {}, { fetch: up.fetch, firstEventTimeoutMs: 80 });
    const elapsed = Date.now() - t0;
    assert(textOf(parseSse(r.text)) === '不再干等的回答' && r.logs.some(l => l.includes('provider=deepseek fail reason=timeout')), `44h. 只有思维链在涓流 → 总时限一到判超时 → 切换，实际 "${textOf(parseSse(r.text))}" ${JSON.stringify(r.logs)}`);
    assert(elapsed < 4000, `44i. 到时限即切换（注入 80ms），实际 ${elapsed}ms`);
    assert(!!up.calls[0].signal && up.calls[0].signal.aborted === true, '44j. 思维链涓流的上游请求被取消');
  }

  {
    // C：Workers AI 兜底线与恢复线同一口径（恢复线在 35–41 已覆盖：text-only 转发天然不含 reasoning）
    const ai = mockAIBinding(() => new ReadableStream({
      start(controller) { controller.enqueue(enc().encode(reasoningThenTextSse('内部思考', '兜底的最终回答[1]。'))); controller.close(); },
    }));
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding);
    const r = await ask(env, {});
    const chunks = parseSse(r.text);
    assert(textOf(chunks) === '兜底的最终回答[1]。' && !chunks.some(c => String(c.type).startsWith('reasoning-')) && !r.text.includes('内部思考'), `44k. Workers AI 线：正文到达、思维链不下发，实际 "${textOf(chunks)}" ${[...new Set(chunks.map(c => c.type))].filter(t => String(t).startsWith('reasoning')).join(',')}`);
  }

  {
    // D：读 body 之前先看 Content-Length——声明就超限的直接 413，不把请求体读进内存
    const ai = mockAIBinding();
    const up = mockUpstream({ zhipu: polite('ok') });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, { ZHIPU_API_KEY: 'test-zhipu-key' });

    // 判据用行为而不是「拉取次数」（ReadableStream 构造后会自己预取一块）：body 是一个永不产出数据的流，
    // handler 只要读了 body 就必然卡住；预检生效则 413 立刻返回
    const neverBody = () => new ReadableStream({ pull() { return new Promise<void>(() => undefined); } });
    const big = await Promise.race([
      ask(env, { body: neverBody(), headers: { 'content-length': String(200 * 1024) } }, { fetch: up.fetch }),
      sleep(3000).then(() => ({ status: 0, json: () => ({}), text: '' })),
    ]) as Awaited<ReturnType<typeof ask>>;
    assert(big.status === 413 && big.json().code === 'PAYLOAD_TOO_LARGE', `45a. Content-Length 超限 → 413 PAYLOAD_TOO_LARGE，实际 ${big.status} ${big.text.slice(0, 80)}`);
    assert(big.status === 413, `45b. 没有读请求体（永不产出数据的 body 也没有拖住响应），实际 status=${big.status}`);
    assert(up.calls.length === 0 && ai.runs.length === 0, `45c. 不触发任何上游调用 / 检索，实际 upstream=${up.calls.length} ai=${ai.runs.length}`);

    // 恰好等于字节阈值（128 KiB）：不拦——中文为主的长会话按字符数是合法的，交给读入后的精确检查
    const edge = await ask(env, { headers: { 'content-length': String(128 * 1024) } }, { fetch: up.fetch });
    assert(edge.status === 200 && textOf(parseSse(edge.text)) === 'ok', `45d. Content-Length = 阈值 → 不拦，实际 ${edge.status}`);

    // 声明值不可信：声明很小、实际超大 → 读入后仍由字符数检查兜住
    const lie = await ask(env, { rawBody: JSON.stringify({ messages: [simpleMsg('user', '问'.repeat(40 * 1024))] }), headers: { 'content-length': '100' } }, { fetch: up.fetch });
    assert(lie.status === 413 && lie.json().code === 'PAYLOAD_TOO_LARGE', `45e. 声明值不可信：实际超限仍 413，实际 ${lie.status}`);

    // 不可解析 / 负数 / 缺失：跳过预检，正常处理
    for (const value of ['abc', '-1', '']) {
      const r = await ask(env, { headers: { 'content-length': value } }, { fetch: up.fetch });
      assert(r.status === 200 && textOf(parseSse(r.text)) === 'ok', `45f. Content-Length="${value}" 不可解析 → 忽略预检，实际 ${r.status} ${r.text.slice(0, 60)}`);
    }
    const none = await ask(env, {}, { fetch: up.fetch });
    assert(none.status === 200, `45g. 无 Content-Length（chunked）照常处理，实际 ${none.status}`);

    // 预检同样不消耗限流额度（与其它 400/413 一致）
    const ip = '10.66.44.44';
    for (let i = 0; i < 5; i++) await ask(env, { ip, body: neverBody(), headers: { 'content-length': String(200 * 1024) } }, { fetch: up.fetch });
    assert((await ask(env, { ip }, { fetch: up.fetch })).status === 200, '45h. 413 预检不消耗限流额度');
  }

  console.log('\n── 测试: provider 链的三条线上实测事实（DeepSeek 官方 / 首内容之前按状态码切换 / 恢复候选必含 Workers AI） ──\n');

  {
    // A：DeepSeek 打的是官方域名 api.deepseek.com、路径 /chat/completions——OpenAI 兼容，但 base URL 没有 /v1 段
    //   （2027-01-01 实测；openai-compatible 只在 baseURL 后面拼 /chat/completions，不会自动补版本段）
    resetWikiAskStateForTests();
    const upA = mockUpstream({ deepseek: polite('DeepSeek 的回答') });
    const aiA = mockAIBinding();
    await ask(makeEnv(aiA, mockVectorize(aiA, DEFAULT_MATCHES).binding, DEEPSEEK_ONLY), {}, { fetch: upA.fetch });
    assert(upA.calls.length === 2 && upA.calls.every(c => new URL(c.url).host === 'api.deepseek.com' && new URL(c.url).pathname === '/chat/completions'), `46a. DeepSeek 请求的主机是 api.deepseek.com、路径 /chat/completions（没有 /v1），实际 ${upA.calls.map(c => c.url).join(',')}`);
    assert(upA.calls.every(c => c.auth === 'Bearer test-deepseek-key') && !upA.calls.some(c => c.url.includes('siliconflow')), `46b. 每一步都用 DEEPSEEK_API_KEY；链里已没有硅基流动的任何请求，实际 ${JSON.stringify(upA.calls.map(c => [c.url, c.auth]))}`);
    assert(upA.calls[0].body.model === 'deepseek-flash' && upA.calls[0].body.tool_choice === 'required' && upA.calls[1].body.tool_choice === 'auto', `46c. 模型是 deepseek-flash、首步 required / 中间步 auto（官方实测均生效；末步 none 见 51f），实际 ${JSON.stringify(upA.calls.map(c => ({ model: c.body.model, tool_choice: c.body.tool_choice })))}`);
    assert(upA.calls.every(c => JSON.stringify(c.body.thinking) === JSON.stringify({ type: 'disabled' }) && !('enable_thinking' in c.body)), `46c4. 每一步都关思考：thinking.type=disabled（deepseek-flash 默认开思考、强度 high），且不带硅基流动 / Workers AI 的 enable_thinking，实际 ${JSON.stringify(upA.calls.map(c => ({ thinking: c.body.thinking, enable_thinking: c.body.enable_thinking })))}`);

    // A2：required 下 DeepSeek 会一次并发 2 个工具调用（官方实测行为，不为它加任何特殊处理）——
    // 两个检索都执行、工具 part 与来源快照照常下发、第 2 步拿到的是两路检索的合并上下文
    resetWikiAskStateForTests();
    const aiP = mockAIBinding();
    const upP = mockUpstream({ deepseek: call => sseResponse(isFirstStep(call.body) ? dualToolCallSse() : textSse('两路检索综合后的答案[1][2]。')) });
    const rP = await ask(makeEnv(aiP, mockVectorize(aiP, DEFAULT_MATCHES).binding, DEEPSEEK_ONLY), {}, { fetch: upP.fetch });
    const chunksP = parseSse(rP.text);
    assert(rP.status === 200 && upP.calls.length === 2 && textOf(chunksP) === '两路检索综合后的答案[1][2]。' && [...aiP.embedQueries].sort().join(',') === '融资,部署', `46c5. 首步并发 2 个工具调用：两个不同查询各检索一次、第 2 步照常作答，实际 calls=${upP.calls.length} embed=${JSON.stringify(aiP.embedQueries)} text="${textOf(chunksP)}"`);
    assert(countTypes(chunksP, 'tool-input-available') === 2 && countTypes(chunksP, 'tool-output-available') === 2 && toolResultTexts(upP.calls[1].body).length === 2 && sourcesOf(chunksP).length === 1, `46c6. 两个工具 part 都下发了摘要；第 2 步的请求里有两份工具结果；来源表合并成一张——两路命中同一批文档（这里 mock 对任何查询返回同一组命中）时只发一次快照，命中不同文档的情形见 46n，实际 ${JSON.stringify({ parts: chunksP.filter(c => String(c.type).startsWith('tool-')).map(c => c.type), toolResults: toolResultTexts(upP.calls[1].body).length, snapshots: sourcesOf(chunksP).length })}`);

    // A3：并发调用的两个查询命中**不同**文档（线上常态）。来源表是两路的并集、编号按首次出现稳定递增；
    // 快照仍是「有变化就发一张完整快照」（design §4.1.4）——所以会发两张，后一张包含前一张，客户端同 id 原地覆盖。
    // 检索 mock 必须用并发安全的那份（mockRetrieval），否则两路的 Vectorize 查询会串台
    resetWikiAskStateForTests();
    const retN = mockRetrieval(q => (q.includes('融资') ? [MATCH_A, MATCH_C] : q.includes('部署') ? [MATCH_B, MATCH_D] : []));
    const upN = mockUpstream({ deepseek: call => sseResponse(isFirstStep(call.body) ? dualToolCallSse('融资 新闻', '部署') : textSse('两路综合[1][3]。')) });
    const rN = await ask(makeEnvFrom(retN, DEEPSEEK_ONLY, mockR2(BASE_R2_D)), {}, { fetch: upN.fetch });
    const chunksN = parseSse(rN.text);
    const snapsN = sourcesOf(chunksN);
    const finalN = snapsN[snapsN.length - 1] ?? [];
    const nTitle = (entries: Array<Record<string, any>>) => entries.map(e => `${e.n}:${e.title}`).sort().join(',');
    assert(rN.status === 200 && upN.calls.length === 2 && textOf(chunksN) === '两路综合[1][3]。' && [...retN.embedQueries].sort().join(',') === '融资 新闻,部署', `46n. 并发两个调用、命中不同文档：两个查询各检索一次、第 2 步照常作答，实际 calls=${upN.calls.length} embed=${JSON.stringify(retN.embedQueries)} text="${textOf(chunksN)}"`);
    assert(snapsN.length === 2 && snapsN[0].length === 2 && finalN.length === 4 && finalN.map(e => Number(e.n)).join(',') === '1,2,3,4' && finalN.map(e => String(e.title)).sort().join(',') === 'Wiki-doc-b,文章-post-a,文章-post-c,文章-post-d', `46n2. 来源 = 两路并集、编号连续稳定：快照有两张（两路先后带来新文档），最终一张是完整的 4 条，实际 ${JSON.stringify(snapsN.map(s => s.map(e => `${e.n}:${e.title}`)))}`);
    assert(snapsN.every((snap, i) => i === 0 || snap.length >= snapsN[i - 1].length && snapsN[i - 1].every(prev => snap.some(e => e.n === prev.n && e.title === prev.title))), `46n3. 每张快照都是完整快照且包含前一张（同 id 原地覆盖后不会丢来源），实际 ${JSON.stringify(snapsN.map(s => s.map(e => e.n)))}`);
    const resultsN = toolResultTexts(upN.calls[1].body);
    const modelNumTitle = (text: string) => [...text.matchAll(/^\[(\d+)\] (.+?)｜/gm)].map(m => `${m[1]}:${m[2]}`);
    assert(resultsN.length === 2 && resultsN.map(modelNumTitle).flat().sort().join(',') === nTitle(finalN) && new Set(resultsN.map(modelNumTitle).flat()).size === 4, `46n4. 第 2 步请求回喂两份工具结果：模型看到的「编号:标题」与最终来源快照逐条一致、两路不重号，实际 ${JSON.stringify(resultsN.map(modelNumTitle))}`);
    const replayN = await replayClient(chunksN);
    const srcPartsN = replayN.parts.filter(p => p.type === SOURCES_DATA_TYPE);
    const toolPartsN = replayN.parts.filter(p => p.type === 'tool-site_search');
    const firstTextN = chunksN.findIndex(c => c.type === 'text-delta');
    assert(replayN.errors.length === 0 && srcPartsN.length === 1 && (srcPartsN[0]?.data as Array<{ n: number }>).map(e => e.n).join(',') === '1,2,3,4' && toolPartsN.length === 2 && toolPartsN.every(p => p.state === 'output-available') && toolPartsN.map(p => String((p.input as { query?: string })?.query)).sort().join(',') === '融资 新闻,部署', `46n5. 真实客户端状态机重放：两张快照原地覆盖成一个来源 part（并集 4 条）、两个工具 part 都是 output-available、无错误，实际 ${JSON.stringify({ errors: replayN.errors, sources: srcPartsN.map(p => (p.data as Array<{ n: number }>).map(e => e.n)), tools: toolPartsN.map(p => [p.state, p.input]) })}`);
    assert(firstTextN > 0 && chunksN.every((c, i) => c.type !== SOURCES_DATA_TYPE || i < firstTextN) && countTypes(chunksN, 'tool-output-available') === 2 && countTypes(chunksN, 'tool-input-error') === 0, `46n6. 全部快照都早于正文；两个工具 part 都带摘要 output、没有 tool-input-error，实际 ${JSON.stringify(chunksN.map(c => c.type))}`);

    // A4：并发两个调用是**同一个**查询——同一请求内只检索一次（searchMemo）、来源只发一张快照；
    // 两个 tool part 照常各有摘要；第 2 步回喂两份编号一致的结果
    resetWikiAskStateForTests();
    const retO = mockRetrieval(() => [MATCH_A, MATCH_C]);
    const upO = mockUpstream({ deepseek: call => sseResponse(isFirstStep(call.body) ? dualToolCallSse('融资 新闻', '融资 新闻') : textSse('去重后作答[1][2]。')) });
    const rO = await ask(makeEnvFrom(retO, DEEPSEEK_ONLY), {}, { fetch: upO.fetch });
    const chunksO = parseSse(rO.text);
    const outputsO = chunksO.filter(c => c.type === 'tool-output-available').map(c => c.output as { query: string; hitCount: number });
    assert(rO.status === 200 && upO.calls.length === 2 && textOf(chunksO) === '去重后作答[1][2]。' && retO.embedQueries.join(',') === '融资 新闻' && retO.vectorizeRuns === 1 && sourcesOf(chunksO).length === 1, `46o. 并发两个调用、同一查询：只 embed / 检索一次、只发一张来源快照，实际 embed=${JSON.stringify(retO.embedQueries)} vec=${retO.vectorizeRuns} snapshots=${sourcesOf(chunksO).length}`);
    assert(outputsO.length === 2 && outputsO.every(o => JSON.stringify(o) === JSON.stringify({ query: '融资 新闻', hitCount: 2 })) && toolResultTexts(upO.calls[1].body).length === 2 && toolResultTexts(upO.calls[1].body).every(t => citedNumbers(t).join(',') === '1,2'), `46o2. 两个工具 part 各带摘要（同一查询、同一命中数）；第 2 步回喂两份编号一致的结果，实际 outputs=${JSON.stringify(outputsO)} results=${JSON.stringify(toolResultTexts(upO.calls[1].body).map(t => citedNumbers(t)))}`);
    // 同一查询检索两次后第 2 步失败 → 恢复用的请求级上下文（ctx.entries）每条只留一份
    resetWikiAskStateForTests();
    const upO2 = mockUpstream({
      deepseek: call => {
        if (isFirstStep(call.body)) return sseResponse(dualToolCallSse('融资 新闻', '融资 新闻'));
        return isToolless(call.body) ? sseResponse(textSse('恢复答案[1][2]。')) : errorResponse(500);
      },
    });
    const rO2 = await ask(makeEnvFrom(mockRetrieval(() => [MATCH_A, MATCH_C]), DEEPSEEK_ONLY), {}, { fetch: upO2.fetch });
    const recoverSysO2 = String(((upO2.calls[2]?.body.messages as Array<Record<string, unknown>> | undefined) ?? []).find(m => m.role === 'system')?.content ?? ''); // 实现回归（没有走到恢复）时为空串 → 用清晰的 FAIL 报出
    assert(textOf(parseSse(rO2.text)) === '恢复答案[1][2]。' && rO2.logs.some(l => l.includes('stage=recover reason=http_500 start attempts=2 entries=2 sources=2')) && citedNumbers(recoverSysO2).join(',') === '1,2', `46o3. 去重后的请求级上下文没有重复条目：恢复日志 entries=2、恢复提示里每条只出现一次，实际 ${JSON.stringify(rO2.logs.filter(l => l.includes('stage=recover')))} sys=${JSON.stringify(citedNumbers(recoverSysO2))}`);

    // A5：真实的流式形态——两个调用的 arguments 跨多个增量、第二个调用只有第一块带 id / name。
    // 上游按 token 吐 arguments，拿到的就是这种形态；SDK 要能把它拼回两个完整的调用
    resetWikiAskStateForTests();
    const retQ = mockRetrieval(() => DEFAULT_MATCHES);
    const upQ = mockUpstream({ deepseek: call => sseResponse(isFirstStep(call.body) ? streamedDualToolCallSse('融资 新闻', '部署') : textSse('流式拼接后的答案。')) });
    const rQ = await ask(makeEnvFrom(retQ, DEEPSEEK_ONLY), {}, { fetch: upQ.fetch });
    const chunksQ = parseSse(rQ.text);
    const inputsQ = chunksQ.filter(c => c.type === 'tool-input-available');
    assert(rQ.status === 200 && upQ.calls.length === 2 && textOf(chunksQ) === '流式拼接后的答案。' && inputsQ.length === 2 && inputsQ.map(c => c.input?.query).sort().join(',') === '融资 新闻,部署' && new Set(inputsQ.map(c => c.toolCallId)).size === 2 && [...retQ.embedQueries].sort().join(',') === '融资 新闻,部署', `46p. arguments 跨增量的两个工具调用：拼回两个完整调用（各自的 id / 查询）、各检索一次，实际 ${JSON.stringify(inputsQ.map(c => [c.toolCallId, c.input]))} embed=${JSON.stringify(retQ.embedQueries)}`);
    assert(countTypes(chunksQ, 'tool-output-available') === 2 && toolResultTexts(upQ.calls[1].body).length === 2 && countTypes(chunksQ, 'tool-input-error') === 0, `46p2. 没有因增量拼残导致的 tool-input-error；两份结果都回喂，实际 ${JSON.stringify(chunksQ.filter(c => String(c.type).startsWith('tool-')).map(c => c.type))}`);

    // A6：两路里有一路检索失败（embed 抛错）：失败的那路摘要 hitCount=0、给模型回喂「检索服务暂时不可用」，
    // 另一路照常；模型仍能依据成功的那路作答，不触发恢复（工具内部兜住检索错误，异常不外抛）
    resetWikiAskStateForTests();
    const retR = mockRetrieval(q => (q.includes('融资') ? [MATCH_A, MATCH_C] : []), { failEmbed: q => q.includes('部署') });
    const upR2 = mockUpstream({ deepseek: call => sseResponse(isFirstStep(call.body) ? dualToolCallSse('融资 新闻', '部署') : textSse('只依据成功的那路作答[1]。')) });
    const rR2 = await ask(makeEnvFrom(retR, DEEPSEEK_ONLY), {}, { fetch: upR2.fetch });
    const chunksR = parseSse(rR2.text);
    const outputsR = chunksR.filter(c => c.type === 'tool-output-available').map(c => c.output as { query: string; hitCount: number });
    const resultsR = toolResultTexts(upR2.calls[1].body);
    assert(rR2.status === 200 && upR2.calls.length === 2 && textOf(chunksR) === '只依据成功的那路作答[1]。' && outputsR.length === 2 && outputsR.some(o => o.query === '部署' && o.hitCount === 0) && outputsR.some(o => o.query === '融资 新闻' && o.hitCount === 2) && resultsR.length === 2 && resultsR.some(t => t.includes('检索服务暂时不可用')) && resultsR.some(t => citedNumbers(t).join(',') === '1,2') && !rR2.logs.some(l => l.includes('stage=recover')) && !rR2.text.includes('embed boom'), `46q. 并发两路里一路检索失败：该路 hitCount=0 并如实回喂、另一路照常、不触发恢复、异常原文不出站，实际 outputs=${JSON.stringify(outputsR)} results=${JSON.stringify(resultsR.map(t => t.slice(0, 16)))} logs=${JSON.stringify(rR2.logs.filter(l => l.includes('stage=')))}`);
    assert(rR2.logs.some(l => l.includes('tool=site_search query="部署" fail stage=embed')) && rR2.logs.filter(l => l.includes('tool=site_search') && !l.includes(' fail ')).length === 1, `46q2. 失败的一路记 stage=embed、成功的一路记命中数，实际 ${JSON.stringify(rR2.logs.filter(l => l.includes('tool=')))}`);
    resetWikiAskStateForTests();

    // 官方错误形态（2027-01-01 实测，OpenAI 形态的嵌套 error 对象）：模型名错误 → 400 invalid_request_error。
    // 按状态码归类、在首内容之前切下一家——通用 failover 覆盖，不需要特判
    resetWikiAskStateForTests();
    const upM = mockUpstream({ deepseek: () => deepseekError(400, 'invalid_request_error', DS_MODEL_ERROR), zhipu: polite('模型名错误时切到的回答') });
    const aiM = mockAIBinding();
    const rM = await ask(makeEnv(aiM, mockVectorize(aiM, DEFAULT_MATCHES).binding, BOTH_KEYS), {}, { fetch: upM.fetch });
    assert(rM.status === 200 && textOf(parseSse(rM.text)) === '模型名错误时切到的回答' && rM.logs.some(l => l.includes('stage=agent provider=deepseek fail reason=http_400 detail=HTTP 400')), `46c2. DeepSeek 400（模型名错误 invalid_request_error）→ http_400 并切换，实际 ${JSON.stringify(rM.logs)}`);
    assert(!rM.text.includes('supported API model names') && !rM.logs.some(l => l.includes('supported API model names')) && !rM.text.includes('invalid_request_error'), '46c3. 上游错误原文既不出站也不进日志');

    // Key 无效 → 401 authentication_error（2027-01-01 实测形态）：同样是首内容之前失败，通用 failover 覆盖
    resetWikiAskStateForTests();
    const upAuth = mockUpstream({ deepseek: () => deepseekError(401, 'authentication_error', DS_AUTH_ERROR), zhipu: polite('Key 无效时切到的回答') });
    const aiAuth = mockAIBinding();
    const rAuth = await ask(makeEnv(aiAuth, mockVectorize(aiAuth, DEFAULT_MATCHES).binding, BOTH_KEYS), {}, { fetch: upAuth.fetch });
    assert(rAuth.status === 200 && textOf(parseSse(rAuth.text)) === 'Key 无效时切到的回答' && upAuth.calls.map(c => c.provider).join(',') === 'deepseek,zhipu,zhipu' && rAuth.logs.some(l => l.includes('stage=agent provider=deepseek fail reason=http_401 detail=HTTP 401')), `46c7. DeepSeek 401（Key 无效 authentication_error）→ http_401 并切换，实际 ${upAuth.calls.map(c => c.provider)} ${JSON.stringify(rAuth.logs)}`);
    assert(!rAuth.text.includes(DS_AUTH_ERROR) && !rAuth.logs.some(l => l.includes(DS_AUTH_ERROR)) && !rAuth.text.includes('authentication_error') && getLastGoodProviderIdForTests() === 'zhipu', `46c8. 401 的原文不出站不进日志；返回 401 的一家不会被记为 last-known-good，实际 ${JSON.stringify(rAuth.logs)} last=${getLastGoodProviderIdForTests()}`);

    // 402 余额不足：官方文档写明余额不足返回 402（Insufficient Balance）——余额是 DeepSeek 的天然上限。
    // 按状态码归类的通用 failover 覆盖：归类为 http_402、在首内容之前切下一家，不做任何特殊处理
    resetWikiAskStateForTests();
    const aiD = mockAIBinding();
    const upD = mockUpstream({ deepseek: () => deepseekError(402, 'insufficient_balance', DS_BALANCE_ERROR), zhipu: polite('余额不足后切到的回答') });
    const rD = await ask(makeEnv(aiD, mockVectorize(aiD, DEFAULT_MATCHES).binding, BOTH_KEYS), {}, { fetch: upD.fetch });
    assert(rD.status === 200 && textOf(parseSse(rD.text)) === '余额不足后切到的回答' && upD.calls.map(c => c.provider).join(',') === 'deepseek,zhipu,zhipu', `46d. DeepSeek 402（余额不足）→ 切下一家并正常回答，实际 ${upD.calls.map(c => c.provider)} "${textOf(parseSse(rD.text))}"`);
    assert(rD.logs.some(l => l.includes('stage=agent provider=deepseek fail reason=http_402 detail=HTTP 402')), `46e. 归类为 http_402（按状态码，不依赖错误体的形状），实际 ${JSON.stringify(rD.logs)}`);
    assert(!rD.text.includes(DS_BALANCE_ERROR) && !rD.logs.some(l => l.includes(DS_BALANCE_ERROR)) && !rD.text.includes('insufficient_balance') && !rD.logs.some(l => l.includes('insufficient_balance')), '46f. 上游错误原文（含「余额不足」的 message / code）既不出站也不进日志');
    assert(getLastGoodProviderIdForTests() === 'zhipu', '46g. 返回 402 的一家不会被记为 last-known-good');

    // 429：DeepSeek 按账号并发限流（不是硅基流动那种按来源 IP 的 RPM / TPM）——同样是 OpenAI 形态的错误体、同样按状态码切换
    resetWikiAskStateForTests();
    const upR = mockUpstream({ deepseek: () => deepseekError(429, 'rate_limit_exceeded', 'Rate limit reached for this account'), zhipu: polite('限流后切到的回答') });
    const aiR = mockAIBinding();
    const rR = await ask(makeEnv(aiR, mockVectorize(aiR, DEFAULT_MATCHES).binding, BOTH_KEYS), {}, { fetch: upR.fetch });
    assert(rR.status === 200 && textOf(parseSse(rR.text)) === '限流后切到的回答' && rR.logs.some(l => l.includes('provider=deepseek fail reason=http_429 detail=HTTP 429')), `46h. DeepSeek 429（限流）→ http_429 并切换，实际 ${JSON.stringify(rR.logs)}`);

    // 三个有 Key 的条目首调全部失败 → 按规范顺序试完三个再进 Workers AI 兜底（按请求体的 model 逐个核对）
    resetWikiAskStateForTests();
    const aiChain = mockAIBinding(() => workersAiStream('兜底接管'));
    const upChain = mockUpstream({
      deepseek: () => deepseekError(402, 'insufficient_balance', DS_BALANCE_ERROR),
      zhipu: () => errorResponse(429),
      'zhipu-4.5-flash': () => errorResponse(429),
    });
    const rChain = await ask(makeEnv(aiChain, mockVectorize(aiChain, DEFAULT_MATCHES).binding, BOTH_KEYS), {}, { fetch: upChain.fetch });
    assert(textOf(parseSse(rChain.text)) === '兜底接管' && upChain.calls.map(c => `${c.provider}(${c.body.model})`).join(' → ') === 'deepseek(deepseek-flash) → zhipu(glm-4.7-flash) → zhipu-4.5-flash(glm-4.5-flash)', `46i. 规范顺序 deepseek(deepseek-flash) → zhipu(glm-4.7-flash) → zhipu-4.5-flash(glm-4.5-flash) → Workers AI，实际 ${upChain.calls.map(c => `${c.provider}(${c.body.model})`).join(' → ')}`);
    assert(chatRuns(aiChain).length === 1, `46j. 三个条目都失败后才调用 Workers AI，实际 ${chatRuns(aiChain).length}`);

    // 整条链里只有一个有 Key 的条目（只配 DEEPSEEK_API_KEY）：恢复候选 = [刚失败的那家, Workers AI]
    resetWikiAskStateForTests();
    const aiOne = mockAIBinding();
    const upOne = mockUpstream({ deepseek: scripted(() => errorResponse(402), () => sseResponse(textSse('同一家补上的回答[1]。'))) });
    const rOne = await ask(makeEnv(aiOne, mockVectorize(aiOne, DEFAULT_MATCHES).binding, DEEPSEEK_ONLY), {}, { fetch: upOne.fetch });
    assert(textOf(parseSse(rOne.text)) === '同一家补上的回答[1]。' && upOne.calls.map(c => `${c.provider}:${isToolless(c.body) ? 'toolless' : 'agent'}`).join(',') === 'deepseek:agent,deepseek:agent,deepseek:toolless', `46k. 一家有 Key：恢复候选 = [failed, workers-ai]——刚失败的那家再试一次（无工具）就答上了，实际 ${upOne.calls.map(c => `${c.provider}:${isToolless(c.body) ? 'toolless' : 'agent'}`).join(',')}`);
    assert(rOne.logs.some(l => l.includes('stage=recover reason=http_402 start attempts=2')) && rOne.logs.some(l => l.includes('stage=recover reason=http_402 done attempt=deepseek')), `46l. 日志：候选数 2、由 deepseek 恢复成功，实际 ${JSON.stringify(rOne.logs)}`);

    // 同一家恢复也失败 → Workers AI 接上（它恒为最后一个候选）
    resetWikiAskStateForTests();
    const aiTwo = mockAIBinding(() => workersAiStream('Workers AI 补上的回答[2]。'));
    const upTwo = mockUpstream({ deepseek: scripted(() => errorResponse(402), () => errorResponse(429)) });
    const rTwo = await ask(makeEnv(aiTwo, mockVectorize(aiTwo, DEFAULT_MATCHES).binding, DEEPSEEK_ONLY), {}, { fetch: upTwo.fetch });
    assert(textOf(parseSse(rTwo.text)) === 'Workers AI 补上的回答[2]。' && upTwo.calls.length === 3 && chatRuns(aiTwo).length === 1, `46m. 一家有 Key：同一家恢复失败 → Workers AI 接上，实际 keyed=${upTwo.calls.length} workers-ai=${chatRuns(aiTwo).length}`);
    resetWikiAskStateForTests();
  }

  console.log('\n── 测试: 工具调用标记泄漏（最后一步禁用工具后，模型把 <tool_call>… 当正文写出来） ──\n');

  {
    // ── 过滤器本身 ──
    // 整段回答就是一个工具调用标记：一个字符都不放行
    const whole = new ToolCallLeakFilter();
    assert(whole.push('<tool_call>site_search<arg_key>query</arg_key><arg_value>11 月 AI 日报 融资名单</arg_value></tool_call>') === '' && whole.leaked, '50a. 整段都是标记 → 不放行，leaked=true');
    assert(whole.end() === '' && whole.push('后面的增量') === '', '50b. 命中标记之后：end 与后续增量都不再放行');

    // 标记跨增量：开标记被切成两半，不能漏出 "<tool_c"
    const split = new ToolCallLeakFilter(0);
    assert(split.push('好的，<tool_c') === '好的，' && !split.leaked, '50c. 标记只出来一半（"<tool_c"）：可能是标记的尾巴先扣着');
    assert(split.push('all>site_search</tool_call>') === '' && split.leaked, '50d. 下一块补全成 <tool_call> → 整段作废，没有尖括号漏出');

    // 像标记开头、其实是正常文本的 "<"：判定之后原样放行
    const bracket = new ToolCallLeakFilter(0);
    assert(bracket.push('当 a <') === '当 a ' && !bracket.leaked, '50e. 正文里的 "<" 先扣着');
    assert(bracket.push(' b 时成立') === '< b 时成立' && !bracket.leaked, '50f. 判定不是标记 → 连同扣着的 "<" 原样放行');
    const tail = new ToolCallLeakFilter(0);
    assert(tail.push('结果是 x <tool') === '结果是 x ' && tail.end() === '<tool' && !tail.leaked, '50g. 段结束时尾巴像标记开头：不是标记，照常返还');

    // 开头暂扣窗口：窗口内的过渡语 + 标记 → 过渡语跟着标记一起丢弃（不给用户留半句没下文的话）
    const preamble = new ToolCallLeakFilter();
    assert(preamble.push('让我再搜索一下最新的内容：') === '' && !preamble.leaked, '50h. 开头 32 个字符以内先不下发');
    assert(preamble.push('<tool_call>site_search</tool_call>') === '' && preamble.leaked && preamble.end() === '', '50i. 过渡语之后是标记 → 过渡语也丢弃');

    // 过渡语超出暂扣窗口：窗口一超，缓存的与本次的一并放行（收不回来）；其后出现标记仍判 leaked
    const longPreamble = new ToolCallLeakFilter(4);
    assert(longPreamble.push('让我') === '' && longPreamble.push('再搜索一下：') === '让我再搜索一下：', '50j. 超出暂扣窗口 → 暂存的一并放行，一个字符不丢');
    assert(longPreamble.push('<arg_key>query</arg_key>') === '' && longPreamble.leaked, '50k. 之后出现标记 → leaked=true，其后不再放行');

    // 正常回答：不足窗口的短回答在段结束时完整返还
    const short = new ToolCallLeakFilter();
    assert(short.push('未在站内内容中找到相关内容。') === '' && short.end() === '未在站内内容中找到相关内容。' && !short.leaked, '50l. 短回答：段结束时完整返还，leaked=false');

    // 正常的长回答：涓流成很多小块、含 "<" 和「像标记的片段」，拼起来与原文一字不差
    const pieces = ['条件 a <', ' b 时成立；<tool', '> 不是标记，x<arg_value', ' 也只是普通文字。\n第二段：<', 'tool_calll ', '同样只是文字。', '再加一句凑够暂扣窗口之外的第二段，确认开头缓存的部分也会放行出来。'];
    const normal = new ToolCallLeakFilter();
    const streamed = pieces.map(piece => normal.push(piece)).join('');
    assert(streamed === pieces.join('') && !normal.leaked, `50m. 正常回答涓流送达：与原文一字不差，实际 "${streamed}"`);

    // 孤立的闭合标记（没有开标记）同样算泄漏：标记本身丢弃
    const stray = new ToolCallLeakFilter(0);
    assert(stray.push('答案的一半</arg_value>') === '答案的一半' && stray.leaked, '50n. 孤立的闭合标记：标记丢弃，leaked=true');
  }

  {
    // ── 线上形态复现：检索 → 再检索 → 最后一步（禁用工具）整段是 <tool_call> 标记 ──
    // 标记一个字符都不能出站；这一步按「没答上来」处理，答案由作答步恢复补上，客户端看不到空的 text part
    resetWikiAskStateForTests();
    const ai = mockAIBinding();
    const up = mockUpstream({ zhipu: leakOnFinalStep('11 月 融资 名单', '恢复给出的答案[1]。') });
    const env = makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding, ZHIPU_ONLY);
    const r = await ask(env, {}, { fetch: up.fetch });
    const chunks = parseSse(r.text);
    const types = chunks.map(c => c.type);
    assert(r.status === 200 && (r.headers.get('content-type') ?? '').startsWith('text/event-stream'), `51a. 仍是流式响应，实际 ${r.status} ${r.headers.get('content-type')}`);
    assert(!/<\/?(tool_call|arg_key|arg_value)>/.test(JSON.stringify(chunks)) && !JSON.stringify(chunks).includes('融资名单'), `51b. 整条流里没有任何标记、也没有标记里的内容，实际 ${JSON.stringify(chunks.filter(c => c.type.startsWith('text')))}`);
    assert(textPartsOf(chunks).map(p => p.text).join('|') === '恢复给出的答案[1]。', `51c. 客户端只看到恢复答案一个 text part，实际 ${JSON.stringify(textPartsOf(chunks))}`);
    assert(countTypes(chunks, 'text-start') === 1 && countTypes(chunks, 'text-end') === 1, `51d. 标记那一段没有留下（空的）text part，实际 start=${countTypes(chunks, 'text-start')} end=${countTypes(chunks, 'text-end')}`);
    assert(up.calls.length === 4 && up.calls.map(c => c.provider).join(',') === 'zhipu,zhipu,zhipu,zhipu-4.5-flash', `51e. agent 3 步 + 恢复 1 次（另一家 glm-4.5-flash 先试），实际 ${up.calls.map(c => c.provider).join(',')}`);
    assert(up.calls[2].body.tool_choice === 'none' && Array.isArray(up.calls[2].body.tools) && systemOf(up.calls[2].body).includes('检索阶段已经结束：已完成 2 次检索'), `51f. 最后一步的请求：tool_choice=none（tools 仍在），系统提示追加「检索已结束、直接作答」，实际 ${systemOf(up.calls[2].body).slice(-120)}`);
    assert(up.calls[0].body.tool_choice === 'required' && up.calls[1].body.tool_choice === 'auto' && up.calls.slice(0, 2).every(c => Array.isArray(c.body.tools)) && systemOf(up.calls[0].body).includes('最多检索 2 次') && !systemOf(up.calls[1].body).includes('检索阶段已经结束'), `51g. 前两步：required → auto、带工具；系统提示写明检索预算，中间步不追加最后一步的指令`);
    assert(isRecovery(up.calls[3].body) && systemOf(up.calls[3].body).includes('A0-文章甲的正文内容'), `51h. 恢复请求不带工具，用已检索到的内容作上下文`);
    assert(r.logs.some(l => l.includes('interrupted reason=empty detail=tool-call markup emitted as text')) && r.logs.some(l => l.includes('stage=recover reason=empty done attempt=zhipu-4.5-flash')), `51i. 日志：泄漏 → 判为没答上来 → 恢复成功，实际 ${JSON.stringify(r.logs)}`);
    assert(types[0] === 'start' && types[types.length - 1] === 'finish' && countTypes(chunks, 'finish') === 1 && !chunks.some(c => c.type === 'error'), `51j. start / finish 各一次、无 error，实际 ${types.join(',')}`);
    // 第二次检索命中的是同一批来源：SourceTable 去重后没有新来源，不再重发快照
    assert(types.filter(t => t === SOURCES_DATA_TYPE).length === 1 && types.filter(t => t === 'tool-output-available').length === 2 && types.filter(t => t === 'tool-input-available').length === 2, `51k. 两次检索的过程（工具 part）都还在；来源没有新增就不重发快照，实际 ${JSON.stringify(types)}`);
    const replayed = await replayClient(chunks);
    assert(replayed.errors.length === 0 && replayed.parts.filter(p => p.type === 'text').map(p => p.text).join('|') === '恢复给出的答案[1]。', `51l. 真实客户端状态机：无错，正文只有恢复答案，实际 ${JSON.stringify(replayed)}`);

    // 线上另一形态（2026-12-25）：第 2 步调工具前先吐一个只含换行的 text part。整段只有空白 → 不成段，
    // 客户端只看到最终答案那一段；第 3 步正常作答，不触发恢复
    resetWikiAskStateForTests();
    const upWs = mockUpstream({
      zhipu: call => {
        if (isFirstStep(call.body)) return sseResponse(toolCallSse({ query: '融资' }, 'c1'));
        if (isFinalAgentStep(call.body)) return sseResponse(textSse('最终答案[1]。'));
        return sseResponse(chunkLine({ role: 'assistant', content: '\n' }) + toolCallSse({ query: '融资 名单' }, 'c2'));
      },
    });
    const rWs = await ask(makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, ZHIPU_ONLY), {}, { fetch: upWs.fetch });
    const chunksWs = parseSse(rWs.text);
    assert(upWs.calls.length === 3 && textPartsOf(chunksWs).map(p => p.text).join('|') === '最终答案[1]。' && countTypes(chunksWs, 'text-start') === 1 && !rWs.logs.some(l => l.includes('stage=recover')), `51n. 调工具前的空白 text part 不下发：只有最终答案一段，不触发恢复，实际 ${JSON.stringify(textPartsOf(chunksWs))}`);
    resetWikiAskStateForTests();

    // 英文：指令与提示词的英文版
    resetWikiAskStateForTests();
    const upEn = mockUpstream({ zhipu: leakOnFinalStep('november funding', 'Recovered answer [1].') });
    const rEn = await ask(makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, ZHIPU_ONLY), { lang: 'en' }, { fetch: upEn.fetch });
    const chunksEn = parseSse(rEn.text);
    assert(textOf(chunksEn) === 'Recovered answer [1].' && upEn.calls.length === 4 && systemOf(upEn.calls[2].body).includes('The search phase is over: 2 searches have been run') && systemOf(upEn.calls[0].body).includes('Search at most 2 times'), `51m. 英文：同样过滤并恢复；最后一步指令是英文，实际 ${JSON.stringify(textPartsOf(chunksEn))} ${systemOf(upEn.calls[2].body).slice(-90)}`);

    // 作答步（第 2 步，带工具）直接把工具调用写成正文：同样过滤 + 恢复
    resetWikiAskStateForTests();
    const up2 = mockUpstream({
      zhipu: call => isFirstStep(call.body)
        ? sseResponse(toolCallSse({ query: '融资' }))
        : sseResponse(isRecovery(call.body) ? textSse('恢复的答案[2]。') : leakSse()),
    });
    const r2 = await ask(makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, ZHIPU_ONLY), {}, { fetch: up2.fetch });
    const chunks2 = parseSse(r2.text);
    assert(up2.calls.length === 3 && textPartsOf(chunks2).map(p => p.text).join('|') === '恢复的答案[2]。', `52a. 第 2 步就泄漏：agent 2 次 + 恢复 1 次，客户端只看到恢复答案，实际 ${up2.calls.map(c => c.provider).join(',')} ${JSON.stringify(textPartsOf(chunks2))}`);

    // 过渡语 + 标记（都在暂扣窗口内）：过渡语不留，客户端只有恢复答案
    resetWikiAskStateForTests();
    const up3 = mockUpstream({
      zhipu: call => isFirstStep(call.body)
        ? sseResponse(toolCallSse({ query: '融资' }))
        : sseResponse(isRecovery(call.body) ? textSse('恢复的答案[3]。') : leakSse(['让我再搜索一下：', ...LEAK_PARTS])),
    });
    const r3 = await ask(makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, ZHIPU_ONLY), {}, { fetch: up3.fetch });
    const chunks3 = parseSse(r3.text);
    assert(textPartsOf(chunks3).map(p => p.text).join('|') === '恢复的答案[3]。' && !JSON.stringify(chunks3).includes('让我再搜索一下'), `53. 过渡语在暂扣窗口内 → 随标记一起丢弃，实际 ${JSON.stringify(textPartsOf(chunks3))}`);
    resetWikiAskStateForTests();
  }

  console.log('\n── 测试: text part 开头的暂扣窗口 ──\n');

  {
    // 断流时不足窗口的半截正文从未下发：客户端只看到恢复答案（不给用户留半句没下文的话）
    const up = mockUpstream({ zhipu: scripted(() => brokenStreamResponse('半截'), () => sseResponse(textSse('补全的答案。'))) });
    const chunks = parseSse((await ask(makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, ZHIPU_ONLY), {}, { fetch: up.fetch })).text);
    assert(textPartsOf(chunks).map(p => p.text).join('|') === '补全的答案。' && countTypes(chunks, 'text-start') === 1 && countTypes(chunks, 'text-end') === 1, `54a. 半截正文（不足 32 字符）断流 → 不下发、不留空段，只有恢复答案，实际 ${JSON.stringify(textPartsOf(chunks))}`);

    // Workers AI 兜底线同理：没有恢复，以 error 收尾，流里一个 text part 都没有
    resetWikiAskStateForTests();
    let pulls = 0;
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls++ === 0) {
          controller.enqueue(enc().encode(chunkLine({ role: 'assistant', content: '半截兜底' })));
          return undefined;
        }
        return new Promise<void>(resolve => {
          setTimeout(() => {
            controller.error(new Error('binding broke'));
            resolve();
          }, 5);
        });
      },
    });
    const ai = mockAIBinding(() => broken);
    const r2 = await ask(makeEnv(ai, mockVectorize(ai, DEFAULT_MATCHES).binding), {});
    const chunks2 = parseSse(r2.text);
    assert(countTypes(chunks2, 'text-start') === 0 && countTypes(chunks2, 'text-end') === 0 && chunks2[chunks2.length - 1].type === 'error', `54b. 兜底流半截断开：没有 text part、error 收尾，实际 ${chunks2.map(c => c.type).join(',')}`);

    // 正常回答不受影响：含 "<" 与「像标记的片段」、涓流成小块，一字不差；不触发恢复
    resetWikiAskStateForTests();
    const answerPieces = ['条件 a <', ' b 时成立；<tool', '> 不是标记，x<arg_value', ' 也只是普通文字。'];
    const up3 = mockUpstream({ zhipu: call => isFirstStep(call.body) ? sseResponse(toolCallSse({ query: '融资' })) : sseResponse(trickleSse(answerPieces)) });
    const r3 = await ask(makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, ZHIPU_ONLY), {}, { fetch: up3.fetch });
    const chunks3 = parseSse(r3.text);
    assert(up3.calls.length === 2 && textOf(chunks3) === answerPieces.join('') && !r3.logs.some(l => l.includes('stage=recover')), `55a. 正常回答（不足窗口、含尖括号）：段结束时完整送达，不触发恢复，实际 "${textOf(chunks3)}"`);
    resetWikiAskStateForTests();

    // 跨过暂扣窗口的长回答：缓存的 32 个字符在窗口放行时一并发出，不丢开头
    resetWikiAskStateForTests();
    const longAnswer = `${LONG_FRAG}第二段继续往下写，足够长，稳稳越过开头的暂扣窗口。`;
    const up4 = mockUpstream({ zhipu: call => isFirstStep(call.body) ? sseResponse(toolCallSse({ query: '融资' })) : sseResponse(trickleSse([longAnswer.slice(0, 20), longAnswer.slice(20, 33), longAnswer.slice(33)])) });
    const r4 = await ask(makeEnv(mockAIBinding(), mockVectorize(mockAIBinding(), DEFAULT_MATCHES).binding, ZHIPU_ONLY), {}, { fetch: up4.fetch });
    const chunks4 = parseSse(r4.text);
    assert(up4.calls.length === 2 && textOf(chunks4) === longAnswer && textPartsOf(chunks4).length === 1, `55b. 跨过暂扣窗口的长回答：开头不丢、只有一个 text part，实际 "${textOf(chunks4)}"`);
    resetWikiAskStateForTests();

    // 恢复流自己泄漏标记：这一位候选作废，轮到下一个（Workers AI 恒在最后）
    resetWikiAskStateForTests();
    const ai5 = mockAIBinding(() => workersAiStream('兜底的答案[1]。'));
    const up5 = mockUpstream({
      zhipu: call => isFirstStep(call.body) ? sseResponse(toolCallSse({ query: '融资' })) : errorResponse(429),
      'zhipu-4.5-flash': () => sseResponse(leakSse()),
    });
    const r5 = await ask(makeEnv(ai5, mockVectorize(ai5, DEFAULT_MATCHES).binding, ZHIPU_ONLY), {}, { fetch: up5.fetch });
    const chunks5 = parseSse(r5.text);
    // 恢复候选顺序：另一家（glm-4.5-flash）→ 刚失败的那家（zhipu，再试一次仍 429）→ Workers AI
    assert(up5.calls.map(c => c.provider).join(',') === 'zhipu,zhipu,zhipu-4.5-flash,zhipu' && textOf(chunks5) === '兜底的答案[1]。' && countTypes(chunks5, 'text-start') === 1, `56a. 恢复流泄漏 → 作废 → 下一位候选 → Workers AI 接上，客户端只看到兜底答案，实际 ${up5.calls.map(c => c.provider).join(',')} "${textOf(chunks5)}"`);
    assert(r5.logs.some(l => l.includes('attempt=zhipu-4.5-flash fail reason=empty detail=tool-call markup emitted as text')) && r5.logs.some(l => l.includes('attempt=workers-ai ok')), `56b. 日志记录恢复流泄漏，实际 ${JSON.stringify(r5.logs)}`);
    // 第 2 步必须真的是 429 路径。此前的写法把 errorResponse(429) 又包了一层 sseResponse(...)：上游实际返回的是
    // 200 + "[object Response]"，SDK 抛 TypeError → 走的是 api_error，上面注释里的「仍 429」名不副实（那也是个存量类型错误）
    assert(r5.logs.some(l => l.includes('stage=agent provider=zhipu interrupted reason=http_429 detail=HTTP 429')) && r5.logs.some(l => l.includes('attempt=zhipu fail reason=http_429 detail=HTTP 429')), `56c. 提交后的中断 reason=http_429、刚失败的那家在恢复里再试仍是 http_429（真实的 429 路径，不是 api_error），实际 ${JSON.stringify(r5.logs.filter(l => l.includes('interrupted') || l.includes('attempt=zhipu ')))}`);
    resetWikiAskStateForTests();
  }

  console.log('\n── 测试: 全局防线结算 ──\n');

  {
    // 给迟到的事件一个事件循环的机会再结算
    await new Promise(resolve => setTimeout(resolve, 30));
    assert(realNetworkAttempts === 0, `Z1. 全程零真实网络调用，实际 ${realNetworkAttempts}`);
    assert(unhandled.length === 0, `Z2. 全程零未处理的 Promise 拒绝，实际 ${unhandled.length}: ${unhandled.slice(0, 2).map(String).join(' | ')}`);
    // mock 路由写错 / 被测代码调了不该调的条目：这类 Error 会被生产代码当成一次 provider 失败吞掉，必须在这里兜住
    assert(unexpectedUpstreamCalls.length === 0, `Z3. 全程零「没有 handler 的上游调用」，实际 ${unexpectedUpstreamCalls.length}: ${unexpectedUpstreamCalls.slice(0, 3).join(' | ')}`);
  }

  console.log(`\n═══════════════════════════════`);
  console.log(`  通过: ${passed}  失败: ${failed}`);
  console.log(`\n═══════════════════════════════\n`);
  finished = true;
  if (failed > 0) process.exit(1);
}

// 用例里抛出的异常要变成非零退出码，而不是依赖 Node 对未处理拒绝的默认行为
main().catch(error => {
  console.error('\n  FAIL: 测试进程异常终止');
  console.error(error);
  process.exit(1);
});
