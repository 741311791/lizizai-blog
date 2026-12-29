/**
 * LLM 提供商链 + 流式 failover 薄包装（worker 侧；/wiki/ask 专用）
 *
 * 链路（design §3，2026-12-25 按实测修订）：
 *   ① SiliconFlow Qwen/Qwen3-8B（国内站，需 Key）
 *   → ② 智谱 glm-4.7-flash（需 Key）→ ②′ 智谱 glm-4.5-flash（与 ② 同一把 Key）
 *   → ③ Workers AI 兜底（无 Key）
 *   —— 有 Key 的几个条目走 agent（带 site_search 工具）；③ 是无工具的「先检索后回答」固定管线；
 *   全部失败 → 调用方降级纯检索 JSON。
 *
 * failover 的判定发生在「首个内容事件之前」（ai@7 的 fullStream 上 text / tool 类 part 之前）：
 *   - HTTP 401/403/404/408/429/5xx、网络错误、响应体解析失败 → 在首个内容前以 error part 出现；
 *   - 首内容超时（FIRST_EVENT_TIMEOUT_MS，自开始读流起算的总时限）→ 主动 abort 上游；
 *   - 流结束却没有任何内容（如思维链吃光 max_tokens 导致正文为空）→ 视为失败。
 * 思维链 part（reasoning-*）不算内容：既不下发给浏览器，也不参与「这家是否可用」的判定——
 * 没真正关掉思维链的 provider 只会被判成超时/空回答而切走，不会因为「在想」就被当成可用。
 *
 * 内容一旦开始流出就不再换 provider 重新跑（已发给客户端的字节收不回来）；提交之后的出错/卡死
 * 由调用方处理（wiki-ask.ts 的空闲看门狗 + 无工具作答恢复），本模块只负责首内容之前的切换。
 *
 * 判定必须发生在 Response 创建之前（HTTP 头未发）：每次尝试先读到「决定性的首个流事件」，
 * 没等到就 abort 上游并换下一家——所以这里的函数返回的是「已确认有内容的流」或失败原因。
 *
 * ai@7 实测要点（与 v5 文档不同之处）：
 *   - fullStream 固定以 {type:'start'} 开头，随后 start-step → 内容 part → finish-step → finish；
 *     HTTP 层错误在 start 之后直接以 {type:'error', error} 出现，error 为 APICallError（带 statusCode）。
 *   - SDK 自带重试（maxRetries 默认 2，会遵守上游 Retry-After）——必须显式置 0：
 *     否则 429 会先在原地重试数秒，最后抛出的是 RetryError 而非 APICallError，拖慢切换。
 *   - 结果对象的流默认可重放（retention.replay）：每次访问 fullStream / toUIMessageStream()
 *     都是一次新的 tee，从头拿到全部 part——判定阶段读走的 part 不会丢。
 *   - 结果对象没有 pipeUIMessageStreamTo(writer)（design 草图里的名字）；用 toUIMessageStream()。
 *
 * 不引入 `agents` 包（官方替代品）：依赖极重（MCP SDK、partysocket 等），本场景只需要
 * 「无工具 + 流式文本」，workers-ai-provider@4 足够（它实现 LanguageModelV4，与 ai@7 兼容，已实测）。
 */

import {
  APICallError,
  streamText,
  ToolChoiceViolationError,
  type LanguageModel,
  type ModelMessage,
} from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';

// ─── 常量 ───

/** 首内容超时：超过即放弃本家（design §3「LLM 首 token >20s」）。可经 options 注入以便单测 */
export const FIRST_EVENT_TIMEOUT_MS = 20_000;

/**
 * Workers AI 兜底模型 id（单一常量，便于日后换模型）。
 * design 草图写的 @cf/meta/llama-3.3-70b-instruct-fp8-fast 已非 Cloudflare 主推；
 * 官方文档现在的文本示例模型是 GLM 家族的这一个（中文好得多，与链②同家族）。
 */
export const WORKERS_AI_MODEL_ID = '@cf/zai-org/glm-4.7-flash';

/**
 * Workers AI 上关闭思维链的参数。
 * 依据 Cloudflare 官方为该模型发布的 JSON Schema（models/glm-4.7-flash/streaming-input.json）：
 *   chat_template_kwargs.enable_thinking —— boolean，默认 true，「Whether to enable reasoning for this model」。
 * 该模型 schema 里**没有** reasoning_effort（workers-ai-provider 的类型注释把它说成通用开关，对这个模型不适用），
 * 所以只发 chat_template_kwargs，不发 reasoning_effort。
 */
export const WORKERS_AI_CHAT_SETTINGS = {
  chat_template_kwargs: { enable_thinking: false },
} as const;

/** streamText 的 max_tokens（design §5） */
export const MAX_OUTPUT_TOKENS = 1024;

// ─── 有 Key 的 provider 链（agent 阶段） ───

export interface KeyedProviderConfig {
  /** 稳定 id：日志、last-known-good、OpenAI-compatible provider 命名空间都用它 */
  id: string;
  baseURL: string;
  model: string;
  /** 对应 worker secret 名（只作说明与排障；取值由调用方从 env 读） */
  apiKeyEnv: string;
  /**
   * 透传进 chat/completions 请求体的厂商私有参数（经 openai-compatible 的 transformRequestBody）。
   * 这几个模型都是「混合思维链」且默认开思维链：不关的话 max_tokens 预算会被思维链吃光——
   * 轻则首字十几秒，重则 finish_reason=length 且正文为空（2026-12-25 智谱实测 max_tokens=64 的极端样本）。
   * 注意：不能走 providerOptions——openai-compatible@3 的 providerOptions 是封闭的 zod schema，未知键会被剥掉。
   */
  extraBody: Record<string, unknown>;
  /**
   * 第一步强制调用工具（请求体 tool_choice=required）：模型不先检索就不能作答，从根上堵住
   * 「不检索直接编」的无依据回答，也顺带压掉「我来帮您检索…」这类调工具前的过渡语。
   * 厂商是否支持该取值需逐家实测（智谱两个模型、SiliconFlow 国内站均已实测支持），
   * 所以按 provider 配置：不支持的那家改 false 即可退回「不强制」。
   */
  forceFirstStepTool: boolean;
}

/**
 * 链的规范顺序（SiliconFlow → 智谱 glm-4.7-flash → 智谱 glm-4.5-flash）。数组形态便于日后增减；
 * 实际尝试顺序从 last-known-good 起（见 orderFromLastKnownGood）。
 * 缺 Key 的条目由调用方逐个过滤——两个智谱条目共用 ZHIPU_API_KEY，缺它时两个都跳过。
 */
export const KEYED_PROVIDERS: readonly KeyedProviderConfig[] = [
  {
    id: 'siliconflow',
    // 硅基流动**国内站**（.cn，文档 api-docs.siliconflow.cn）。两个站点的账号与 Key 不互通，换站必须同时换这个域名：
    // 2026-12-25 用户的 Key 是国际站的（.com/v1/models → 200，.cn → 401，但余额不足、对话模型一律 402）；
    // 2026-12-26 用户换成国内站 Key（.cn/v1/models → 200，91 个模型含 Qwen/Qwen3-8B；.com → 401）。
    baseURL: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen3-8B',
    apiKeyEnv: 'SILICONFLOW_API_KEY',
    // Qwen3 混合思维链：enable_thinking=false 关闭（国内站 2026-12-26 实测生效：reasoning_content 为空、
    // reasoning_tokens = 0、1.9s 返回；不传则思维链开着，同一问题 16.6s）
    extraBody: { enable_thinking: false },
    // 国内站 2026-12-26 实测：流式 + 关思维链 + 带工具下 required / none 均生效（required → 2.3s 出结构化工具调用、
    // 无过渡语；none → 直接作答，4 次均未把工具调用写成正文）。模型不存在返回 400 { code: 20012 }，
    // 属首内容之前失败，通用 failover 覆盖。账号余额读不到（/v1/user/info 已下线），但对话接口正常。
    forceFirstStepTool: true,
  },
  {
    id: 'zhipu',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4.7-flash',
    apiKeyEnv: 'ZHIPU_API_KEY',
    // GLM-4.7-flash 默认开思维链（流里全是 reasoning_content）：thinking.type=disabled 关闭
    extraBody: { thinking: { type: 'disabled' } },
    // 2026-12-25 实测：glm-4.7-flash / glm-4.5-flash 流式 + 关思维链 + 带工具下均支持 required / none
    forceFirstStepTool: true,
  },
  {
    // 同一把智谱 Key 的第二个模型，排在 glm-4.7-flash 之后：2026-12-25 实测 glm-4.7-flash 首调 429 约五成，
    // 而 glm-4.5-flash 当晚每次都通——首调 429 时无缝接到它，不必等到 Workers AI 兜底。
    id: 'zhipu-4.5-flash',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4.5-flash',
    apiKeyEnv: 'ZHIPU_API_KEY', // 与上一条共用：缺 Key 时两个条目一起被跳过
    extraBody: { thinking: { type: 'disabled' } },
    forceFirstStepTool: true,
  },
];

/**
 * 构造一个有 Key 的 provider 的 chat model。
 * fetchImpl 仅供单测注入（mock 上游），线上走全局 fetch。
 */
export function createKeyedModel(
  provider: KeyedProviderConfig,
  apiKey: string,
  fetchImpl?: typeof globalThis.fetch
): LanguageModel {
  const compatible = createOpenAICompatible({
    name: provider.id,
    baseURL: provider.baseURL,
    apiKey,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
    // 作用于最终请求体（doStream 已补上 stream:true 之后）——文档化的厂商私有参数入口
    transformRequestBody: body => ({ ...body, ...provider.extraBody }),
  });
  return compatible.chatModel(provider.model);
}

// ─── Workers AI 兜底（无 Key） ───

/**
 * 构造 Workers AI 模型（经 workers-ai-provider）。包按需动态 import：
 * 它约 88KB 且带 AI Gateway 代理代码，有 Key 的常规路径不必加载。
 * binding 即 env.AI（最小鸭子类型：run(model, inputs, options)），单测可传假 binding。
 */
export async function createWorkersAiModel(binding: unknown): Promise<LanguageModel> {
  const { createWorkersAI } = await import('workers-ai-provider');
  type WorkersAiSettings = Parameters<typeof createWorkersAI>[0];
  const workersai = createWorkersAI({ binding } as unknown as WorkersAiSettings);
  return workersai(WORKERS_AI_MODEL_ID, WORKERS_AI_CHAT_SETTINGS) as unknown as LanguageModel;
}

// ─── last-known-good 粘性（isolate 内存；重启/换 isolate 即重置） ───

let lastGoodProviderId: string | null = null;

/**
 * 从上次成功的 provider 开始排尝试顺序（越界回绕：记不住 / 已不在链里 → 从头开始）。
 * 记的是 provider id 而不是下标——下标会随「哪几把 Key 配置了」漂移（只配智谱时 0 是智谱，两把都配时 0 是硅基流动）。
 */
export function orderFromLastKnownGood<T extends { id: string }>(providers: readonly T[]): T[] {
  const start = lastGoodProviderId == null ? -1 : providers.findIndex(p => p.id === lastGoodProviderId);
  if (start <= 0) return [...providers];
  return [...providers.slice(start), ...providers.slice(0, start)];
}

/** 某家产出了首个内容事件后调用：下一次请求从它开始 */
export function markProviderGood(providerId: string): void {
  lastGoodProviderId = providerId;
}

// ─── 首事件看门狗（failover 判定核心） ───

type StreamTextOptions = Parameters<typeof streamText>[0];
type ToolSetLike = NonNullable<StreamTextOptions['tools']>;
type StopWhen = NonNullable<StreamTextOptions['stopWhen']>;
type PrepareStep = NonNullable<StreamTextOptions['prepareStep']>;

export type StreamTextResultLike = ReturnType<typeof streamText>;

export interface StreamAttemptInput {
  model: LanguageModel;
  messages: ModelMessage[];
  system?: string;
  tools?: ToolSetLike;
  stopWhen?: StopWhen;
  prepareStep?: PrepareStep;
  /** 外部中止信号（客户端断开）。首内容之前触发 → 放弃尝试；之后触发 → 流按 abort 结束 */
  signal: AbortSignal;
}

export type StreamAttempt =
  | {
      ok: true;
      result: StreamTextResultLike;
      /** 流结束后调用：解绑外部 abort 监听 */
      dispose: () => void;
      /** 取消这一家的上游请求（提交后的空闲看门狗用；首内容之前放弃走内部路径） */
      abort: () => void;
    }
  | {
      ok: false;
      /** 机器可读失败原因：timeout / empty / aborted / http_<状态码> / api_error / tool_choice */
      reason: string;
      /** 供日志的短描述——只含状态码或错误类名，不含上游错误原文 */
      detail: string;
    };

/**
 * 「决定性的首个内容事件」的 part 类型。出现其一即认定该 provider 可用，此后不再切换。
 * 非内容 part（start / start-step / finish-step / finish）不算——HTTP 200 头一到它们就会出现，
 * 此时上游可能还在慢启动甚至即将失败。
 * 思维链 part（reasoning-*）同样不算：本端点要求关闭思维链，仍在输出思维链 = 关闭没生效，
 * 这种流要么以空回答收场、要么把预算耗光，不能当作「这家可用」的依据。
 */
const DECISIVE_PART_TYPES: ReadonlySet<string> = new Set([
  'text-start',
  'text-delta',
  'tool-input-start',
  'tool-call',
  'tool-result',
  'tool-error',
  'source',
  'file',
]);

/**
 * 把错误归类成「原因 + 可记日志的短描述」。不读取 message（可能含上游原文）。
 *   http_<状态码>：带错误状态码的 APICallError（401/403/404/408/429/5xx…）
 *   tool_choice：模型无视 tool_choice（该调工具时直接作答 / 该作答时还要调工具）——SDK 在那一步结束时抛出
 *   api_error：其余一切——网络失败、连接被拒、空/坏响应体，以及 HTTP 已成功后流中途断开。
 * 注意 ① provider-utils@5 不再把 fetch 抛错包成 APICallError（原样抛 TypeError）；
 *      ② 流在 200 之后断掉时 SDK 也会包成 APICallError，带的却是成功的状态码——不能记成 http_200。
 */
export function classifyStreamError(error: unknown): { reason: string; detail: string } {
  if (APICallError.isInstance(error) && error.statusCode != null) {
    if (error.statusCode >= 400) return { reason: `http_${error.statusCode}`, detail: `HTTP ${error.statusCode}` };
    return { reason: 'api_error', detail: `stream broke after HTTP ${error.statusCode}` };
  }
  if (ToolChoiceViolationError.isInstance(error)) {
    return { reason: 'tool_choice', detail: 'model ignored tool_choice' };
  }
  return { reason: 'api_error', detail: `api call failed (${error instanceof Error ? error.name : typeof error})` };
}

/**
 * 发起一次 streamText 尝试，并等到「决定性的首个流事件」再返回：
 *   - 内容 part → { ok: true, result }（result 的流可重放，后续 toUIMessageStream() 仍从头包含这些 part）
 *   - error part → { ok: false, reason: http_xxx / api_error }
 *   - 首内容超时 → abort 上游请求 → { ok: false, reason: 'timeout' }
 *   - 流在内容前结束 → { ok: false, reason: 'empty' }
 *   - 客户端断开 → { ok: false, reason: 'aborted' }
 * 超时是「自开始读流起」的总时限：中间来多少非内容 part（含思维链）都不续命——
 * 否则一个只吐思维链的慢流可以把看门狗无限拖住。
 */
export async function openStreamAttempt(
  input: StreamAttemptInput,
  firstEventTimeoutMs: number
): Promise<StreamAttempt> {
  if (input.signal.aborted) {
    return { ok: false, reason: 'aborted', detail: 'client disconnected' };
  }

  // 每次尝试一个 AbortController：放弃时取消上游请求（不泄漏连接）；外部信号桥接到它。
  // 本模块自己不依赖 AbortSignal.any；但 ai@7 的 mergeAbortSignals 在每一次模型调用里都会调用它
  // （2026-12-25 实测本地 workerd 在 compatibility_date 2024-01-01 下可用；线上以 Phase 3 为准）
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(input.signal.reason);
  input.signal.addEventListener('abort', onExternalAbort, { once: true });
  const dispose = () => input.signal.removeEventListener('abort', onExternalAbort);

  let result: StreamTextResultLike;
  try {
    result = streamText({
      model: input.model,
      system: input.system,
      messages: input.messages,
      tools: input.tools,
      stopWhen: input.stopWhen,
      prepareStep: input.prepareStep,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      abortSignal: controller.signal,
      // SDK 自带重试与 failover 抢时间（见文件头）；失败判定与切换全由本模块负责
      maxRetries: 0,
      streamRetries: 0,
      // 错误经 fullStream 的 error part 交给本模块归类；不走默认的 console.error(error) 整对象打印
      onError: () => undefined,
    });
  } catch (error) {
    dispose();
    return { ok: false, ...classifyStreamError(error) };
  }

  // ai@7：每次访问 fullStream 都是一次新的 tee（可重放）
  const reader = result.fullStream.getReader();
  type ReadResult = Awaited<ReturnType<typeof reader.read>>;
  let timedOut = false;
  const deadline = Date.now() + firstEventTimeoutMs;

  const abandon = (failure: { ok: false; reason: string; detail: string }, abortUpstream: boolean): StreamAttempt => {
    if (abortUpstream) controller.abort(); // 取消上游请求；read() 会随 SDK 的 abort part 很快落定
    reader.cancel().catch(() => undefined);
    dispose();
    return failure;
  };

  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      timedOut = true;
      return abandon(
        { ok: false, reason: 'timeout', detail: `no first content within ${firstEventTimeoutMs}ms` },
        true
      );
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutHit = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve('timeout');
      }, remaining);
    });

    let outcome: 'timeout' | ReadResult;
    try {
      outcome = await Promise.race([reader.read(), timeoutHit]);
    } catch (error) {
      clearTimeout(timer);
      return abandon({ ok: false, ...classifyStreamError(error) }, true);
    }
    clearTimeout(timer);

    if (outcome === 'timeout') {
      return abandon({ ok: false, reason: 'timeout', detail: `no first content within ${firstEventTimeoutMs}ms` }, false);
    }
    if (outcome.done) {
      return abandon({ ok: false, reason: 'empty', detail: 'stream ended before any content' }, false);
    }

    const type = (outcome.value as { type?: unknown }).type;
    if (type === 'error') {
      return abandon({ ok: false, ...classifyStreamError((outcome.value as { error?: unknown }).error) }, true);
    }
    if (type === 'abort') {
      return timedOut
        ? abandon({ ok: false, reason: 'timeout', detail: `no first content within ${firstEventTimeoutMs}ms` }, false)
        : abandon({ ok: false, reason: 'aborted', detail: 'client disconnected' }, false);
    }
    if (type === 'finish') {
      // 没有任何内容就正常收尾（空回答）——换下一家比给用户一个空气泡好
      return abandon({ ok: false, reason: 'empty', detail: 'stream finished without content' }, true);
    }
    if (typeof type === 'string' && DECISIVE_PART_TYPES.has(type)) {
      // 已确认这家能出内容：解除看门狗，后续由调用方接管流
      return { ok: true, result, dispose, abort: () => controller.abort() };
    }
    // start / start-step / finish-step / reasoning-* 等：继续等（总时限不变）
  }
}

// ─── 单测辅助 ───

/** 重置 isolate 内存状态（last-known-good）。线上不调用 */
export function resetLlmStateForTests(): void {
  lastGoodProviderId = null;
}

/** 读取当前 last-known-good（单测断言粘性用） */
export function getLastGoodProviderIdForTests(): string | null {
  return lastGoodProviderId;
}
