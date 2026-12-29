/**
 * WikiAskTransport — `/wiki/ask` 的自定义 ChatTransport（配合 @ai-sdk/react 的 useChat）。
 *
 * 为什么不用 SDK 自带的 `DefaultChatTransport({ api, fetch })`：
 * - v4 的 useChat 不直接收 `api` / `fetch`，它们挂在 transport 上；而 `ai` / `@ai-sdk/provider` 只是
 *   @ai-sdk/react 的依赖，装在 pnpm 虚拟 store 里，根目录解析不到，`import ... from 'ai'` 走不通
 *   （也不该为一个类改依赖或加别名）。
 * - 端点在 AI 不可用时返回 **200 + application/json** 的降级体，默认 transport 不看 Content-Type，
 *   会把它当 SSE 解析 → 零 chunk 静默结束，用户只看到自己的提问（design §4.1.6）。
 *
 * 所以这里只重做 transport 该做的事：发请求 → 按 Content-Type 分流 → 把 SSE 字节流解成 UIMessageChunk。
 * 消息状态的折叠（start / text-delta / tool-* / data-* → message.parts）仍由 SDK 的 AbstractChat 完成，
 * 这里不碰。本模块不依赖 React / DOM，可在 Node 里直接驱动 `Chat` 做回放测试。
 *
 * 与线上契约（design §4.1）的对应：
 * - 请求：`POST {api}`，请求头只带 `Content-Type: application/json`（CORS 预检只放行它），
 *   请求体沿用 AI SDK UI chat request 形态 `{ id, messages, trigger, messageId }`，messages 做了瘦身
 *   （见 toWireMessage）。
 * - 响应三态：
 *   1. `text/event-stream` → UI message stream（每行 `data: {chunk}`，`data: [DONE]` 收尾）；
 *   2. `application/json` 且 `aiEnabled: false` → 降级纯检索：包成 data part，用一条合成流干净结束本轮；
 *   3. 非 2xx `{ error, code }` → 抛 WikiAskApiError，useChat 进入 error 态（`error` 上带 code）。
 * - 流完整性：服务端的每条流都以 `finish`（成功）或 `error`（失败）收尾；流结束了两者都没见到
 *   （连接中途断开 / 200 却零 chunk）就补一个 error chunk 收尾、进 error 态——SDK 对这种流不报错、
 *   直接回到 ready，不拦的话半截回答会被当成完整回答。
 */

import type { Chat, UIMessage } from '@ai-sdk/react';
import type { WikiSearchResultItem } from '@/components/search/WikiSearchResults';

// ─── 数据形状 ───

/** 来源 data part `data-wiki-sources` 的一条（design §4.1.4 SourceEntry） */
export interface WikiSourceEntry {
  /** 引用编号，对应回答正文里的 [n] */
  n: number;
  type: 'article' | 'wiki';
  title: string;
  /** wiki 的面包屑（" › " 连接）；article 为空串 */
  path: string;
  /** 命中分块的标题链，可能为空串 */
  chunkHeading: string;
  /** 站内相对地址，已含 /{lang}/ 段 */
  url: string;
  /** 仅 article 有：分类 slug */
  category?: string;
}

/** /wiki/ask 的降级 JSON（design §4.1.5） */
export interface WikiAskDegraded {
  aiEnabled: false;
  results: WikiSearchResultItem[];
  total: number;
  code: 'LLM_UNAVAILABLE';
}

/** /wiki/ask 的稳定错误码（design §4.1.5） */
export type WikiAskErrorCode =
  | 'INVALID_REQUEST'
  | 'QUESTION_INVALID'
  | 'PAYLOAD_TOO_LARGE'
  | 'METHOD_NOT_ALLOWED'
  | 'RATE_LIMITED'
  | 'DAILY_CAP'
  | 'LLM_UNAVAILABLE'
  | 'UNAVAILABLE';

/**
 * 会话里的 data part 类型：
 * - `wiki-sources`：服务端下发的引用来源快照（固定 id，客户端按 (type, id) 原地覆盖）；
 * - `wiki-degraded`：**前端合成**的降级 part（服务端不发这个类型），让「AI 不可用 → 直接检索」
 *   的那一轮也落在 useChat 的消息列表里，随消息一起清空 / 重发，不需要另存一份组件状态。
 *
 * 这里必须是对象字面量类型而不是 interface：UIMessage 的两个泛型约束是 Record<string, …>，
 * 只有字面量类型带隐式索引签名。
 */
export type WikiAskDataParts = {
  'wiki-sources': WikiSourceEntry[];
  'wiki-degraded': WikiSearchResultItem[];
};

/** 服务端唯一工具 `site_search`：入参与浏览器可见的 output 摘要（不含块正文） */
export type WikiAskTools = {
  site_search: {
    input: { query: string };
    output: { query: string; hitCount: number };
  };
};

/** 问答会话的消息类型：parts 由此成为可判别的联合类型（tool-site_search / data-wiki-sources …） */
export type WikiAskMessage = UIMessage<unknown, WikiAskDataParts, WikiAskTools>;

type WikiAskPart = WikiAskMessage['parts'][number];

/** 检索过程行：agent 的 site_search 工具调用（state 为 input-streaming → input-available → output-available / output-error） */
export type WikiSiteSearchPart = Extract<WikiAskPart, { type: 'tool-site_search' }>;
/** 引用来源快照 */
export type WikiSourcesPart = Extract<WikiAskPart, { type: 'data-wiki-sources' }>;
/** 降级轮的纯检索结果（前端合成） */
export type WikiDegradedPart = Extract<WikiAskPart, { type: 'data-wiki-degraded' }>;
/** 回答正文（一条消息里可能有多个，按顺序渲染） */
export type WikiTextPart = Extract<WikiAskPart, { type: 'text' }>;

// transport / chunk 类型不凭记忆手写：从已安装包的 d.ts 推导（Chat 构造参数 = ChatInit）。
type WikiAskChatInit = ConstructorParameters<typeof Chat<WikiAskMessage>>[0];
export type WikiAskTransport = NonNullable<WikiAskChatInit['transport']>;
/** transport 吐给 SDK 的 chunk（UI message stream 的一行 `data:`） */
export type WikiAskChunk = WikiAskTransport['sendMessages'] extends (
  ...args: never[]
) => Promise<ReadableStream<infer C>>
  ? C
  : never;

// ─── 错误 ───

/**
 * /wiki/ask 非 2xx 响应。SDK 默认 transport 在这里抛 APICallError（同样不可从根目录导入），
 * 本类保留它的 `statusCode` / `responseBody`，并额外解析出 `code` 供视图层映射文案。
 */
export class WikiAskApiError extends Error {
  readonly statusCode: number;
  readonly responseBody: string;
  readonly code: WikiAskErrorCode | undefined;

  constructor({ statusCode, responseBody }: { statusCode: number; responseBody: string }) {
    super(responseBody || `wiki/ask ${statusCode}`);
    this.name = 'WikiAskApiError';
    this.statusCode = statusCode;
    this.responseBody = responseBody;

    // body 约定恒为 { error, code }；网关/边缘直接返回的 HTML 错误页解析不出 code，留空
    let code: WikiAskErrorCode | undefined;
    try {
      const parsed: unknown = JSON.parse(responseBody);
      if (parsed && typeof parsed === 'object' && typeof (parsed as { code?: unknown }).code === 'string') {
        code = (parsed as { code: WikiAskErrorCode }).code;
      }
    } catch {
      // 非 JSON body
    }
    this.code = code;
  }
}

/** 从 useChat 的 `error` 里取端点错误码；网络错误、流级 error chunk 等非端点错误返回 undefined */
export function getWikiAskErrorCode(error: unknown): WikiAskErrorCode | undefined {
  return error instanceof WikiAskApiError ? error.code : undefined;
}

// ─── transport ───

export interface WikiAskTransportOptions {
  /** 完整端点（含 ?lang=），如 `${SYNC_BASE}/wiki/ask?lang=zh` */
  api: string;
  /** 测试注入用；缺省用全局 fetch */
  fetch?: typeof globalThis.fetch;
}

export function createWikiAskTransport({
  api,
  fetch = globalThis.fetch,
}: WikiAskTransportOptions): WikiAskTransport {
  return {
    async sendMessages({ chatId, messages, trigger, messageId, abortSignal, body }) {
      const response = await fetch(api, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...body,
          id: chatId,
          messages: messages.map(toWireMessage),
          trigger,
          messageId,
        }),
        credentials: 'omit',
        signal: abortSignal,
      });

      if (!response.ok) {
        const responseBody = await response.text();
        throw new WikiAskApiError({ statusCode: response.status, responseBody });
      }
      if (!response.body) throw new Error('wiki/ask: empty response body');

      // 降级：AI 不可用时端点直接返回纯检索结果，不进 SSE 解析器
      if (isJsonContentType(response.headers.get('content-type'))) {
        const payload = (await response.json()) as Partial<WikiAskDegraded>;
        if (payload?.aiEnabled !== false || !Array.isArray(payload.results)) {
          throw new Error('wiki/ask: unexpected JSON response');
        }
        return degradedStream(payload.results);
      }

      return decodeUiMessageStream(response.body);
    },

    // 端点无状态（不存会话、不支持续流）：没有可恢复的流，返回 null 让 SDK 直接回到 ready
    reconnectToStream: async () => null,
  };
}

/**
 * 发给服务端的消息瘦身。
 *
 * useChat 的消息列表为了渲染，带着来源 data part（最多 10 条）与降级结果（整份检索列表）；
 * 服务端的历史归一化只读 role、text part、以及 tool part 的 input.query（design §4.1.1）。
 * 请求体上限 32768 字符，长会话里这些 part 白占体积，所以只发服务端会读的字段。
 */
function toWireMessage(message: WikiAskMessage) {
  const parts: Array<Record<string, unknown>> = [];
  for (const part of message.parts) {
    if (part.type === 'text') {
      parts.push({ type: 'text', text: part.text });
    } else if (part.type === 'tool-site_search') {
      parts.push({
        type: part.type,
        toolCallId: part.toolCallId,
        state: part.state,
        input: part.input,
      });
    }
  }
  return { id: message.id, role: message.role, parts };
}

function isJsonContentType(contentType: string | null): boolean {
  return contentType != null && /^application\/json\b/i.test(contentType.trim());
}

/**
 * 降级轮的合成流：`start` → 降级 data part → `finish`，与真实流同一套外壳。
 *
 * 最小形态其实只需要中间那个 data chunk：AbstractChat 收到第一个 chunk 就会把 assistant 消息推入
 * 列表并把状态置为 streaming，流结束回到 ready；`start` / `finish` 不影响最终状态，只是让这一轮
 * 和正常回答一样带 `finishReason: 'stop'` 收尾（见 __tests__/transport.test.ts）。
 */
function degradedStream(results: WikiSearchResultItem[]): ReadableStream<WikiAskChunk> {
  const chunks: WikiAskChunk[] = [
    { type: 'start' },
    { type: 'data-wiki-degraded', id: 'degraded', data: results },
    { type: 'finish', finishReason: 'stop' },
  ];
  return new ReadableStream<WikiAskChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

/**
 * UI message stream 的 SSE 解码：字节流 → UIMessageChunk。
 *
 * 服务端每个事件只有一行 `data: {json}`、以空行分隔、`data: [DONE]` 收尾。这里按 SSE 语义实现
 * 用得到的子集（同事件的多个 data 行以 \n 拼接、容忍 CRLF），不引入 eventsource-parser（非根依赖）。
 * `[DONE]` 之后的内容丢弃。解不出带 `type` 的对象、或流结束却没见到 `finish` / `error` 收尾 chunk，
 * 都视为流坏了：补一个 error chunk 收尾（见 fail）。
 */
function decodeUiMessageStream(body: ReadableStream<Uint8Array>): ReadableStream<WikiAskChunk> {
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] | null = null;
  let done = false;
  // 是否见到收尾 chunk：finish（成功）或 error（失败）。正常结束的流必有其一
  let sawTerminal = false;

  return body.pipeThrough(
    new TransformStream<Uint8Array, WikiAskChunk>({
      transform(bytes, controller) {
        buffer += decoder.decode(bytes, { stream: true });
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, '');
          buffer = buffer.slice(newline + 1);
          handleLine(line, controller);
          newline = buffer.indexOf('\n');
        }
      },
      flush(controller) {
        // 结尾没有换行的残留行（不该出现，兜底处理）
        buffer += decoder.decode();
        if (buffer) handleLine(buffer.replace(/\r$/, ''), controller);
        if (dataLines) emit(dataLines.join('\n'), controller);
        // 用户主动停止时上游以 AbortError 结束，走不到这里；能走到这里却没有收尾 chunk = 连接被中途截断
        if (!sawTerminal) fail('wiki/ask: stream ended before finish', controller);
      },
    }),
  );

  function handleLine(line: string, controller: TransformStreamDefaultController<WikiAskChunk>) {
    if (line === '') {
      // 空行 = 事件边界
      if (dataLines) {
        emit(dataLines.join('\n'), controller);
        dataLines = null;
      }
      return;
    }
    if (line.startsWith('data:')) {
      (dataLines ??= []).push(line.slice(5).replace(/^ /, ''));
    }
  }

  /**
   * 流坏了：补一个 error chunk 收尾，与服务端的流级错误走同一条路径（SDK 保留已到的内容、只把状态置为 error）。
   * 不用抛错：抛错会让 ReadableStream 丢掉队列里还没被读走的 chunk，已到达的半截回答会跟着消失。
   */
  function fail(errorText: string, controller: TransformStreamDefaultController<WikiAskChunk>) {
    done = true;
    sawTerminal = true;
    controller.enqueue({ type: 'error', errorText });
  }

  function emit(data: string, controller: TransformStreamDefaultController<WikiAskChunk>) {
    if (done) return;
    if (data === '[DONE]') {
      done = true;
      return;
    }
    let chunk: unknown;
    try {
      chunk = JSON.parse(data);
    } catch {
      chunk = null;
    }
    if (!chunk || typeof chunk !== 'object' || typeof (chunk as { type?: unknown }).type !== 'string') {
      fail('wiki/ask: malformed stream chunk', controller);
      return;
    }
    const type = (chunk as { type: string }).type;
    if (type === 'finish' || type === 'error') sawTerminal = true;
    controller.enqueue(chunk as WikiAskChunk);
  }
}
