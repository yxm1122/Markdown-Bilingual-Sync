/**
 * 思考证据解析（translation/reasoningDiagnostics）
 *
 * 职责：把不可信的 Chat Completions 响应解析成"是否真的观察到思考"的纯数据证据，
 * 并组装 ThinkingDiagnostics；不做 I/O、不读配置、不访问网络、不写缓存。
 *
 * 关键不变量：
 * - 只有出现非空 reasoning 内容或正推理 token 才标记 observed；
 * - 缺少思考元数据一律 unknown：HTTP 200 与配置开关都不是开启证明；
 * - 显式空 reasoning 字段或 reasoning_tokens===0 只能标 not-observed，
 *   表示"没观察到"，不代表服务端确认关闭；
 * - 非有限数、负数、字符串等无效 token 值都不算证据；
 * - 只保留 token 数与字符长度，绝不复制思考正文。
 */
import type { ReasoningEffort, ThinkingPurpose } from "./thinkingSettings";
import type { ThinkingDiagnostics, ThinkingMode } from "./types";

/** 思考证据等级；与 ThinkingDiagnostics.evidence 同一类型。 */
export type ThinkingEvidence = ThinkingDiagnostics["evidence"];

/** 从一次响应里能安全提取的思考证据。 */
export interface ThinkingObservation {
  evidence: ThinkingEvidence;
  /** 安全非负整数推理 token 数；不可用时省略。 */
  reasoningTokens?: number;
  /** reasoning 字段的字符长度；字段存在时给出（显式空串为 0）。 */
  reasoningChars?: number;
}

/** 响应诊断：兼容旧的 hasReasoning/usage，并附带结构化思考证据。 */
export interface ResponseMetadata {
  /** 等价于 observation.evidence === "observed"。 */
  hasReasoning: boolean;
  /** 原始 usage 对象（未做字段裁剪）；不存在时省略。 */
  usage?: unknown;
  observation: ThinkingObservation;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 读取一个安全非负整数 token 数；小数、NaN/Infinity、超安全范围、负数、
 * 字符串一律视为无效证据（避免 0.5 被当作 observed 后又被展示层截成 0）。纯函数。
 */
function readReasoningTokens(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : undefined;
}

/**
 * 从已解析的响应对象中提取思考证据。纯函数，永不抛错。
 * 输入按不可信数据处理，只用固定字段名读取，不执行其中任何文本。
 */
export function observeThinkingResponse(parsed: unknown): ThinkingObservation {
  if (!isRecord(parsed)) {
    return { evidence: "unknown" };
  }
  const choices = parsed.choices;
  const first = Array.isArray(choices) ? choices[0] : undefined;
  const message =
    isRecord(first) && isRecord(first.message) ? first.message : undefined;
  const sources = [message, isRecord(first) ? first : undefined];

  let reasoningChars: number | undefined;
  let sawReasoningField = false;
  let hasReasoningText = false;
  for (const source of sources) {
    if (!source) {
      continue;
    }
    for (const key of ["reasoning_content", "reasoning"] as const) {
      if (!(key in source)) {
        continue;
      }
      const value = source[key];
      if (typeof value !== "string") {
        continue;
      }
      sawReasoningField = true;
      reasoningChars ??= 0;
      if (!hasReasoningText && value.trim()) {
        hasReasoningText = true;
        reasoningChars = value.length;
      }
    }
  }

  const usage = isRecord(parsed.usage) ? parsed.usage : undefined;
  const details =
    usage && isRecord(usage.completion_tokens_details)
      ? usage.completion_tokens_details
      : undefined;
  const hasTokenField = Boolean(
    details && Object.prototype.hasOwnProperty.call(details, "reasoning_tokens"),
  );
  const reasoningTokens = hasTokenField
    ? readReasoningTokens(details?.reasoning_tokens)
    : undefined;

  if (
    hasReasoningText ||
    (reasoningTokens !== undefined && reasoningTokens > 0)
  ) {
    return {
      evidence: "observed",
      ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
      ...(reasoningChars === undefined ? {} : { reasoningChars }),
    };
  }
  if (sawReasoningField || (hasTokenField && reasoningTokens !== undefined)) {
    return {
      evidence: "not-observed",
      ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
      ...(sawReasoningField ? { reasoningChars: reasoningChars ?? 0 } : {}),
    };
  }
  return { evidence: "unknown" };
}

/**
 * 解析原始响应体并返回思考诊断素材；JSON 非法时返回 unknown，不抛错。纯函数。
 */
export function inspectResponseMetadata(body: string): ResponseMetadata {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { hasReasoning: false, observation: { evidence: "unknown" } };
  }
  if (!isRecord(parsed)) {
    return { hasReasoning: false, observation: { evidence: "unknown" } };
  }
  const observation = observeThinkingResponse(parsed);
  const usage = isRecord(parsed.usage) ? parsed.usage : undefined;
  return {
    hasReasoning: observation.evidence === "observed",
    ...(usage === undefined ? {} : { usage }),
    observation,
  };
}

/** 一次请求实际发出的思考字段；与请求体使用同一来源，避免诊断与请求不一致。 */
export interface ThinkingSentFields {
  enable_thinking?: boolean;
  thinking_budget?: number;
  reasoning_effort?: string;
}

/** 组装 ThinkingDiagnostics 的输入。 */
export interface ThinkingDiagnosticsInput {
  purpose: ThinkingPurpose;
  requestedMode: ThinkingMode;
  effectiveMode: ThinkingMode;
  requestedEffort: ReasoningEffort;
  /** 实际发送字段；未发送的字段省略。 */
  sent?: ThinkingSentFields;
  /** 响应证据；未拿到可用响应时省略，按 unknown 处理。 */
  observation?: ThinkingObservation;
}

/**
 * 组装纯数据诊断：只映射发送字段与证据，不含任何思考正文。纯函数。
 * 输出字段顺序稳定，便于日志与命令展示；未发送/未知字段一律省略。
 */
export function buildThinkingDiagnostics(
  input: ThinkingDiagnosticsInput,
): ThinkingDiagnostics {
  const observation = input.observation ?? { evidence: "unknown" as const };
  const sent = input.sent;
  return {
    purpose: input.purpose,
    requestedMode: input.requestedMode,
    effectiveMode: input.effectiveMode,
    requestedEffort: input.requestedEffort,
    ...(typeof sent?.reasoning_effort === "string"
      ? { sentEffort: sent.reasoning_effort }
      : {}),
    ...(typeof sent?.enable_thinking === "boolean"
      ? { sentEnableThinking: sent.enable_thinking }
      : {}),
    ...(typeof sent?.thinking_budget === "number"
      ? { sentBudget: sent.thinking_budget }
      : {}),
    evidence: observation.evidence,
    ...(observation.reasoningTokens === undefined
      ? {}
      : { reasoningTokens: observation.reasoningTokens }),
    ...(observation.reasoningChars === undefined
      ? {}
      : { reasoningChars: observation.reasoningChars }),
  };
}
