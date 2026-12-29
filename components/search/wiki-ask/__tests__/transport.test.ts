/**
 * transport.ts 回放测试 — 用 @ai-sdk/react 真实的 Chat 状态机跑自定义 transport
 *
 * 被测的是「transport 吐出的 chunk 流，经 SDK 折叠后消息长什么样」：合成降级流能否干净结束、
 * 来源快照是否原地覆盖、tool-input-error 是否被误判成流失败，都只有在真实状态机上才测得出来。
 * 全程零真实网络：fetch 注入，响应体按线上契约（design §4.1）构造。
 * 末尾另附 site-path.ts（回答正文里的站内 / 外链判定）的纯函数断言——它同样不依赖 React，放在这里一起跑。
 *
 * 运行: npx tsx components/search/wiki-ask/__tests__/transport.test.ts
 */

import { Chat } from '@ai-sdk/react';
import {
  createWikiAskTransport,
  getWikiAskErrorCode,
  WikiAskApiError,
  type WikiAskChunk,
  type WikiAskMessage,
  type WikiAskTransport,
  type WikiSourceEntry,
} from '../transport';
import { isSitePath } from '../site-path';
import type { WikiSearchResultItem } from '@/components/search/WikiSearchResults';

// ─── 测试工具 ───

let passed = 0;
let failed = 0;

function assert(condition: boolean, msg: string) {
  if (condition) { passed++; }
  else { console.error(`  FAIL: ${msg}`); failed++; }
}

const encoder = new TextEncoder();

/** 把 chunk 数组编码成线上形态的 SSE 文本：每行 `data: {json}` + 空行，`data: [DONE]` 收尾 */
function sseText(chunks: object[], eol = '\n'): string {
  return [...chunks, '[DONE]']
    .map((c) => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}${eol}${eol}`)
    .join('');
}

/** 按给定切片把 SSE 文本切成若干字节块（模拟网络分片） */
function sseBytes(chunks: object[], splits: number[] = []): Uint8Array[] {
  const bytes = encoder.encode(sseText(chunks));
  if (splits.length === 0) return [bytes];
  const out: Uint8Array[] = [];
  let from = 0;
  for (const at of splits) {
    out.push(bytes.slice(from, at));
    from = at;
  }
  out.push(bytes.slice(from));
  return out;
}

function eventStreamResponse(chunks: Uint8Array[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(c);
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface Recorded {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

interface Harness {
  chat: Chat<WikiAskMessage>;
  calls: Recorded[];
  statuses: string[];
  finishReasons: Array<string | undefined>;
}

/** 驱动一个 Chat：fetch 被替换成 responder，并记录每次请求与状态迁移 */
function makeChat(responder: (recorded: Recorded, index: number) => Response): Harness {
  const calls: Recorded[] = [];
  const statuses: string[] = [];
  const finishReasons: Array<string | undefined> = [];
  const transport: WikiAskTransport = createWikiAskTransport({
    api: 'https://sync.test/wiki/ask?lang=zh',
    fetch: async (input, init) => {
      const recorded: Recorded = {
        url: String(input),
        init: init ?? {},
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      };
      calls.push(recorded);
      return responder(recorded, calls.length - 1);
    },
  });
  const chat = new Chat<WikiAskMessage>({
    transport,
    onFinish: ({ finishReason }) => { finishReasons.push(finishReason); },
  });
  chat['~registerStatusCallback'](() => statuses.push(chat.status));
  return { chat, calls, statuses, finishReasons };
}

function lastAssistant(chat: Chat<WikiAskMessage>) {
  return [...chat.messages].reverse().find((m) => m.role === 'assistant');
}

/** 最后一条 assistant 消息的正文（没有 text part 时为 undefined） */
function textOf(chat: Chat<WikiAskMessage>): string | undefined {
  const part = lastAssistant(chat)?.parts.find((p) => p.type === 'text');
  return part?.type === 'text' ? part.text : undefined;
}

const tick = () => new Promise((r) => setTimeout(r, 10));

// ─── 夹具（形状取自 2026-12-25 线上实录） ───

const STREAM_ERROR_TEXT = '回答生成中断，请稍后重试。';
const TOOL = 'call_0364d6c66f46443388d6e7d8';

const source = (n: number, type: 'article' | 'wiki' = 'article'): WikiSourceEntry => ({
  n,
  type,
  title: `李自在AI 日报 | 2026-11-0${n}`,
  path: type === 'wiki' ? '工程 › 部署' : '',
  chunkHeading: '融资与投资 › 近期重大融资事件',
  url: `/zh/article/ai-fast-learning-2026-11-0${n}`,
  ...(type === 'article' ? { category: 'daily-news' } : {}),
});

const RESULT: WikiSearchResultItem = {
  type: 'article',
  slug: 'ai-fast-learning-2026-11-05',
  title: '李自在AI 日报 | 2026-11-05',
  path: '',
  snippet: '本周融资与投资动态……',
  chunkHeading: '融资与投资',
  score: 0.82,
  url: '/zh/article/ai-fast-learning-2026-11-05',
  category: 'daily-news',
};

/** 一次正常的两步回答：检索 → 来源快照 → 正文 */
function answerChunks(): object[] {
  return [
    { type: 'start', messageId: 'a_0' },
    { type: 'start-step' },
    { type: 'tool-input-start', toolCallId: TOOL, toolName: 'site_search' },
    { type: 'tool-input-delta', toolCallId: TOOL, inputTextDelta: '{"query":"融资 日报"}' },
    { type: 'tool-input-available', toolCallId: TOOL, toolName: 'site_search', input: { query: '融资 日报' } },
    { type: 'data-wiki-sources', id: 'sources', data: [source(1), source(2), source(3)] },
    { type: 'tool-output-available', toolCallId: TOOL, output: { query: '融资 日报', hitCount: 6 } },
    { type: 'finish-step' },
    { type: 'start-step' },
    { type: 'text-start', id: 'txt-0' },
    { type: 'text-delta', id: 'txt-0', delta: '11 月的日报' },
    { type: 'text-delta', id: 'txt-0', delta: '提到了多起融资 [1]。' },
    { type: 'text-end', id: 'txt-0' },
    { type: 'finish-step' },
    { type: 'finish', finishReason: 'stop' },
  ];
}

async function main() {
  // ══════════════════════════════════════════
  // 1 正常流：请求形态 + 折叠后的消息
  // ══════════════════════════════════════════
  console.log('\n── 1 正常流回放 ──');
  {
    const h = makeChat(() => eventStreamResponse(sseBytes(answerChunks())));
    await h.chat.sendMessage({ text: '11 月的日报提到过哪些融资？' });

    assert(h.chat.status === 'ready', '1a 结束后 status=ready');
    assert(h.chat.error === undefined, '1b 无 error');
    assert(h.statuses.join('>') === 'submitted>streaming>ready', `1c 状态迁移（实际 ${h.statuses.join('>')}）`);
    assert(h.finishReasons[0] === 'stop', '1d onFinish 收到 finishReason=stop');

    const call = h.calls[0];
    assert(call.url === 'https://sync.test/wiki/ask?lang=zh', '1e 请求 URL 指向端点');
    assert(call.init.method === 'POST', '1f POST');
    assert(JSON.stringify(call.init.headers) === '{"content-type":"application/json"}', '1g 请求头只有 content-type（预检只放行它）');
    assert(call.init.credentials === 'omit', '1h credentials=omit（端点不允许凭据）');
    const user = h.chat.messages[0];
    assert(call.body.id === h.chat.id, '1i body.id = chatId');
    assert(call.body.trigger === 'submit-message', '1j body.trigger');
    assert(!('messageId' in call.body), '1k 新提问不带 messageId');
    assert(
      JSON.stringify(call.body.messages) === JSON.stringify([{ id: user.id, role: 'user', parts: [{ type: 'text', text: '11 月的日报提到过哪些融资？' }] }]),
      '1l body.messages 为 UI chat request 形态',
    );

    assert(h.chat.messages.length === 2, '1m 一问一答两条消息');
    const assistant = lastAssistant(h.chat);
    assert(assistant?.id === 'a_0', '1n assistant id 取自 start.messageId');
    assert(
      assistant?.parts.map((p) => p.type).join(',') === 'step-start,tool-site_search,data-wiki-sources,step-start,text',
      `1o parts 顺序（实际 ${assistant?.parts.map((p) => p.type).join(',')}）`,
    );

    const tool = assistant?.parts.find((p) => p.type === 'tool-site_search');
    assert(
      tool?.type === 'tool-site_search' && tool.state === 'output-available' && tool.output?.hitCount === 6 && tool.input.query === '融资 日报',
      '1p 工具 part：output-available + hitCount/input',
    );

    const sources = assistant?.parts.find((p) => p.type === 'data-wiki-sources');
    assert(
      sources?.type === 'data-wiki-sources' && sources.id === 'sources' && sources.data.length === 3 && sources.data[0].n === 1,
      '1q 来源 part：id=sources，3 条',
    );

    const text = assistant?.parts.find((p) => p.type === 'text');
    assert(
      text?.type === 'text' && text.text === '11 月的日报提到了多起融资 [1]。' && text.state === 'done',
      '1r 文本 part 拼接完整且已闭合',
    );
  }

  // ══════════════════════════════════════════
  // 2 流式过程：来源先于正文可见
  // ══════════════════════════════════════════
  console.log('\n── 2 流式过程（来源先于正文） ──');
  {
    let push: (chunk: Uint8Array) => void = () => {};
    let close: () => void = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (chunk) => controller.enqueue(chunk);
        close = () => controller.close();
      },
    });
    const h = makeChat(() => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const sending = h.chat.sendMessage({ text: '来源会先到吗' });
    await tick();

    // 前半段：检索 + 来源，正文还没开始
    push(encoder.encode(answerChunks().slice(0, 7).map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')));
    await tick();
    const mid = lastAssistant(h.chat);
    assert(h.chat.status === 'streaming', '2a 收到内容后 status=streaming');
    assert(mid?.parts.some((p) => p.type === 'data-wiki-sources') === true, '2b 来源卡片已出现在消息上');
    assert(mid?.parts.some((p) => p.type === 'text') === false, '2c 此时还没有正文');

    // 后半段：正文 + 收尾
    push(encoder.encode(answerChunks().slice(7).map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'));
    close();
    await sending;
    assert(h.chat.status === 'ready' && h.chat.error === undefined, '2d 收尾后 ready');
    const done = lastAssistant(h.chat);
    assert(done?.parts.filter((p) => p.type === 'text').length === 1, '2e 正文只有 1 个 text part');
    assert(done?.parts.filter((p) => p.type === 'data-wiki-sources').length === 1, '2f 来源 part 只有 1 个');
  }

  // ══════════════════════════════════════════
  // 3 来源快照同 id 原地覆盖
  // ══════════════════════════════════════════
  console.log('\n── 3 来源快照原地覆盖 ──');
  {
    const chunks = [
      { type: 'start', messageId: 'a_1' },
      { type: 'data-wiki-sources', id: 'sources', data: [source(1), source(2)] },
      { type: 'start-step' },
      { type: 'data-wiki-sources', id: 'sources', data: [source(1), source(2), source(3), source(4)] },
      { type: 'text-start', id: 'txt-0' },
      { type: 'text-delta', id: 'txt-0', delta: '答' },
      { type: 'text-end', id: 'txt-0' },
      { type: 'finish', finishReason: 'stop' },
    ];
    const h = makeChat(() => eventStreamResponse(sseBytes(chunks)));
    await h.chat.sendMessage({ text: '多轮检索' });
    const parts = lastAssistant(h.chat)?.parts.filter((p) => p.type === 'data-wiki-sources');
    assert(parts?.length === 1, '3a 两次快照只留 1 个 part');
    assert(parts?.[0]?.type === 'data-wiki-sources' && parts[0].data.length === 4, '3b 内容是最新快照（4 条）');
    assert(h.chat.status === 'ready', '3c ready');
  }

  // ══════════════════════════════════════════
  // 4 降级 JSON → 合成流
  // ══════════════════════════════════════════
  console.log('\n── 4 降级（200 + application/json） ──');
  {
    const results = [RESULT, { ...RESULT, slug: 'b', url: '/zh/article/b', title: 'B' }];
    const h = makeChat(() => jsonResponse({ aiEnabled: false, results, total: 2, code: 'LLM_UNAVAILABLE' }));
    await h.chat.sendMessage({ text: '随便问问' });

    assert(h.chat.status === 'ready', '4a 本轮干净结束：status=ready');
    assert(h.chat.error === undefined, '4b 无 error');
    assert(!h.statuses.includes('error'), '4c 状态从未进入 error');
    assert(h.finishReasons[0] === 'stop', '4d finishReason=stop（与正常回答同形收尾）');
    const assistant = lastAssistant(h.chat);
    assert(assistant?.parts.length === 1 && assistant.parts[0].type === 'data-wiki-degraded', '4e assistant 消息上只有降级 data part');
    const part = assistant?.parts[0];
    assert(
      part?.type === 'data-wiki-degraded' && part.id === 'degraded' && part.data.length === 2 && part.data[1].url === '/zh/article/b',
      '4f data 即检索结果',
    );
  }

  // ══════════════════════════════════════════
  // 5 合成流最小形态（对照实验：直接喂 chunk 给 SDK 状态机）
  // ══════════════════════════════════════════
  console.log('\n── 5 合成流最小形态 ──');
  {
    const run = async (chunks: WikiAskChunk[]) => {
      const chat = new Chat<WikiAskMessage>({
        transport: {
          sendMessages: async () =>
            new ReadableStream({
              start(controller) {
                for (const c of chunks) controller.enqueue(c);
                controller.close();
              },
            }),
          reconnectToStream: async () => null,
        },
      });
      await chat.sendMessage({ text: 'q' });
      return {
        status: chat.status,
        error: chat.error,
        parts: lastAssistant(chat)?.parts ?? [],
      };
    };

    const data: WikiAskChunk = { type: 'data-wiki-degraded', id: 'degraded', data: [RESULT] };
    const onlyData = await run([data]);
    assert(
      onlyData.status === 'ready' && onlyData.error === undefined && onlyData.parts.map((p) => p.type).join(',') === 'data-wiki-degraded',
      '5a 只发 1 个 data chunk：同样干净结束并留下 part',
    );

    const empty = await run([{ type: 'start' }, { type: 'finish', finishReason: 'stop' }]);
    assert(
      empty.status === 'ready' && empty.error === undefined && empty.parts.length === 0,
      '5b 只有 start+finish：不报错，但消息是空的（= 默认 transport 把降级 JSON 当 SSE 解析的下场）',
    );

    const nothing = await run([]);
    assert(nothing.status === 'ready' && nothing.error === undefined && nothing.parts.length === 0, '5c 零 chunk：同样不报错、没有 assistant 消息');
  }

  // ══════════════════════════════════════════
  // 6 非 2xx → WikiAskApiError → error 态
  // ══════════════════════════════════════════
  console.log('\n── 6 非 2xx 错误 ──');
  {
    const body = '{"error":"rate limited (5 req/min)","code":"RATE_LIMITED"}';
    const h = makeChat(() => jsonResponse(JSON.parse(body), 429));
    await h.chat.sendMessage({ text: '会被限流吗' });

    assert(h.chat.status === 'error', '6a status=error');
    assert(h.chat.error instanceof WikiAskApiError, '6b error 是 WikiAskApiError');
    const err = h.chat.error as WikiAskApiError;
    assert(err.statusCode === 429, '6c statusCode');
    assert(err.responseBody === body, '6d responseBody 原文保留');
    assert(getWikiAskErrorCode(h.chat.error) === 'RATE_LIMITED', '6e 解析出 code');
    assert(h.chat.messages.length === 1 && h.chat.messages[0].role === 'user', '6f 只有用户消息（没有半截 assistant 消息）');

    const nonJson = new WikiAskApiError({ statusCode: 502, responseBody: '<html>bad gateway</html>' });
    assert(nonJson.code === undefined && nonJson.statusCode === 502, '6g 边缘 HTML 错误页解析不出 code');
  }

  // ══════════════════════════════════════════
  // 7 流级 error chunk
  // ══════════════════════════════════════════
  console.log('\n── 7 流级 error chunk ──');
  {
    const chunks = [
      { type: 'start', messageId: 'a_2' },
      { type: 'data-wiki-sources', id: 'sources', data: [source(1)] },
      { type: 'text-start', id: 'txt-0' },
      { type: 'text-delta', id: 'txt-0', delta: '半句' },
      { type: 'error', errorText: STREAM_ERROR_TEXT },
    ];
    const h = makeChat(() => eventStreamResponse(sseBytes(chunks)));
    await h.chat.sendMessage({ text: '会断吗' });

    assert(h.chat.status === 'error', '7a status=error');
    assert(h.chat.error?.message === STREAM_ERROR_TEXT, '7b error.message = 服务端流级文案');
    assert(!(h.chat.error instanceof WikiAskApiError), '7c 不是端点错误（无 code）');
    assert(getWikiAskErrorCode(h.chat.error) === undefined, '7d getWikiAskErrorCode 返回 undefined');
    assert(lastAssistant(h.chat)?.parts.some((p) => p.type === 'data-wiki-sources') === true, '7e 已到的来源保留');
    assert(h.finishReasons[0] === undefined, '7f 没有收到 finish');
  }

  // ══════════════════════════════════════════
  // 8 tool-input-error 不算本轮失败
  // ══════════════════════════════════════════
  console.log('\n── 8 tool-input-error ──');
  {
    const chunks = [
      { type: 'start', messageId: 'a_3' },
      { type: 'start-step' },
      { type: 'tool-input-error', toolCallId: 'bad', toolName: 'site_search', input: { q: 1 }, errorText: STREAM_ERROR_TEXT },
      { type: 'finish-step' },
      { type: 'start-step' },
      { type: 'text-start', id: 'txt-0' },
      { type: 'text-delta', id: 'txt-0', delta: '照常回答' },
      { type: 'text-end', id: 'txt-0' },
      { type: 'finish-step' },
      { type: 'finish', finishReason: 'stop' },
    ];
    const h = makeChat(() => eventStreamResponse(sseBytes(chunks)));
    await h.chat.sendMessage({ text: '入参不合法' });

    assert(h.chat.status === 'ready' && h.chat.error === undefined, '8a 流照常结束：ready、无 error');
    const tool = lastAssistant(h.chat)?.parts.find((p) => p.type === 'tool-site_search');
    assert(
      tool?.type === 'tool-site_search' && tool.state === 'output-error' && tool.errorText === STREAM_ERROR_TEXT,
      '8b 只有工具 part 是失败态',
    );
    assert(lastAssistant(h.chat)?.parts.some((p) => p.type === 'text' && p.text === '照常回答') === true, '8c 后面的回答正常到达');
  }

  // ══════════════════════════════════════════
  // 9 多个 text part 按顺序保留（作答步恢复 / 兜底文案）
  // ══════════════════════════════════════════
  console.log('\n── 9 多个 text part ──');
  {
    const chunks = [
      { type: 'start', messageId: 'a_4' },
      { type: 'text-start', id: 'txt-0' },
      { type: 'text-delta', id: 'txt-0', delta: '半截' },
      { type: 'text-end', id: 'txt-0' },
      { type: 'text-start', id: 'txt-0' },
      { type: 'text-delta', id: 'txt-0', delta: '完整回答' },
      { type: 'text-end', id: 'txt-0' },
      { type: 'finish', finishReason: 'stop' },
    ];
    const h = makeChat(() => eventStreamResponse(sseBytes(chunks)));
    await h.chat.sendMessage({ text: '恢复' });
    const texts = lastAssistant(h.chat)?.parts.filter((p) => p.type === 'text') ?? [];
    assert(texts.length === 2, '9a 同 id 的两次 text-start = 两个 part');
    assert(texts.map((p) => (p.type === 'text' ? p.text : '')).join('|') === '半截|完整回答', '9b 顺序保留');
  }

  // ══════════════════════════════════════════
  // 10 上行瘦身：历史只发服务端会读的字段
  // ══════════════════════════════════════════
  console.log('\n── 10 上行瘦身 ──');
  {
    const h = makeChat(() => eventStreamResponse(sseBytes(answerChunks())));
    await h.chat.sendMessage({ text: '第一问' });
    // 追加一轮降级（模拟 AI 不可用的那一轮），再追问
    h.chat.messages = [
      ...h.chat.messages,
      { id: 'a_deg', role: 'assistant', parts: [{ type: 'data-wiki-degraded', id: 'degraded', data: [RESULT] }] },
    ];
    h.calls.length = 0;
    await h.chat.sendMessage({ text: '第二问' });

    const sent = h.calls[0].body.messages as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    assert(sent.length === 4, `10a 上行 4 条消息（实际 ${sent.length}）`);
    assert(sent.every((m) => m.parts.every((p) => !String(p.type).startsWith('data-'))), '10b 不发任何 data part');
    assert(!JSON.stringify(sent).includes('"output"'), '10c 工具 output 不上行');
    const firstAssistant = sent[1];
    // 顺序沿用消息上的 parts（step-start 被丢弃）：工具在前、正文在后
    assert(
      JSON.stringify(firstAssistant.parts.map((p) => p.type)) === '["tool-site_search","text"]',
      `10d assistant 只留 tool + text（实际 ${JSON.stringify(firstAssistant.parts.map((p) => p.type))}）`,
    );
    assert(sent[2].parts.length === 0, '10e 降级轮的 assistant 消息上行时 parts 为空（服务端会跳过）');
    assert(JSON.stringify(sent[1].parts[0]).includes('"input":{"query":"融资 日报"}'), '10f 工具 input.query 保留（服务端压成历史摘要）');
  }

  // ══════════════════════════════════════════
  // 11 重试 = sendMessage({ text, messageId })：截断重发，不产生重复提问
  // ══════════════════════════════════════════
  console.log('\n── 11 重试 ──');
  {
    const h = makeChat((_r, i) => (i === 0 ? jsonResponse({ error: 'x', code: 'RATE_LIMITED' }, 429) : eventStreamResponse(sseBytes(answerChunks()))));
    await h.chat.sendMessage({ text: '请重试我' });
    const userId = h.chat.messages[0].id;
    assert(h.chat.status === 'error', '11a 先进入 error');

    await h.chat.sendMessage({ text: '请重试我', messageId: userId });
    assert(h.calls[1].body.trigger === 'submit-message' && h.calls[1].body.messageId === userId, '11b 重发带原 messageId');
    assert(
      h.chat.messages.length === 2 && h.chat.messages[0].id === userId && h.chat.messages[0].role === 'user',
      '11c 只有 1 条 user 消息、id 不变，其后是新回答',
    );
    assert(h.chat.status === 'ready' && h.chat.error === undefined, '11d error 态被清除');

    // 流级失败后的重试：半截的 assistant 消息同样被截掉
    h.chat.messages = [...h.chat.messages, { id: 'u2', role: 'user', parts: [{ type: 'text', text: '第二问' }] }, { id: 'a_partial', role: 'assistant', parts: [{ type: 'text', text: '半截' }] }];
    const h2 = makeChat(() => eventStreamResponse(sseBytes(answerChunks())));
    h2.chat.messages = h.chat.messages;
    await h2.chat.sendMessage({ text: '第二问', messageId: 'u2' });
    assert(!h2.chat.messages.some((m) => m.id === 'a_partial'), '11e 半截的 assistant 消息被截掉');
    assert(h2.chat.messages.filter((m) => m.role === 'user').length === 2, '11f user 消息不重复');
  }

  // ══════════════════════════════════════════
  // 12 stop 中止
  // ══════════════════════════════════════════
  console.log('\n── 12 stop 中止 ──');
  {
    let signal: AbortSignal | null | undefined;
    const h = makeChat(({ init }) => {
      signal = init.signal;
      return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const sending = h.chat.sendMessage({ text: '挂起的流' });
    await tick();
    assert(h.chat.status === 'submitted', '12a 挂起期间 status=submitted');
    await h.chat.stop();
    await sending;
    assert(signal?.aborted === true, '12b abortSignal 已触发（服务端据此停止生成）');
    assert(h.chat.status === 'ready' && h.chat.error === undefined, '12c 停止后 ready、无 error');
  }

  // ══════════════════════════════════════════
  // 13 解码健壮性：UTF-8 跨字节块 / CRLF / 逐字节 / 坏流 / 意外 JSON
  // ══════════════════════════════════════════
  console.log('\n── 13 解码健壮性 ──');
  {
    const chunks = [
      { type: 'start', messageId: 'a_5' },
      { type: 'text-start', id: 'txt-0' },
      { type: 'text-delta', id: 'txt-0', delta: '中文引号「融资」与 emoji-free 的多字节字符：𠮷' },
      { type: 'text-end', id: 'txt-0' },
      { type: 'finish', finishReason: 'stop' },
    ];
    // 逐字节投递：每个多字节字符都被切开
    const bytes = encoder.encode(sseText(chunks));
    const h = makeChat(() => eventStreamResponse(Array.from(bytes, (b) => Uint8Array.of(b))));
    await h.chat.sendMessage({ text: '逐字节' });
    assert(textOf(h.chat) === '中文引号「融资」与 emoji-free 的多字节字符：𠮷', '13a UTF-8 跨字节块不乱码');
    assert(h.chat.status === 'ready', '13b ready');

    // CRLF 行尾
    const crlf = encoder.encode(sseText(chunks, '\r\n'));
    const h2 = makeChat(() => eventStreamResponse([crlf.slice(0, 40), crlf.slice(40)]));
    await h2.chat.sendMessage({ text: 'crlf' });
    assert(textOf(h2.chat)?.startsWith('中文引号') === true, '13c CRLF 行尾可解');
    assert(h2.chat.status === 'ready', '13d ready');

    // 坏 chunk → error 态
    const bad = encoder.encode('data: {"type":"text-delta"}\n\ndata: [DONE]\n\n');
    const h3 = makeChat(() => eventStreamResponse([bad]));
    await h3.chat.sendMessage({ text: '坏流' });
    // 缺字段的 chunk 由 SDK 状态机拒绝（没有对应的 text part）
    assert(h3.chat.status === 'error', '13e 坏流进入 error 态而不是静默');

    const notJson = encoder.encode('data: {not json\n\ndata: [DONE]\n\n');
    const h4 = makeChat(() => eventStreamResponse([notJson]));
    await h4.chat.sendMessage({ text: '非 JSON' });
    assert(h4.chat.status === 'error', '13f 非 JSON 的 data 行进入 error 态');

    // 200 JSON 但不是降级体
    const h5 = makeChat(() => jsonResponse({ aiEnabled: true }));
    await h5.chat.sendMessage({ text: '意外 JSON' });
    assert(h5.chat.status === 'error' && h5.chat.error !== undefined, '13g 意外 JSON 进入 error 态');
  }

  // ══════════════════════════════════════════
  // 14 流截断守卫：结束却没见到 finish / error 收尾 chunk 的流 → 补 error chunk → error 态
  // ══════════════════════════════════════════
  console.log('\n── 14 流截断守卫 ──');
  {
    const CUT = 'wiki/ask: stream ended before finish';

    // 200 + text/event-stream，但一个 chunk 都没有
    const h = makeChat(() => eventStreamResponse([]));
    await h.chat.sendMessage({ text: '空流' });
    assert(h.chat.status === 'error' && h.chat.error?.message === CUT, '14a 零 chunk 的 200 流 → error 态（SDK 默认是静默回到 ready）');
    assert(!(h.chat.error instanceof WikiAskApiError), '14a2 不是端点错误（无 code，按回答中断给文案）');

    // 正文输出到一半连接断开：停在事件边界上，没有 finish、没有 [DONE]
    const cut = encoder.encode(
      [
        'data: {"type":"start","messageId":"a_6"}',
        '',
        'data: {"type":"text-start","id":"txt-0"}',
        '',
        'data: {"type":"text-delta","id":"txt-0","delta":"11 月的日报提到了"}',
        '',
        '',
      ].join('\n'),
    );
    const h2 = makeChat(() => eventStreamResponse([cut.slice(0, 30), cut.slice(30)]));
    await h2.chat.sendMessage({ text: '会断吗' });
    assert(h2.chat.status === 'error' && h2.chat.error?.message === CUT, '14b 中途断开 → error 态');
    assert(textOf(h2.chat) === '11 月的日报提到了', '14c 已到的半截正文保留（以 error chunk 收尾而不是抛错：抛错会让流丢掉未读的 chunk）');

    // 有 finish 但没有 [DONE]：finish 本身就说明正常收尾
    const noDone = encoder.encode(
      [
        'data: {"type":"start","messageId":"a_7"}',
        '',
        'data: {"type":"text-start","id":"txt-0"}',
        '',
        'data: {"type":"text-delta","id":"txt-0","delta":"答"}',
        '',
        'data: {"type":"text-end","id":"txt-0"}',
        '',
        'data: {"type":"finish","finishReason":"stop"}',
        '',
        '',
      ].join('\n'),
    );
    const h3 = makeChat(() => eventStreamResponse([noDone]));
    await h3.chat.sendMessage({ text: '没有 DONE' });
    assert(h3.chat.status === 'ready' && h3.chat.error === undefined, '14d 有 finish、没 [DONE] → ready');

    // 截断后重试：按 messageId 重发，拿到完整回答
    const h4 = makeChat((_recorded, index) => eventStreamResponse(index === 0 ? [cut] : sseBytes(answerChunks())));
    await h4.chat.sendMessage({ text: '会断吗' });
    assert(h4.chat.status === 'error', '14e 首次：截断 → error');
    const userId = h4.chat.messages.find((m) => m.role === 'user')?.id;
    await h4.chat.sendMessage({ text: '会断吗', messageId: userId });
    assert(h4.chat.status === 'ready' && h4.chat.error === undefined, '14f 重试后 ready');
    assert(h4.chat.messages.filter((m) => m.role === 'user').length === 1, '14g 重试不产生重复提问');
    // onFinish 在失败那次也会触发（没有 finishReason），所以只数带 finishReason 的
    assert(h4.finishReasons.filter((r) => r !== undefined).length === 1, '14h 只有重试那次拿到 finishReason');

    // 半截正文之后遇到坏 chunk：同样进 error 态，已到的正文保留
    const broken = encoder.encode(
      [
        'data: {"type":"start","messageId":"a_8"}',
        '',
        'data: {"type":"text-start","id":"txt-0"}',
        '',
        'data: {"type":"text-delta","id":"txt-0","delta":"半句"}',
        '',
        'data: {not json',
        '',
        'data: {"type":"text-delta","id":"txt-0","delta":"不该被读到"}',
        '',
        '',
      ].join('\n'),
    );
    const h5 = makeChat(() => eventStreamResponse([broken]));
    await h5.chat.sendMessage({ text: '坏流' });
    assert(h5.chat.status === 'error' && h5.chat.error?.message === 'wiki/ask: malformed stream chunk', '14i 坏 chunk → error 态');
    assert(textOf(h5.chat) === '半句', '14j 坏 chunk 之前的正文保留，之后的不再投递');
  }

  // ══════════════════════════════════════════
  // 15 回答正文里的链接：站内 / 外链判定（不可信文本，site-path.ts）
  // ══════════════════════════════════════════
  console.log('\n── 15 站内链接判定 ──');
  {
    // 判定必须与浏览器解析 URL 的结果一致（Node 的 URL 就是 WHATWG 算法）：
    // 判为站内的，解析后必须仍是本站
    const ORIGIN = 'https://lizizai.xyz';
    const resolveOrigin = (href: string) => new URL(href, ORIGIN).origin;
    const sitePaths = ['/zh/article/ai-fast-learning-2026-11-05', '/zh/wiki/doc-b#section', '/', '/search?q=[1]', '/zh/article/foo\\bar'];
    assert(
      sitePaths.every((href) => isSitePath(href) && resolveOrigin(href) === ORIGIN),
      `15a. 站内相对地址判为站内，实际 ${JSON.stringify(sitePaths.map((h) => [h, isSitePath(h)]))}`,
    );
    // 下面每一条看起来都像站内路径，浏览器却会解析成外站（\ 当作 /、tab / 换行直接忽略）：
    // 必须按外链处理（新标签 + noopener/noreferrer），不能走 router.push
    const offSite = ['//evil.com', '/\\evil.com', '/\\/evil.com', '/\t/evil.com', '/\n/evil.com', '/\r/evil.com'];
    assert(
      offSite.every((href) => !isSitePath(href) && resolveOrigin(href) !== ORIGIN),
      `15b. 会被解析成外站的写法必须判为外链，实际 ${JSON.stringify(offSite.map((h) => [h, isSitePath(h)]))}`,
    );
    // 其余一律外链：判错的代价只是多开一个带 noopener 的新标签
    assert(
      ['https://lizizai.xyz/zh', 'javascript:alert(1)', 'mailto:a@b.c', ' /evil.com', 'evil.com', ''].every((href) => !isSitePath(href)),
      '15c. 绝对地址 / 带前导空白 / 空串：一律外链',
    );
  }

  // ─── 结果汇总 ───
  console.log(`\n═══════════════════════════════`);
  console.log(`  通过: ${passed}  失败: ${failed}`);
  console.log(`═══════════════════════════════\n`);

  if (failed > 0) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
