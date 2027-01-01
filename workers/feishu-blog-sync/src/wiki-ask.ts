/**
 * 知识检索页 AI 问答端点（worker 侧；R1/R2/R3/R4/R6；design §1–§6）
 *
 * POST /wiki/ask?lang=zh|en（公开，无需 SYNC_TOKEN；lang 缺省 zh、白名单外回落 zh）
 *   请求体 = AI SDK UI chat request（useChat 原生发出的 { messages: UIMessage[] ... }），
 *   同时兼容简单形态 { "messages": [{ "role", "content" }] }。
 *   问题 = 最后一条 user 消息的文本（trim 后 2–200 字符）；history = 其前各条消息。
 *
 * 流程：
 *   CORS/方法 → 解析请求体 → 问题校验 → 限流（5 次/分钟/IP，独立桶）→ 每日软上限（300/isolate）
 *   → 历史裁剪（最近 ≤6 条且 ≤3000 字）→ 模型消息
 *   → 阶段①②：有 Key 的 provider 按 last-known-good 起逐个尝试（agent：streamText + site_search 工具，≤3 步；
 *      第一步强制调工具，最后一步禁用工具）。规范顺序 DeepSeek 官方 deepseek-flash → 智谱 glm-4.7-flash → 智谱 glm-4.5-flash
 *      （两个智谱条目共用一把 Key；配置见 llm-providers.ts 的 KEYED_PROVIDERS）
 *   → 阶段③：Workers AI 兜底（无工具：用原始问题预检索 → 上下文进提示词 → streamText；预检索失败则不做兜底作答 → 503）
 *   → 全部失败：200 JSON { aiEnabled:false, results, total }（与 /wiki/search 同形的纯检索降级）
 *
 * 两种响应模式，前端看 Content-Type 判别：
 *   - text/event-stream：AI SDK UI message stream（useChat 原生消费），响应头带 x-vercel-ai-ui-message-stream
 *   - application/json：降级 JSON 或错误 JSON（{ error, code }）
 *
 * 流式响应在「首个内容事件」确认之后才创建（HTTP 头未发时完成 provider 判定，见 llm-providers.ts）——
 * 所以 failover 对客户端不可见：客户端要么收到一气呵成的流，要么收到降级 JSON。
 *
 * 提交之后的失败（HTTP 头已发、流已建立）不能换 provider 重跑 agent，改走「作答步恢复」（见 runRecovery）：
 * 已流出的内容保留，随后用**已检索到的上下文**另起一条无工具的流，答案作为新的 text part 接在同一条
 * UI message stream 里；恢复链全部失败才下发固定错误文案。
 *
 * 来源（引用卡片）经 data part 下发：工具每次执行后写入当前完整来源表快照（type=data-wiki-sources，
 * 固定 id=sources，客户端同 id 原地覆盖 → 消息上恒为最新快照）。来源先于正文到达。
 * 模型看到的引用编号与前端渲染的编号取自同一张来源表（SourceTable），一致性由构造保证。
 *
 * 隐私/成本：服务端零会话状态——历史全靠客户端回传，当轮用完即弃；检索到的块正文只给模型
 * （经工具的 toModelOutput），不进发给浏览器的 tool part 输出，因此不会随历史回传。
 *
 * 限流/日计数为 isolate 级软限制（多 isolate 各自计数；精确配额需 Durable Object）。
 */

import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  stepCountIs,
  tool,
  type LanguageModel,
  type ModelMessage,
  type UIMessageChunk,
} from 'ai';
import { z } from 'zod';
import { corsHeadersFor } from './lib/cors';
import { createTokenBucket } from './lib/token-bucket';
import {
  SearchStageError,
  hitDedupeKey,
  resolveLang,
  searchSite,
  toWikiSearchResults,
  type SearchHitType,
  type SiteHit,
  type WikiSearchEnv,
  type WikiSearchResult,
} from './wiki-search';
import {
  FIRST_EVENT_TIMEOUT_MS,
  KEYED_PROVIDERS,
  classifyStreamError,
  createKeyedModel,
  createWorkersAiModel,
  markProviderGood,
  openStreamAttempt,
  orderFromLastKnownGood,
  resetLlmStateForTests,
  type StreamAttempt,
  type StreamAttemptInput,
} from './llm-providers';

export interface WikiAskEnv extends WikiSearchEnv {
  /** 两把 Key 都是可选的：任何一把到位即可用；全缺 = 只走 Workers AI / 纯检索降级（部署不阻塞） */
  DEEPSEEK_API_KEY?: string;
  ZHIPU_API_KEY?: string;
}

// ─── 常量 ───

/** 限流：5 次/分钟/IP（design §6）。本端点独占的桶——与 /wiki/search（10 次/分钟）互不挤占 */
const ASK_RATE_LIMIT = 5;
const RATE_WINDOW_MS = 60_000;

/**
 * 每日软上限（次/天/isolate）。isolate 内存计数，多 isolate 下各算各的、按 IP 限流同理——挡不住真实流量的用量，
 * 只是费用护栏之一（design §4.1.5）。链首 DeepSeek 官方是**付费**的：真正的硬上限是账户余额（不足 → 402 →
 * 在首内容之前切到免费的智谱 / Workers AI，见 llm-providers.ts）；智谱与 Workers AI 走各自的免费额度。
 */
const DAILY_CAP = 300;

const MIN_QUESTION_LEN = 2;
const MAX_QUESTION_LEN = 200;

/** 历史裁剪（design §5）：最近 ≤6 条消息且总字数 ≤3000，超限丢最旧 */
const HISTORY_MAX_MESSAGES = 6;
const HISTORY_MAX_CHARS = 3000;

/**
 * 请求体上限（字符）：历史预算只有 3000 字，超出的只可能是滥用或客户端 bug。
 * 读入之后按字符数精确判；读入之前先看 Content-Length（MAX_BODY_BYTES）把明显超限的挡在内存之外。
 */
const MAX_BODY_CHARS = 32 * 1024;
/**
 * Content-Length 预检阈值（字节）：一个能通过字符数检查的请求体，UTF-8 之后最多 3× 字符数
 * （含转义序列也不超过这个数）——所以超过 4× 的一定超限，直接 413、不读 body。
 * 不能直接拿 32 KiB 当字节阈值：中文为主的长会话 3 万字符 ≈ 90 KB，按字符算是合法的。
 */
const MAX_BODY_BYTES = MAX_BODY_CHARS * 4;

/** agent 步数上限（= LLM 调用次数上限）：1 次检索 + 1 次回答足够，留 1 步余量 */
const AGENT_MAX_STEPS = 3;
/** 检索次数上限 = 最后一步（禁用工具）之前的步数。提示词里把预算告诉模型，免得它一直想再查一次 */
const MAX_SEARCHES = AGENT_MAX_STEPS - 1;

/**
 * 提交后（Response 已建立）两个 chunk 之间的最长等待。agent 的每一步都是一次新的上游请求：
 * 第二步迟迟不出字（上游 200 后挂住）不能让用户干等——超时即取消上游并转入作答步恢复。
 * 检索（embed + 向量 + 读块）通常 1–3 秒，45 秒足够宽裕。可经 options 注入以便单测。
 */
export const IDLE_TIMEOUT_MS = 45_000;

/**
 * 作答步恢复的最大尝试次数（总数上限）：有 Key 的候选（其它家按规范顺序 → 刚失败的那家）
 * 最多占 RECOVERY_MAX_ATTEMPTS - 1 个，最后一个名额恒留给 Workers AI（必选、排在最后——
 * 2026-12-25 线上实测它是兜底成功率最高的一家）。
 * 上限的意义是止损：上游集体限流时，最坏情况用户等 3 次首内容超时后看到固定的失败文案。
 */
export const RECOVERY_MAX_ATTEMPTS = 3;

/** RAG 上下文：top 6 块 × 每块 ≤500 字（design §5）。也是每次检索的块读取次数上限（子请求预算） */
const TOOL_TOP_K = 6;
const TOOL_CONTEXT_CHARS = 500;

/** 来源表唯一来源上限（编号 [1..n] 的 n 上限；超出部分不给模型，避免出现前端解析不了的编号） */
const MAX_SOURCES = 10;

/** 来源 data part 的类型名与固定 id（Phase 2 前端按这两个值取数） */
export const SOURCES_DATA_TYPE = 'data-wiki-sources';
export const SOURCES_DATA_ID = 'sources';

/** 机器可读错误码（稳定契约；前端据此出友好提示） */
export type WikiAskErrorCode =
  | 'INVALID_REQUEST'      // 400：请求体不是合法 JSON / 不是对象 / messages 不是非空数组
  | 'QUESTION_INVALID'     // 400：问题缺失 / 过短（<2）/ 过长（>200）
  | 'PAYLOAD_TOO_LARGE'    // 413：请求体超过上限
  | 'METHOD_NOT_ALLOWED'   // 405
  | 'RATE_LIMITED'         // 429：per-IP 5 次/分钟
  | 'DAILY_CAP'            // 429：每日软上限
  | 'LLM_UNAVAILABLE'      // 200 降级 JSON：全部 LLM 阶段失败，已回退纯检索
  | 'UNAVAILABLE';         // 503：LLM 与检索同时失败

/** 出站文案（错误/兜底）——上游错误原文一律不出站，客户端只会看到这些固定文案 */
const STREAM_ERROR_TEXT = { zh: '回答生成中断，请稍后重试。', en: 'The answer was interrupted. Please try again.' };
const NO_ANSWER_TEXT = {
  zh: '已完成检索，但模型这次没有生成回答。请重试或换个问法。',
  en: 'Search finished, but the model did not produce an answer this time. Please try again or rephrase.',
};

// ─── 限流 / 日上限（isolate 内存） ───

const askRateBucket = createTokenBucket(ASK_RATE_LIMIT, RATE_WINDOW_MS);

const daily = { day: '', count: 0 };

/** 取一个当日名额；超过 limit 返回 false。日界按 UTC（Worker 跑在边缘节点，UTC 最自然） */
export function takeDailySlot(limit: number, now: number = Date.now()): boolean {
  const day = new Date(now).toISOString().slice(0, 10);
  if (day !== daily.day) {
    daily.day = day;
    daily.count = 0;
  }
  daily.count++;
  return daily.count <= limit;
}

/** 距下一个 UTC 零点的秒数（Retry-After 用；至少 1） */
export function secondsToNextUtcDay(now: number = Date.now()): number {
  const d = new Date(now);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now) / 1000));
}

// ─── 请求解析（纯函数，导出供单测） ───

export interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
}

/** 从一条消息里取纯文本：兼容 UI 消息（parts 里 type=text 的 text）与简单形态（content 为字符串或 text 片段数组） */
function messageText(message: unknown): string {
  if (message == null || typeof message !== 'object') return '';
  const m = message as { content?: unknown; parts?: unknown };
  const fromContent: string[] = [];
  if (typeof m.content === 'string') fromContent.push(m.content);
  else if (Array.isArray(m.content)) {
    for (const part of m.content) {
      if (part != null && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
        && typeof (part as { text?: unknown }).text === 'string') {
        fromContent.push((part as { text: string }).text);
      }
    }
  }
  const fromParts: string[] = [];
  if (Array.isArray(m.parts)) {
    for (const part of m.parts) {
      if (part != null && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
        && typeof (part as { text?: unknown }).text === 'string') {
        fromParts.push((part as { text: string }).text);
      }
    }
  }
  // parts 与 content 同时存在时（旧客户端）取先出现的非空一方
  const viaParts = fromParts.join('\n');
  const viaContent = fromContent.join('\n');
  return viaParts || viaContent;
}

function messageRole(message: unknown): string {
  const role = (message as { role?: unknown } | null)?.role;
  return typeof role === 'string' ? role : '';
}

/**
 * 抽取问题与历史：问题 = 最后一条 user 消息的文本；history = 其之前的全部消息（原样返回，稍后归一化）。
 * 问题 trim 后须 2–200 字符。
 */
export function extractQuestion(
  messages: readonly unknown[]
): { ok: true; question: string; history: unknown[] } | { ok: false; error: string; code: WikiAskErrorCode } {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messageRole(messages[i]) === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx < 0) {
    return { ok: false, error: 'question missing (no user message)', code: 'QUESTION_INVALID' };
  }
  const question = messageText(messages[lastUserIdx]).trim();
  if (question.length < MIN_QUESTION_LEN) {
    return { ok: false, error: 'question too short (min 2 chars)', code: 'QUESTION_INVALID' };
  }
  if (question.length > MAX_QUESTION_LEN) {
    return { ok: false, error: 'question too long (max 200 chars)', code: 'QUESTION_INVALID' };
  }
  return { ok: true, question, history: messages.slice(0, lastUserIdx) };
}

/**
 * 历史归一化：只留 user / assistant 的文本；assistant 消息里的工具调用压成一句话摘要
 * （design §1：检索结果不进历史——tool part 的 output 即使被客户端带回也一律忽略）。
 * system 角色丢弃（系统提示由服务端独占）；无文本的消息跳过。
 */
export function normalizeHistory(messages: readonly unknown[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  for (const message of messages) {
    const role = messageRole(message);
    if (role !== 'user' && role !== 'assistant') continue;
    let text = messageText(message).trim();
    if (role === 'assistant') {
      const parts = Array.isArray((message as { parts?: unknown }).parts) ? (message as { parts: unknown[] }).parts : [];
      const queries: string[] = [];
      for (const part of parts) {
        if (part == null || typeof part !== 'object') continue;
        const p = part as { type?: unknown; input?: { query?: unknown } };
        if (typeof p.type === 'string' && p.type.startsWith('tool-')) {
          const q = typeof p.input?.query === 'string' ? p.input.query.trim() : '';
          if (q) queries.push(q);
        }
      }
      if (queries.length > 0) text += `${text ? '\n' : ''}（已用站内检索查询：${queries.join('；')}）`;
    }
    if (text) turns.push({ role, text });
  }
  return turns;
}

/** 历史裁剪（纯函数）：从最新往回取，满 N 条或再放一条就超预算时停止——更旧的全丢 */
export function trimHistory(
  turns: readonly ChatTurn[],
  maxMessages: number = HISTORY_MAX_MESSAGES,
  maxChars: number = HISTORY_MAX_CHARS
): ChatTurn[] {
  const kept: ChatTurn[] = [];
  let chars = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (kept.length >= maxMessages || chars + turn.text.length > maxChars) break;
    kept.push(turn);
    chars += turn.text.length;
  }
  return kept.reverse();
}

/** 模型消息：裁剪后的历史 + 当前问题（文本安全的 ModelMessage[]，不含任何工具结果） */
export function toModelMessages(turns: readonly ChatTurn[], question: string): ModelMessage[] {
  const messages: ModelMessage[] = turns.map(turn => ({
    role: turn.role,
    content: [{ type: 'text', text: turn.text }],
  }));
  messages.push({ role: 'user', content: [{ type: 'text', text: question }] });
  return messages;
}

type ParsedRequest =
  | { ok: true; question: string; history: ChatTurn[] }
  | { ok: false; status: number; error: string; code: WikiAskErrorCode };

/** 读请求体并解析出问题与裁剪后的历史；任何坏输入都归到 400/413，不抛异常 */
async function parseAskRequest(request: Request): Promise<ParsedRequest> {
  const fail = (status: number, error: string, code: WikiAskErrorCode): ParsedRequest => ({ ok: false, status, error, code });

  // 声明的体积就已超限：不读 body（不把超大请求体读进内存）。
  // 无 Content-Length（chunked）或值不可解析时跳过，交给读入后的字符数检查
  const declaredBytes = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredBytes) && declaredBytes > MAX_BODY_BYTES) {
    return fail(413, 'request body too large', 'PAYLOAD_TOO_LARGE');
  }

  let body: string;
  try {
    body = await request.text();
  } catch {
    return fail(400, 'request body could not be read', 'INVALID_REQUEST');
  }
  if (body.length > MAX_BODY_CHARS) return fail(413, 'request body too large', 'PAYLOAD_TOO_LARGE');

  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return fail(400, 'request body is not valid JSON', 'INVALID_REQUEST');
  }
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) {
    return fail(400, 'request body must be a JSON object', 'INVALID_REQUEST');
  }
  const messages: unknown = (payload as { messages?: unknown }).messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return fail(400, 'messages must be a non-empty array', 'INVALID_REQUEST');
  }

  const extracted = extractQuestion(messages);
  if (!extracted.ok) return { ok: false, status: 400, error: extracted.error, code: extracted.code };
  return { ok: true, question: extracted.question, history: trimHistory(normalizeHistory(extracted.history)) };
}

// ─── 来源表 / RAG 上下文 ───

/** 来源表条目：前端引用卡片所需字段（[n] 编号、type 徽标、title、◎ chunkHeading、跳转 url） */
export interface SourceEntry {
  n: number;
  type: SearchHitType;
  title: string;
  path: string;
  chunkHeading: string;
  url: string;
  category?: string;
}

/**
 * 本请求的来源表：按文档（type:slug）去重，编号按首次出现顺序稳定递增 [1..n]。
 * 模型引用的编号与前端渲染的编号都取自这里。
 */
export class SourceTable {
  private readonly byDoc = new Map<string, SourceEntry>();

  /** 登记一条命中；返回条目（已登记则返回原条目、编号不变）。来源表满（> MAX_SOURCES）返回 null */
  register(hit: SiteHit): SourceEntry | null {
    const key = hitDedupeKey(hit.type, hit.slug);
    const existing = this.byDoc.get(key);
    if (existing) return existing;
    if (this.byDoc.size >= MAX_SOURCES) return null;
    const entry: SourceEntry = {
      n: this.byDoc.size + 1,
      type: hit.type,
      title: hit.title,
      path: hit.path,
      chunkHeading: hit.chunkHeading,
      url: hit.url,
    };
    // category 仅 article 来源携带（wiki 来源不出现该字段）
    if (hit.type === 'article' && hit.category) entry.category = hit.category;
    this.byDoc.set(key, entry);
    return entry;
  }

  list(): SourceEntry[] {
    return [...this.byDoc.values()];
  }

  get size(): number {
    return this.byDoc.size;
  }
}

/** 给模型的一条上下文（= 来源条目 + 块正文）；只经 toModelOutput 进模型，不进浏览器 */
export interface ContextEntry {
  n: number;
  title: string;
  type: SearchHitType;
  category?: string;
  chunkHeading: string;
  url: string;
  text: string;
}

/**
 * 命中 → 模型上下文：取前 TOOL_TOP_K 条、每条截到 TOOL_CONTEXT_CHARS 字，并登记进来源表。
 * 没有块正文（读取失败）或来源表已满的条目跳过——给模型的每条都必须带可解析的编号。
 */
export function buildContextEntries(hits: readonly SiteHit[], sources: SourceTable): ContextEntry[] {
  const entries: ContextEntry[] = [];
  for (const hit of hits.slice(0, TOOL_TOP_K)) {
    const text = hit.chunkText.slice(0, TOOL_CONTEXT_CHARS);
    if (!text.trim()) continue;
    const source = sources.register(hit);
    if (!source) continue;
    entries.push({
      n: source.n,
      title: source.title,
      type: source.type,
      ...(source.category ? { category: source.category } : {}),
      chunkHeading: source.chunkHeading,
      url: source.url,
      text,
    });
  }
  return entries;
}

/** 上下文序列化给模型：每条以 [编号] 开头的纯文本块（真实换行；比 JSON 省 token，小模型更易对照编号） */
export function formatContextForModel(entries: readonly ContextEntry[]): string {
  if (entries.length === 0) return '（未检索到任何站内内容）';
  return entries.map(entry => {
    const kind = entry.type === 'article' ? `文章${entry.category ? `（分类：${entry.category}）` : ''}` : '知识库文档';
    const where = entry.chunkHeading || entry.title;
    return `[${entry.n}] ${entry.title}｜${kind}｜位置：${where}｜链接：${entry.url}\n${entry.text}`;
  }).join('\n\n');
}

function sourcesChunk(sources: SourceTable): UIMessageChunk {
  return { type: SOURCES_DATA_TYPE, id: SOURCES_DATA_ID, data: sources.list() };
}

// ─── 提示词（R3：只依据检索内容作答、方括号编号引用、检索不到明确说明；R6：语言跟随 lang） ───

function agentSystemPrompt(lang: string): string {
  if (lang === 'en') {
    return [
      'You are the on-site knowledge assistant of "Li Zizai Blog". The site contains articles and AI daily briefs, plus a wiki knowledge base.',
      '',
      'Rules:',
      `1. Answer only from on-site content returned by the site_search tool. Always call site_search first (rewrite the question into a short search query; content is mostly in Chinese). Search at most ${MAX_SEARCHES} times, then answer directly. Call the tool directly, without any introductory text.`,
      '2. Cite with square-bracket numbers such as [1] or [2]. Use exactly the number shown at the start of each retrieved entry; never invent numbers or cite numbers that do not exist.',
      '3. Before answering, check line by line whether the retrieved entries really contain what the question asks for. If they do not, reply with only: "未在站内内容中找到相关内容". This includes general coding questions, common knowledge, weather, recipes and anything else the site does not cover. Never answer from your own knowledge, even when you know the answer; do not make things up and do not add outside knowledge or your own memory.',
      '4. Exception: when the user is only greeting you, or asking who you are, what you can do or how to use this (nothing about specific site content), answer in one or two sentences: you are the on-site knowledge assistant that answers from the site\'s articles and wiki, and invite them to ask. In that case do not say that nothing was found.',
      '5. Be concise and direct; Markdown lists are fine. Answer in English.',
    ].join('\n');
  }
  return [
    '你是「李自在 Blog」的站内知识助手。站点内容：AI 领域的文章与日报，以及知识库（wiki）文档。',
    '',
    '回答规则：',
    `1. 只依据 site_search 工具检索到的站内内容回答；回答前必须先调用 site_search 检索（把问题改写成适合检索的简短查询）。最多检索 ${MAX_SEARCHES} 次，之后必须直接作答。直接调用工具，不要先输出「我来帮您检索」之类的过渡语。`,
    '2. 引用使用方括号编号，如 [1]、[2]。编号必须取自检索结果每条开头的编号，不得自造编号或引用不存在的编号。',
    `3. 回答前先逐条核对：检索结果里是否真的有直接回答问题的内容。只要没有，就只回答一句「未在站内内容中找到相关内容」。这包括通用编程题、常识、天气、菜谱等站内没有讲到的问题——即使你知道答案也绝不能作答，不要编造，不要用站外知识或自己的记忆补充。`,
    '4. 例外：用户只是打招呼，或问你是谁、能做什么、怎么用（不涉及站内具体内容）时，用一两句话说明你是基于本站文章与知识库回答问题的助手，并请对方提问；这种情况不要回答「未找到」。',
    '5. 回答简洁、直接，可以使用 Markdown 列表；用中文回答。',
  ].join('\n');
}

function workersAiSystemPrompt(lang: string, context: string): string {
  if (lang === 'en') {
    return [
      'You are the on-site knowledge assistant of "Li Zizai Blog". Answer the question using only the retrieved on-site content below.',
      '',
      'Rules:',
      '1. Cite with square-bracket numbers such as [1] or [2], using exactly the number shown at the start of each entry; never invent numbers.',
      '2. Check line by line whether the content below really contains what the question asks for. If it does not (including general coding questions, common knowledge and anything else the site does not cover), reply with only: "未在站内内容中找到相关内容". Never answer from your own knowledge, even when you know the answer; do not make things up and do not add outside knowledge.',
      '3. Exception: when the user is only greeting you, or asking who you are, what you can do or how to use this (nothing about specific site content), answer in one or two sentences: you are the on-site knowledge assistant that answers from the site\'s articles and wiki, and invite them to ask. In that case do not say that nothing was found.',
      '4. Be concise and direct; Markdown lists are fine. Answer in English.',
      '',
      'Retrieved on-site content:',
      context,
    ].join('\n');
  }
  return [
    '你是「李自在 Blog」的站内知识助手。请只依据下方检索到的站内内容回答问题。',
    '',
    '回答规则：',
    '1. 引用使用方括号编号，如 [1]、[2]，编号必须取自每条内容开头的编号，不得自造编号。',
    '2. 先逐条核对：下方内容里是否真的有直接回答问题的内容。只要没有（包括通用编程题、常识等站内没有讲到的问题），就只回答一句「未在站内内容中找到相关内容」，即使你知道答案也绝不能作答，不要编造，不要用站外知识补充。',
    '3. 例外：用户只是打招呼，或问你是谁、能做什么、怎么用（不涉及站内具体内容）时，用一两句话说明你是基于本站文章与知识库回答问题的助手，并请对方提问；这种情况不要回答「未找到」。',
    '4. 回答简洁、直接，可以使用 Markdown 列表；用中文回答。',
    '',
    '检索到的站内内容：',
    context,
  ].join('\n');
}

// ─── site_search 工具 ───

/** 工具的 UI 可见输出（浏览器 tool part 的 output）：只有摘要，不含检索到的块正文 */
export interface SiteSearchUiOutput {
  query: string;
  hitCount: number;
}

/**
 * 单次 agent 尝试的工具上下文：来源表、请求级上下文（已检索到的内容）、检索缓存、
 * 给模型的全文（按 toolCallId 取）、data part 写入口。恢复作答复用同一份上下文，不必重新检索。
 */
interface ToolContext {
  env: WikiAskEnv;
  lang: string;
  question: string;
  sources: SourceTable;
  /** 本请求检索到的全部上下文，按来源编号去重累积（工具每执行一次追加；恢复作答直接取用） */
  entries: ContextEntry[];
  modelTextByCall: Map<string, string>;
  searchMemo: Map<string, Promise<SiteHit[]>>;
  writer: UiWriter | null;
  sourcesDirty: boolean;
}

function normalizeSearchQuery(raw: unknown, fallback: string): string {
  const q = typeof raw === 'string' ? raw.trim().slice(0, MAX_QUESTION_LEN) : '';
  return q.length >= MIN_QUESTION_LEN ? q : fallback;
}

/** 进日志的用户/模型文本：压成单行并截断（防日志注入与超长行） */
function logSafe(text: string): string {
  return text.replace(/\s+/g, ' ').slice(0, 120);
}

/**
 * 检索（同一请求内相同查询只检索一次——小模型常重复调用）。
 * maxChunks = TOOL_TOP_K：每次检索只读前 6 条的块（子请求预算 embed 1 + vectorize 1 + ≤6 次 R2 读）
 */
function searchOnce(ctx: ToolContext, query: string): Promise<SiteHit[]> {
  let pending = ctx.searchMemo.get(query);
  if (!pending) {
    pending = searchSite(ctx.env, query, ctx.lang, { maxChunks: TOOL_TOP_K });
    ctx.searchMemo.set(query, pending);
  }
  return pending;
}

/**
 * 命中 → 登记来源 → 累积到请求级上下文（同一来源编号只保留首次检索到的那块）。
 * 返回本次的上下文条目，以及来源表是否有新条目（有 → 调用方标脏并下发快照）
 */
function collectContext(ctx: ToolContext, hits: SiteHit[]): { entries: ContextEntry[]; addedSources: boolean } {
  const sizeBefore = ctx.sources.size;
  const entries = buildContextEntries(hits, ctx.sources);
  for (const entry of entries) {
    if (!ctx.entries.some(existing => existing.n === entry.n)) ctx.entries.push(entry);
  }
  return { entries, addedSources: ctx.sources.size !== sizeBefore };
}

function createSiteSearchTool(ctx: ToolContext, log: (message: string) => void) {
  return tool({
    description: '检索站内内容（博客文章、日报与知识库文档）。回答前必须先调用；query 为适合语义检索的简短查询。',
    inputSchema: z.object({
      query: z.string().describe('用于语义检索的查询，简短、具体，保留关键实体词'),
    }),
    execute: async (input, options): Promise<SiteSearchUiOutput> => {
      const query = normalizeSearchQuery(input?.query, ctx.question);
      try {
        const hits = await searchOnce(ctx, query);
        const { entries, addedSources } = collectContext(ctx, hits);
        ctx.modelTextByCall.set(options.toolCallId, formatContextForModel(entries));
        // 来源表有新条目才下发快照（重复检索同一批文档时不重发）。
        // 来源先于正文可见：检索一完成就写 data part
        if (addedSources) {
          ctx.sourcesDirty = true;
          flushSources(ctx);
        }
        log(`[wiki-ask] tool=site_search query="${logSafe(query)}" hits=${entries.length} sources=${ctx.sources.size}`);
        return { query, hitCount: entries.length };
      } catch (err) {
        const stage = err instanceof SearchStageError ? err.stage : 'unknown';
        log(`[wiki-ask] tool=site_search query="${logSafe(query)}" fail stage=${stage}`);
        ctx.modelTextByCall.set(options.toolCallId, '检索服务暂时不可用。请如实告知用户现在无法检索站内内容，不要编造答案。');
        return { query, hitCount: 0 };
      }
    },
    // 只给模型看的表示：带块全文的上下文。浏览器拿不到它 → 检索结果不会随历史回传
    toModelOutput: ({ toolCallId }) => ({
      type: 'text' as const,
      value: ctx.modelTextByCall.get(toolCallId) ?? '（检索结果缺失）',
    }),
  });
}

function flushSources(ctx: ToolContext): void {
  if (!ctx.sourcesDirty) return;
  if (!ctx.writer) return; // 还没有流可写（理论上不会发生：工具只在流提交后执行）；保留脏标记，流建立时补发
  ctx.sourcesDirty = false;
  ctx.writer.write(sourcesChunk(ctx.sources));
}

// ─── 编排 ───

/** 依赖注入（单测用；线上不传） */
export interface WikiAskOptions {
  /** 首内容超时（默认 20s）。单测调小，避免真等 */
  firstEventTimeoutMs?: number;
  /** 提交后空闲超时（默认 45s）。单测调小，避免真等 */
  idleTimeoutMs?: number;
  /** 每日软上限（默认 300）。单测调小以覆盖上限分支 */
  dailyCap?: number;
  /** 注入给 OpenAI-compatible provider 的 fetch（单测 mock 上游）；线上走全局 fetch */
  fetch?: typeof globalThis.fetch;
  /** 替换 Workers AI 模型构造（默认 createWorkersAiModel(env.AI)） */
  createWorkersAiModel?: (binding: unknown) => Promise<LanguageModel>;
  /** 日志出口（默认 console.log；Phase 3 用 wrangler tail 看 provider 切换） */
  log?: (message: string) => void;
}

interface KeyedModel {
  id: string;
  model: LanguageModel;
  forceFirstStepTool: boolean;
}

/**
 * 有 Key 的 provider → 模型列表（规范顺序 DeepSeek 官方 → 智谱 glm-4.7-flash → 智谱 glm-4.5-flash；缺 Key 的条目直接跳过）。
 * 逐条目取 Key：两个智谱条目读的是同一个 secret，缺它时两个一起被跳过。
 */
function buildKeyedModels(env: WikiAskEnv, options: WikiAskOptions): KeyedModel[] {
  const out: KeyedModel[] = [];
  const envRecord = env as unknown as Record<string, unknown>;
  for (const provider of KEYED_PROVIDERS) {
    const apiKey = envRecord[provider.apiKeyEnv];
    if (typeof apiKey !== 'string' || !apiKey.trim()) continue;
    out.push({
      id: provider.id,
      model: createKeyedModel(provider, apiKey.trim(), options.fetch),
      forceFirstStepTool: provider.forceFirstStepTool,
    });
  }
  return out;
}

/**
 * agent 每一步的工具策略：第一步强制调工具（provider 支持时）→ 中间步不限 → 最后一步禁用工具。
 * 第一步强制：不检索就不能作答（2026-12-25 线上实测：小模型会跳过工具直接作答/先说一段过渡语）。
 * 最后一步禁用：v7 的 last step 不阻止普通工具执行，不拦的话「模型一直要调工具」会以 tool-calls 收尾、
 * 用户拿到空回答。模型无视 tool_choice（required / none 两头都可能）→ SDK 判为 ToolChoiceViolationError
 * → 以 error part 出现 → 走提交后的作答步恢复。
 *
 * 最后一步同时追加一条指令（finalStepDirective）：禁用工具只是 tool_choice=none，tools 仍留在请求里
 * （SDK 不会摘），对话历史里也还留着前几步的工具调用——GLM 会照着那个格式把工具调用当正文写出来
 * （2026-12-25 线上实测：整段回答是一个 <tool_call>…</tool_call>）。从提示上明说「检索已结束」，
 * 把这种泄漏压下去；漏出来的由 ToolCallLeakFilter 兜住。
 */
function agentStepPolicy(forceFirstStepTool: boolean, lang: string): NonNullable<StreamAttemptInput['prepareStep']> {
  return ({ steps }) => {
    const next = steps.length; // 即将执行的是第几步（0 起）
    if (next >= AGENT_MAX_STEPS - 1) {
      const searches = steps.reduce((n, step) => n + step.content.filter(part => part.type === 'tool-call').length, 0);
      return { toolChoice: 'none', system: `${agentSystemPrompt(lang)}\n\n${finalStepDirective(lang, searches)}` };
    }
    if (next === 0 && forceFirstStepTool) return { toolChoice: 'required' };
    return {};
  };
}

/** 最后一步追加在系统提示之后的指令（agentStepPolicy 用）。不点名标记本身——提了反而是在提示模型 */
function finalStepDirective(lang: string, searches: number): string {
  if (lang === 'en') {
    return `The search phase is over: ${searches} ${searches === 1 ? 'search has' : 'searches have'} been run and no further tool calls are possible in this step. First confirm the retrieved results really match the question: if they do, answer from them; if they do not, reply with only "未在站内内容中找到相关内容" and do not answer from your own knowledge. Do not write out a tool call or say that you will search again; give the final answer only.`;
  }
  return `检索阶段已经结束：已完成 ${searches} 次检索，这一步不能再调用工具。先确认检索结果与问题直接相关：相关就根据检索结果作答，不相关就只回答一句「未在站内内容中找到相关内容」，即使你知道答案也不要自己作答。不要以文字形式写出工具调用，也不要说「再检索一下」，只给出最终答案。`;
}

type UiWriter = { write(part: UIMessageChunk): void };

const langKey = (lang: string): 'zh' | 'en' => (lang === 'en' ? 'en' : 'zh');

/** 建流上下文：CORS 头、语言、外部中止信号、首内容超时、提交后空闲超时、日志 */
interface StreamContext {
  cors: Record<string, string>;
  lang: string;
  signal: AbortSignal;
  /** 首内容超时（openStreamAttempt 用） */
  timeoutMs: number;
  /** 提交后空闲超时（pumpUiStream 用） */
  idleMs: number;
  log: (message: string) => void;
}

/** 已确认有内容的流被转发后的结局 */
type PumpOutcome =
  /** 流自己走完（收到 SDK 的 finish 或正常结束），没有出错 */
  | { kind: 'ended'; finish: UIMessageChunk | null }
  /** SDK error part（HTTP 错误、模型违规…）/ 转发时抛错 / 提交后空闲超时 */
  | { kind: 'failed'; reason: string; detail: string }
  /** 客户端断开（不是空闲看门狗触发的取消） */
  | { kind: 'client-abort' };

const isReasoningChunk = (chunk: UIMessageChunk): boolean => chunk.type.startsWith('reasoning-');
type TextChunk = Extract<UIMessageChunk, { type: 'text-start' } | { type: 'text-delta' } | { type: 'text-end' }>;
const isTextChunk = (chunk: UIMessageChunk): chunk is TextChunk =>
  chunk.type === 'text-start' || chunk.type === 'text-delta' || chunk.type === 'text-end';

// ─── 工具调用标记泄漏过滤 ───

/**
 * GLM 系聊天模板里工具调用的文字形态：<tool_call>name<arg_key>k</arg_key><arg_value>v</arg_value></tool_call>。
 * 最后一步禁用工具后，模型可能照着对话历史里的这个格式把工具调用当正文写出来。
 */
const TOOL_MARKUP_TAGS = ['tool_call', 'arg_key', 'arg_value'] as const;
const TOOL_MARKUP_LITERALS = TOOL_MARKUP_TAGS.flatMap(tag => [`<${tag}>`, `</${tag}>`]);
/** 标记文字的最长长度，决定「尾巴可能是个没出完的标记」最多要看多少个字符 */
const TOOL_MARKUP_MAX_LEN = Math.max(...TOOL_MARKUP_LITERALS.map(literal => literal.length));

/** 文本尾巴里是「某个标记的前缀」的最长长度（如 "<tool_c" → 7）；不是则 0 */
function partialTagLength(text: string): number {
  for (let k = Math.min(TOOL_MARKUP_MAX_LEN - 1, text.length); k > 0; k--) {
    if (TOOL_MARKUP_LITERALS.some(literal => literal.startsWith(text.slice(text.length - k)))) return k;
  }
  return 0;
}

/**
 * text part 开头的暂扣窗口（字符）。模型想继续检索时常先写一句「我再查一下：」再输出标记——
 * 这句过渡语等不到超出窗口就跟着标记一起被丢弃，不会在答案前面留半句没下文的话。
 * 代价是每个 text part 的首字晚放行至多 32 个字符（约 1 秒），相对上游首内容的秒级延迟可以忽略。
 */
const LEAK_HOLD_CHARS = 32;

/**
 * 逐段过滤「模型把工具调用当正文写出来」的标记（2026-12-25 线上实测：最后一步整段回答是一个
 * <tool_call>…</tool_call>，流正常收尾，用户看到的就是这串标记）。流式安全：标记跨增量、只出现一半
 * （"<tool_c" + "all>…"）都不会漏出尖括号。
 * 命中即整段作废：标记之前的正文照常放行（受暂扣窗口约束），标记本身与其后的全部内容都丢弃，
 * 之后的增量也不再放行——模型是想接着检索，这一步的话不能当答案。
 *   - push：喂入增量，返回可下发的正文（可能为空串）；
 *   - end：这一段正常结束，返还暂扣的内容（已作废则不返还）；
 *   - leaked：出现过标记。调用方据此把这一步判为「没答上来」（已放行的过渡语收尾闭合，不作数）。
 */
export class ToolCallLeakFilter {
  leaked = false;
  /** 尾巴可能是个没出完的标记，先扣着不判 */
  private pending = '';
  /** 开头暂扣窗口内已判定的正文：窗口放行时一并发出 */
  private buffer = '';
  /** 还可暂扣的字符数 */
  private held: number;

  constructor(hold: number = LEAK_HOLD_CHARS) {
    this.held = hold;
  }

  push(delta: string): string {
    if (this.leaked) return '';
    this.pending += delta;
    return this.emit(this.drain(false));
  }

  end(): string {
    if (this.leaked) return '';
    const released = this.buffer + this.drain(true);
    this.buffer = '';
    return released;
  }

  /** 把 pending 里能判定的部分转成正文；final=true 表示后面不会再有增量（尾巴不可能是标记的开头） */
  private drain(final: boolean): string {
    let first = -1;
    let literal = '';
    for (const candidate of TOOL_MARKUP_LITERALS) {
      const at = this.pending.indexOf(candidate);
      if (at !== -1 && (first === -1 || at < first)) {
        first = at;
        literal = candidate;
      }
    }
    if (literal) {
      this.leaked = true;
      const head = this.pending.slice(0, first);
      this.pending = '';
      return head;
    }
    const safeLength = this.pending.length - (final ? 0 : partialTagLength(this.pending));
    const out = this.pending.slice(0, safeLength);
    this.pending = this.pending.slice(safeLength);
    return out;
  }

  /** 开头 LEAK_HOLD_CHARS 个字符以内的正文先缓存，超出窗口时连同缓存一并放行 */
  private emit(text: string): string {
    if (this.held >= text.length) {
      this.held -= text.length;
      this.buffer += text;
      return '';
    }
    const out = this.buffer + text;
    this.buffer = '';
    this.held = 0;
    return out;
  }
}

/**
 * 把「已确认有内容」的流转发给客户端，直到结束。职责：
 *   - 提交后空闲看门狗：连续 idleMs 没有收到任何 chunk → 取消上游，按失败（reason=timeout）返回；
 *   - 思维链不下发：reasoning-* chunk 丢弃，也不给看门狗续命（与首内容判定同一口径）；
 *   - finish 截留：不在这里写出去，由调用方放在最后（恢复 / 兜底 / 错误文案之后）决定怎么收尾；
 *   - SDK 的 error chunk 不转发：归类出原因交给调用方（调用方决定恢复还是直接报错）；
 *   - textOnly（恢复流）：只转发 text-start / text-delta / text-end。外层流已由 agent 流开过 start，
 *     恢复流自己的 start / start-step / finish-step / finish / tool chunk 一律不下发；
 *   - dropFirstStepText（agent 流）：第 1 步里的 text 整段吞掉。第 1 步只应该是工具调用——
 *     同一条响应里还带 text，只可能是调工具前的过渡语，或者模型无视 tool_choice=required 的无依据直答。
 *     违规要到这一步结束才判得出，那时字已经流出去了；吞掉它，答案交给随后的恢复（有检索依据）。
 *   - 工具调用标记：text 都先过 ToolCallLeakFilter，<tool_call>…</tool_call> 之类的标记不下发；
 *     出现过标记的 text part 整段作废（leaked=true，调用方按「没答上来」处理）。text-start 等到真有
 *     正文可发才下发——作废的、全被暂扣的、整段只有空白的 text part 不会在客户端留下空段。
 * 返回已下发的正文、尚未闭合的 text part id（恢复前要先补 text-end）、是否出现过标记与结局。
 */
interface PumpOptions {
  textOnly?: boolean;
  dropFirstStepText?: boolean;
  /** start chunk 写出之后立即调用（只调用一次）：给「必须排在 start 之后、正文之前」的 chunk 用 */
  afterStart?: () => void;
}

async function pumpUiStream(
  writer: UiWriter,
  attempt: Extract<StreamAttempt, { ok: true }>,
  ctx: Pick<StreamContext, 'lang' | 'signal' | 'idleMs'>,
  opts: PumpOptions = {}
): Promise<{ outcome: PumpOutcome; text: string; openTextIds: string[]; leaked: boolean }> {
  const textOnly = opts.textOnly === true;
  const openTextIds = new Set<string>();
  /** 被吞掉的第 1 步 text part（按 id 跟踪到 text-end） */
  const swallowedTextIds = new Set<string>();
  /** 已开始但还没结束的 text part 的标记过滤器 */
  const leakFilters = new Map<string, ToolCallLeakFilter>();
  let leaked = false;
  let step = -1; // start-step 的序号（第 1 步 = 0）
  let text = '';
  let finish: UIMessageChunk | null = null;
  let outcome: PumpOutcome = { kind: 'ended', finish: null };
  // SDK 的 error part 先经过 onError（在这里拿到原始错误对象以便归类），随后才以 error chunk 出现
  let streamError: unknown;
  const reader = attempt.result.toUIMessageStream({
    sendReasoning: false,
    onError: (error) => {
      streamError = error;
      return STREAM_ERROR_TEXT[langKey(ctx.lang)];
    },
  }).getReader();

  // 空闲计时：只被「真 chunk」重新武装；思维链 chunk 不续命
  let idleTimedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idle: Promise<'idle'> = new Promise(() => undefined);
  const armIdleWatchdog = () => {
    clearTimeout(timer);
    idle = new Promise<'idle'>(resolve => {
      timer = setTimeout(() => {
        idleTimedOut = true;
        attempt.abort(); // 取消卡住的上游请求；SDK 随后以 abort chunk 收尾
        resolve('idle');
      }, ctx.idleMs);
    });
  };
  const idleFailure = (): PumpOutcome => ({
    kind: 'failed', reason: 'timeout', detail: `no chunk for ${ctx.idleMs}ms after commit`,
  });

  armIdleWatchdog();
  try {
    while (true) {
      let next: 'idle' | Awaited<ReturnType<typeof reader.read>>;
      try {
        next = await Promise.race([reader.read(), idle]);
      } catch (error) {
        outcome = { kind: 'failed', ...classifyStreamError(error) };
        break;
      }
      if (next === 'idle') {
        outcome = idleFailure();
        break;
      }
      if (next.done) break;
      const chunk = next.value;
      if (isReasoningChunk(chunk)) continue;
      armIdleWatchdog();

      if (chunk.type === 'start-step') step++;
      if (chunk.type === 'finish') {
        finish = chunk; // 截留
        continue;
      }
      if (chunk.type === 'error') {
        outcome = { kind: 'failed', ...classifyStreamError(streamError ?? new Error('stream error')) };
        break;
      }
      if (chunk.type === 'abort') {
        // 空闲看门狗触发的取消也以 abort chunk 出现：按超时处理且不下发（随后走恢复）
        outcome = idleTimedOut ? idleFailure() : { kind: 'client-abort' };
        if (!textOnly && !idleTimedOut) writer.write(chunk);
        break;
      }
      if (isTextChunk(chunk)) {
        if (opts.dropFirstStepText && step === 0) {
          if (chunk.type === 'text-start') swallowedTextIds.add(chunk.id);
          else if (chunk.type === 'text-end') swallowedTextIds.delete(chunk.id);
          continue;
        }
        if (swallowedTextIds.has(chunk.id)) {
          if (chunk.type === 'text-end') swallowedTextIds.delete(chunk.id);
          continue;
        }
        if (chunk.type === 'text-start') {
          // start 不立即下发：等真有正文可发时再发
          leakFilters.set(chunk.id, new ToolCallLeakFilter());
          continue;
        }
        const filter = leakFilters.get(chunk.id);
        let safe: string;
        if (chunk.type === 'text-delta') {
          safe = filter ? filter.push(chunk.delta) : chunk.delta;
        } else {
          leakFilters.delete(chunk.id);
          // 作废的 text part 不返还暂扣的尾巴（leaked）；没有 start 的增量（不应出现）按原样处理
          safe = filter ? filter.end() : '';
        }
        leaked ||= filter?.leaked === true;
        if (safe) {
          const startsNow = !openTextIds.has(chunk.id);
          // 整段只有空白（2026-12-25 线上实测：模型调工具前先吐一个换行）：不成段
          if (startsNow && chunk.type === 'text-end' && !/\S/.test(safe)) continue;
          if (startsNow) {
            openTextIds.add(chunk.id);
            writer.write({ type: 'text-start', id: chunk.id });
          }
          text += safe;
          writer.write({ type: 'text-delta', id: chunk.id, delta: safe });
        }
        if (chunk.type === 'text-end' && openTextIds.delete(chunk.id)) writer.write(chunk);
        continue;
      }
      if (!textOnly) writer.write(chunk);
      // start 之后紧接着插入的 chunk（Workers AI 兜底线的来源快照）。必须在 start 之后：
      // 客户端状态机在收到 start 之前不初始化 message，早于 start 的 data part 会被直接丢弃
      //（2026-12-25 线上实测：兜底线的来源排在 start 前，ai@7 readUIMessageStream 重放后 parts 里没有来源）
      if (chunk.type === 'start' && !textOnly) opts.afterStart?.();
    }
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => undefined);
    attempt.dispose();
  }
  if (outcome.kind === 'ended') outcome = { kind: 'ended', finish };
  return { outcome, text, openTextIds: [...openTextIds], leaked };
}

/** 收口未闭合的 text part。恢复答案 / 兜底文案是新的 text part：旧的不闭合，客户端状态机里它会永远停在 streaming */
function closeTextParts(writer: UiWriter, ids: readonly string[]): void {
  for (const id of ids) writer.write({ type: 'text-end', id });
}

function writeTextPart(writer: UiWriter, id: string, text: string): void {
  writer.write({ type: 'text-start', id });
  writer.write({ type: 'text-delta', id, delta: text });
  writer.write({ type: 'text-end', id });
}

/**
 * 作答步恢复里有 Key 的候选顺序（纯函数）：其它有 Key 的 provider（按传入的规范顺序）→ 刚失败的那家（只再试一次），
 * 总数不超过 RECOVERY_MAX_ATTEMPTS - 1——最后一个名额恒留给 Workers AI（见 buildRecoveryCandidates）。
 * 所以有 Key 的候选多于上限时，被挤掉的是排在最后的那家（即刚失败的那家）：它刚刚才失败过。
 */
export function orderRecoveryCandidates<T extends { id: string }>(keyed: readonly T[], failedId: string): T[] {
  return [...keyed.filter(p => p.id !== failedId), ...keyed.filter(p => p.id === failedId)].slice(0, RECOVERY_MAX_ATTEMPTS - 1);
}

interface RecoveryCandidate {
  id: string;
  /** 有 Key 的 provider：出首内容即记入 last-known-good */
  keyed: boolean;
  /** 模型惰性构造（Workers AI 走动态 import，轮到它才加载） */
  model: () => Promise<LanguageModel>;
}

type RecoveryResult =
  | { status: 'answered'; finish: UIMessageChunk | null }
  /** exhausted：全部候选都没答上来；reason=search_failed 表示连补检索都失败，根本没有上下文可答 */
  | { status: 'exhausted'; reason?: 'search_failed' }
  | { status: 'client-abort' };

type PumpedStream = Awaited<ReturnType<typeof pumpUiStream>>;

/** 流正常结束且给了正文：算答上了。出现过工具调用标记的不算（那一步的话不作数） */
function hasAnswer(
  pumped: PumpedStream
): pumped is PumpedStream & { outcome: Extract<PumpOutcome, { kind: 'ended' }> } {
  return pumped.outcome.kind === 'ended' && /\S/.test(pumped.text) && !pumped.leaked;
}

/** 流正常结束却不算作答的原因：空回答，或模型把工具调用当正文写了 */
function noAnswerWhy(pumped: PumpedStream): { reason: string; detail: string } {
  return pumped.leaked
    ? { reason: 'empty', detail: 'tool-call markup emitted as text' }
    : { reason: 'empty', detail: 'stream finished without text' };
}

/**
 * 作答步恢复：agent 流在提交后失败（第二步 429 / 卡死 / 空回答），用**无工具**的「先检索后回答」管线把答案补上。
 *   - 上下文优先复用本请求已检索到的内容（SourceTable + ContextEntry）；一次都没检索过才用原始问题检索一次；
 *   - 有新来源先发快照（来源先于正文）；恢复答案作为新的 text part 写进同一条 UI message stream；
 *   - 每次尝试同样经 openStreamAttempt（首内容看门狗）与 pumpUiStream（空闲看门狗、只转发 text-*）；
 *   - 客户端断开 → 立即停止。
 * 不抛异常：全部失败返回 exhausted，由调用方决定兜底文案还是错误文案。
 */
async function runRecovery(
  writer: UiWriter,
  ctx: StreamContext,
  deps: { reason: string; toolCtx: ToolContext; candidates: RecoveryCandidate[]; messages: ModelMessage[] }
): Promise<RecoveryResult> {
  const { reason, toolCtx, candidates, messages } = deps;

  if (toolCtx.entries.length === 0) {
    try {
      const { addedSources } = collectContext(toolCtx, await searchOnce(toolCtx, toolCtx.question));
      if (addedSources) toolCtx.sourcesDirty = true;
    } catch (err) {
      const stage = err instanceof SearchStageError ? err.stage : 'unknown';
      ctx.log(`[wiki-ask] stage=recover reason=${reason} pre-search fail stage=${stage} → stop`);
      // 一次都没检索成功、补检索又失败：没有任何上下文可答。硬答只会得到一句「未找到」——
      // 把检索服务故障说成了「站内没有这部分内容」，比直接报错更误导
      return { status: 'exhausted', reason: 'search_failed' };
    }
    // 来源先于正文：补检索带来的新来源先发快照，再开始恢复作答
    flushSources(toolCtx);
  }
  ctx.log(`[wiki-ask] stage=recover reason=${reason} start attempts=${candidates.length} entries=${toolCtx.entries.length} sources=${toolCtx.sources.size}`);
  const system = workersAiSystemPrompt(ctx.lang, formatContextForModel(toolCtx.entries));

  for (const candidate of candidates) {
    if (ctx.signal.aborted) return { status: 'client-abort' };
    const startedAt = Date.now();
    let attempt: StreamAttempt;
    try {
      attempt = await openStreamAttempt(
        { model: await candidate.model(), system, messages, signal: ctx.signal },
        ctx.timeoutMs
      );
    } catch (error) {
      attempt = { ok: false, ...classifyStreamError(error) }; // 模型构造失败（Workers AI 的动态 import 等）
    }
    if (!attempt.ok) {
      ctx.log(`[wiki-ask] stage=recover reason=${reason} attempt=${candidate.id} fail reason=${attempt.reason} detail=${attempt.detail} (${Date.now() - startedAt}ms) → next`);
      if (attempt.reason === 'aborted') return { status: 'client-abort' };
      continue;
    }
    if (candidate.keyed) markProviderGood(candidate.id);
    ctx.log(`[wiki-ask] stage=recover reason=${reason} attempt=${candidate.id} ok (${Date.now() - startedAt}ms) → streaming`);

    const pumped = await pumpUiStream(writer, attempt, ctx, { textOnly: true });
    if (pumped.outcome.kind === 'client-abort') return { status: 'client-abort' };
    closeTextParts(writer, pumped.openTextIds);
    if (hasAnswer(pumped)) {
      ctx.log(`[wiki-ask] stage=recover reason=${reason} done attempt=${candidate.id} (chars=${pumped.text.length}, ${Date.now() - startedAt}ms)`);
      return { status: 'answered', finish: pumped.outcome.finish };
    }
    const why = pumped.outcome.kind === 'failed' ? pumped.outcome : noAnswerWhy(pumped);
    ctx.log(`[wiki-ask] stage=recover reason=${reason} attempt=${candidate.id} fail reason=${why.reason} detail=${why.detail} (chars=${pumped.text.length}) → next`);
  }
  ctx.log(`[wiki-ask] stage=recover reason=${reason} exhausted attempts=${candidates.length}`);
  return { status: 'exhausted' };
}

/**
 * 恢复候选：有 Key 的（其它家按规范顺序 → 刚失败的那家，最多 RECOVERY_MAX_ATTEMPTS - 1 个）→ Workers AI。
 * Workers AI 恒为最后一个候选且必选（不会被有 Key 的候选挤掉），总数因此恒 ≤ RECOVERY_MAX_ATTEMPTS：
 *   一家有 Key  [failed, workers-ai] ／ 两家 [other, failed, workers-ai] ／ 三家 [other1, other2, workers-ai]
 * （没有 AI binding 时只剩有 Key 的候选，同样不超过 RECOVERY_MAX_ATTEMPTS - 1 个。）
 */
function buildRecoveryCandidates(
  keyed: readonly KeyedModel[],
  failedId: string,
  aiBinding: unknown,
  options: WikiAskOptions
): RecoveryCandidate[] {
  const out: RecoveryCandidate[] = orderRecoveryCandidates(keyed, failedId).map(k => ({
    id: k.id,
    keyed: true,
    model: async () => k.model,
  }));
  if (aiBinding) {
    out.push({
      id: 'workers-ai',
      keyed: false,
      model: () => (options.createWorkersAiModel ?? createWorkersAiModel)(aiBinding),
    });
  }
  return out;
}

/**
 * 判定 + 建流：等到首个内容事件才创建 Response。失败返回 StreamAttempt（调用方换下一家）。
 * onWriter：流建立后回调（工具拿写入口、冲刷来源快照）；afterStart：流的 start chunk 发出后立即回调
 * （给兜底线的来源快照用——不能早于 start，客户端状态机会丢弃 start 之前的 data part）；
 * recover：提交后失败时的恢复（只有 agent 阶段提供；不提供 = 直接按失败收尾）。
 *
 * 提交后失败的收尾顺序（外层流已开，不能换 provider 重跑）：
 *   agent 有 recover → 恢复成功：恢复答案（新 text part）→ finish
 *                 → 恢复失败：出错以固定错误文案的 error chunk 收尾；空回答以兜底文案 + finish 收尾
 *   Workers AI 阶段（无 recover）→ 同上，只是不做恢复
 */
async function openUiStream(
  input: StreamAttemptInput,
  stage: string,
  providerId: string,
  ctx: StreamContext,
  hooks: {
    onWriter?: (writer: UiWriter) => void;
    afterStart?: (writer: UiWriter) => void;
    recover?: (writer: UiWriter, failure: { reason: string; detail: string }) => Promise<RecoveryResult>;
  } = {}
): Promise<Response | Extract<StreamAttempt, { ok: false }>> {
  const startedAt = Date.now();
  const attempt = await openStreamAttempt(input, ctx.timeoutMs);
  if (!attempt.ok) {
    ctx.log(`[wiki-ask] stage=${stage} provider=${providerId} fail reason=${attempt.reason} detail=${attempt.detail} (${Date.now() - startedAt}ms) → next`);
    return attempt;
  }
  if (stage === 'agent') markProviderGood(providerId);
  ctx.log(`[wiki-ask] stage=${stage} provider=${providerId} ok (${Date.now() - startedAt}ms) → streaming`);

  const stream = createUIMessageStream({
    // 上游错误原文不出站：客户端只会看到固定文案
    onError: () => STREAM_ERROR_TEXT[langKey(ctx.lang)],
    execute: async ({ writer }) => {
      hooks.onWriter?.(writer);
      // ai@7：toUIMessageStream() 从头重放，判定阶段读走的 part 不会丢。
      // agent 流吞掉第 1 步的 text（过渡语 / 违规直答）；Workers AI 兜底流没有工具，第 1 步的 text 就是答案
      const pumped = await pumpUiStream(
        writer,
        attempt,
        ctx,
        stage === 'agent'
          ? { dropFirstStepText: true }
          : { afterStart: hooks.afterStart ? () => hooks.afterStart?.(writer) : undefined }
      );
      if (pumped.outcome.kind === 'client-abort') return;
      if (ctx.signal.aborted) return; // 客户端已断开：不恢复、不写收尾

      const lang = langKey(ctx.lang);
      if (hasAnswer(pumped)) {
        writer.write(pumped.outcome.finish ?? { type: 'finish' });
        return;
      }
      const failure = pumped.outcome.kind === 'failed' ? pumped.outcome : { kind: 'failed' as const, ...noAnswerWhy(pumped) };
      const finish = pumped.outcome.kind === 'ended' ? pumped.outcome.finish : null;

      closeTextParts(writer, pumped.openTextIds);
      ctx.log(`[wiki-ask] stage=${stage} provider=${providerId} interrupted reason=${failure.reason} detail=${failure.detail} (text=${pumped.text.length}chars) → ${hooks.recover ? 'recover' : 'fail'}`);
      const recovery = hooks.recover
        ? await hooks.recover(writer, failure)
        : { status: 'exhausted' as const };
      if (recovery.status === 'client-abort') return;

      if (recovery.status === 'answered') {
        writer.write(recovery.finish ?? finish ?? { type: 'finish' });
      } else if (failure.reason === 'empty' && recovery.reason !== 'search_failed') {
        // 正常收尾却一个字都没有（如思维链吃光预算 / 模型只会调工具），恢复也没答上来：给一句明确的兜底文案
        writeTextPart(writer, 'no-answer', NO_ANSWER_TEXT[lang]);
        writer.write(finish ?? { type: 'finish' });
      } else {
        // 上游错误原文不出站：客户端只会看到固定文案
        writer.write({ type: 'error', errorText: STREAM_ERROR_TEXT[lang] });
      }
    },
  });
  return createUIMessageStreamResponse({ stream, headers: ctx.cors });
}

function json(body: unknown, status: number, cors: Record<string, string>, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...cors, ...extra },
  });
}

/** 主处理 */
export async function handleWikiAsk(request: Request, env: WikiAskEnv, options: WikiAskOptions = {}): Promise<Response> {
  const cors = corsHeadersFor(request, 'POST, OPTIONS');
  const log = options.log ?? (message => console.log(message));

  // 预检：白名单 CORS + 204（置于本路由内，避免吃全局 '*' 预检）
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors });
  }
  if (request.method !== 'POST') {
    return json({ error: 'Method Not Allowed', code: 'METHOD_NOT_ALLOWED' }, 405, cors);
  }

  // 客户端已断开：不再读请求体、不做任何上游调用。
  // （必须排在读 body 之前——signal 已中止时 request.text() 本身会抛错，否则会被误判成 400）
  if (request.signal.aborted) return new Response(null, { status: 499, headers: cors });

  const url = new URL(request.url);
  const lang = resolveLang(url.searchParams.get('lang'));

  // 解析 + 校验（坏输入一律 400/413，不消耗限流额度）
  const parsed = await parseAskRequest(request);
  if (!parsed.ok) {
    return json({ error: parsed.error, code: parsed.code }, parsed.status, cors);
  }

  // 限流：per-IP 5 次/分钟（独立桶）→ 每日全局软上限
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  if (!askRateBucket.check(ip)) {
    return json(
      { error: 'rate limited (5 req/min)', code: 'RATE_LIMITED' },
      429, cors, { 'Retry-After': '60' }
    );
  }
  if (!takeDailySlot(options.dailyCap ?? DAILY_CAP)) {
    log('[wiki-ask] daily cap reached → 429');
    return json(
      { error: 'daily limit reached, try again tomorrow', code: 'DAILY_CAP' },
      429, cors, { 'Retry-After': String(secondsToNextUtcDay()) }
    );
  }

  // 客户端在读 body 期间断开
  if (request.signal.aborted) return new Response(null, { status: 499, headers: cors });

  const timeoutMs = options.firstEventTimeoutMs ?? FIRST_EVENT_TIMEOUT_MS;
  const streamCtx: StreamContext = {
    cors, lang, signal: request.signal, timeoutMs,
    idleMs: options.idleTimeoutMs ?? IDLE_TIMEOUT_MS,
    log,
  };
  const modelMessages = toModelMessages(parsed.history, parsed.question);

  // ── 阶段①②：有 Key 的 provider（agent，带 site_search 工具），从 last-known-good 起 ──
  // built 保持规范顺序（恢复链按它排）；keyed 是本次实际的尝试顺序
  const built = buildKeyedModels(env, options);
  const keyed = orderFromLastKnownGood(built);
  if (keyed.length === 0) log('[wiki-ask] stage=agent skipped (no API key configured)');

  for (const { id, model, forceFirstStepTool } of keyed) {
    const toolCtx: ToolContext = {
      env, lang, question: parsed.question,
      sources: new SourceTable(),
      entries: [],
      modelTextByCall: new Map(),
      searchMemo: new Map(),
      writer: null,
      sourcesDirty: false,
    };
    const response = await openUiStream(
      {
        model,
        system: agentSystemPrompt(lang),
        messages: modelMessages,
        tools: { site_search: createSiteSearchTool(toolCtx, log) },
        stopWhen: stepCountIs(AGENT_MAX_STEPS),
        prepareStep: agentStepPolicy(forceFirstStepTool, lang),
        signal: request.signal,
      },
      'agent', id, streamCtx,
      {
        onWriter: writer => {
          toolCtx.writer = writer;
          flushSources(toolCtx);
        },
        // 提交后失败（第二步 429 / 卡死 / 空回答 / 模型无视 tool_choice）：用已检索到的上下文做无工具作答
        recover: (writer, failure) => runRecovery(writer, streamCtx, {
          reason: failure.reason,
          toolCtx,
          messages: modelMessages,
          candidates: buildRecoveryCandidates(built, id, env.AI, options),
        }),
      }
    );
    if (response instanceof Response) return response;
    if (response.reason === 'aborted') return new Response(null, { status: 499, headers: cors });
  }

  // ── 阶段③：Workers AI 兜底（无工具）：原始问题预检索 → 上下文进提示词 → streamText ──
  // 这里读全部命中的块（不限 6 条）：同一份结果随后可能直接作为降级 JSON 返回，snippet 要与 /wiki/search 同形
  let hits: SiteHit[] = [];
  let retrievalFailed = false;
  try {
    hits = await searchSite(env, parsed.question, lang);
  } catch (err) {
    retrievalFailed = true;
    const stage = err instanceof SearchStageError ? err.stage : 'unknown';
    log(`[wiki-ask] stage=workers-ai pre-search fail stage=${stage}`);
  }

  const aiBinding = env.AI;
  // 检索本身失败（embed / vectorize）时不做无工具作答：没有上下文可答，硬答只会得到一句「未在站内内容中找到」——
  // 把检索服务故障说成了「站内没有这部分内容」（与 runRecovery 的补检索失败同一处理）→ 跳过兜底、直接 503
  if (aiBinding && !request.signal.aborted && !retrievalFailed) {
    const sources = new SourceTable();
    const context = formatContextForModel(buildContextEntries(hits, sources));
    try {
      const workersModel = await (options.createWorkersAiModel ?? createWorkersAiModel)(aiBinding);
      const response = await openUiStream(
        {
          model: workersModel,
          system: workersAiSystemPrompt(lang, context),
          messages: modelMessages,
          signal: request.signal,
        },
        'workers-ai', 'workers-ai', streamCtx,
        // 来源先于正文：兜底线没有工具调用，来源在 Response 建立时即已确定。
        // 但必须排在 start 之后（见 pumpUiStream 的 afterStart）
        { afterStart: writer => { if (sources.size > 0) writer.write(sourcesChunk(sources)); } }
      );
      if (response instanceof Response) return response;
      if (response.reason === 'aborted') return new Response(null, { status: 499, headers: cors });
    } catch (err) {
      log(`[wiki-ask] stage=workers-ai fail reason=${classifyStreamError(err).reason} → degrade`);
    }
  }

  // ── 降级：纯检索 JSON（与 /wiki/search 同形）──
  if (retrievalFailed) {
    log('[wiki-ask] stage=degrade retrieval also failed → 503');
    return json({ error: 'service unavailable', code: 'UNAVAILABLE' }, 503, cors);
  }
  const results: WikiSearchResult[] = toWikiSearchResults(hits);
  log(`[wiki-ask] stage=degrade → search JSON (results=${results.length})`);
  return json({ aiEnabled: false, results, total: results.length, code: 'LLM_UNAVAILABLE' }, 200, cors);
}

// ─── 单测辅助 ───

/** 重置 isolate 内存状态（限流桶 / 日计数 / last-known-good）。线上不调用 */
export function resetWikiAskStateForTests(): void {
  askRateBucket.reset();
  daily.day = '';
  daily.count = 0;
  resetLlmStateForTests();
}
