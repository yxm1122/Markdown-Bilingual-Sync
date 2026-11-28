/**
 * 思考诊断日志格式化（util/thinkingDiagnosticsLog）
 *
 * 职责：把 Provider 返回的 ThinkingDiagnostics / ThinkingVerificationResult 收敛为
 * 单行、稳定、白名单的日志文本，供扩展输出通道与 verifyThinking 命令使用。
 *
 * 关键不变量：
 * - 白名单：只输出 purpose/requestedMode/effectiveMode/requestedEffort/sentEffort/
 *   sentEnableThinking/sentBudget/evidence/reasoningTokens/reasoningChars 这些枚举、
 *   布尔与计数；未知字段一律忽略；
 * - 绝不 JSON.stringify 原始 usage、思考正文、prompt、文档内容或密钥；
 * - 即使调用方传入恶意/损坏对象，输出也保持单行且字段顺序稳定。
 *
 * 诊断诚实性：
 * - evidence 只有 observed/not-observed/unknown 三种；缺元数据必须是 unknown；
 * - verified 判断不得把“HTTP 200”“配置开启”当作思考已生效的证据；
 * - 本模块只描述响应证据，不声称服务端实际执行的 effort 档位。
 *
 * 外部依赖：translation/types 的纯类型；不做 I/O。
 */
import type {
  ReasoningEffort,
  ThinkingDiagnostics,
  ThinkingVerificationResult,
} from "../translation/types";

/** 白名单字段的稳定输出顺序。 */
export const THINKING_LOG_FIELD_ORDER = [
  "purpose",
  "requestedMode",
  "effectiveMode",
  "requestedEffort",
  "sentEffort",
  "sentEnableThinking",
  "sentBudget",
  "evidence",
  "reasoningTokens",
  "reasoningChars",
] as const;

const PURPOSES = ["translation", "brief", "review"] as const;
const MODES = ["default", "enabled", "disabled"] as const;
const EFFORTS: readonly ReasoningEffort[] = [
  "default",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
const EVIDENCE = ["observed", "not-observed", "unknown"] as const;
/** 实际会发送的 effort 值；default 表示省略发送，因此不在白名单内。 */
const SENT_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** 从不可信值中取白名单枚举；未知值回退 fallback（不抛错）。 */
function pickEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  if (typeof value === "string") {
    const candidate = value.trim().toLowerCase();
    if ((allowed as readonly string[]).includes(candidate)) {
      return candidate as T;
    }
  }
  return fallback;
}

/**
 * 清洗一个短标识（例如 sentEffort、model）：只保留安全字符，去掉控制字符与换行，
 * 并截断长度；空值返回 undefined（字段省略）。
 */
function pickToken(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[^A-Za-z0-9._:\/-]/g, "")
    .trim();
  if (!cleaned) {
    return undefined;
  }
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

/**
 * 取实际发送的 reasoning_effort 白名单值；只允许 low/medium/high/xhigh/max。
 * default（未发送）与任何未知值一律省略，避免任意字符串进入日志。
 */
function pickSentEffort(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const candidate = value.trim().toLowerCase();
  return (SENT_EFFORTS as readonly string[]).includes(candidate)
    ? candidate
    : undefined;
}

/** 取非负整数计数；非有限数/负数/非数字返回 undefined（字段省略）。 */
function pickCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.trunc(value);
}

/**
 * 把一份思考诊断格式化为单行稳定 JSON。
 * 永远返回合法 JSON 对象字符串；字段顺序固定，可选字段缺失时不输出。
 */
export function formatThinkingDiagnostics(
  diagnostics: ThinkingDiagnostics,
): string {
  const record = (diagnostics ?? {}) as unknown as Record<
    string,
    unknown
  >;
  const output: Record<string, string | number | boolean> = {
    purpose: pickEnum(record.purpose, PURPOSES, "unknown"),
    requestedMode: pickEnum(record.requestedMode, MODES, "unknown"),
    effectiveMode: pickEnum(record.effectiveMode, MODES, "unknown"),
    requestedEffort: pickEnum(record.requestedEffort, EFFORTS, "unknown"),
  };
  const sentEffort = pickSentEffort(record.sentEffort);
  if (sentEffort !== undefined) {
    output.sentEffort = sentEffort;
  }
  if (typeof record.sentEnableThinking === "boolean") {
    output.sentEnableThinking = record.sentEnableThinking;
  }
  const sentBudget = pickCount(record.sentBudget);
  if (sentBudget !== undefined) {
    output.sentBudget = sentBudget;
  }
  output.evidence = pickEnum(record.evidence, EVIDENCE, "unknown");
  const reasoningTokens = pickCount(record.reasoningTokens);
  if (reasoningTokens !== undefined) {
    output.reasoningTokens = reasoningTokens;
  }
  const reasoningChars = pickCount(record.reasoningChars);
  if (reasoningChars !== undefined) {
    output.reasoningChars = reasoningChars;
  }
  return JSON.stringify(output);
}

/** 带固定 [thinking] 前缀的单行日志文本（不含时间戳，调用方统一追加）。 */
export function formatThinkingLogLine(
  diagnostics: ThinkingDiagnostics,
): string {
  return `[thinking] ${formatThinkingDiagnostics(diagnostics)}`;
}

/**
 * 验证结论：是否观测到思考证据 + 请求方是否关闭了该管线。
 * - “关闭意图”以 requestedMode === "disabled"（或 sentEnableThinking === false）判定，
 *   而不是 effectiveMode：官方主机可能把 vendor 字段降级为 default，
 *   但用户仍明确关闭了该管线，此时观测到思考必须给出警告；
 * - enabled 涵盖 requestedMode 为 enabled/default 的请求。
 */
export type ThinkingVerifyVerdict =
  | "observed-enabled"
  | "observed-disabled"
  | "not-observed-enabled"
  | "not-observed-disabled"
  | "unknown-enabled"
  | "unknown-disabled";

/** 由诊断得出验证结论；不使用 HTTP 状态或配置作为“已生效”证据。 */
export function classifyThinkingVerification(
  diagnostics: ThinkingDiagnostics,
): ThinkingVerifyVerdict {
  const record = (diagnostics ?? {}) as unknown as Record<
    string,
    unknown
  >;
  const requestedDisabled =
    pickEnum(record.requestedMode, MODES, "default") === "disabled" ||
    record.sentEnableThinking === false;
  const thinkingRequested = !requestedDisabled;
  const evidence = pickEnum(record.evidence, EVIDENCE, "unknown");
  if (evidence === "observed") {
    return thinkingRequested ? "observed-enabled" : "observed-disabled";
  }
  if (evidence === "not-observed") {
    return thinkingRequested
      ? "not-observed-enabled"
      : "not-observed-disabled";
  }
  return thinkingRequested ? "unknown-enabled" : "unknown-disabled";
}

/**
 * 该结论是否需要警告用户：
 * - disabled 却观测到思考 → 服务端可能未遵守开关；
 * - enabled 但无证据/无元数据 → 不能确认思考真的生效。
 * disabled 且未观测到（not-observed/unknown）只作为信息展示，且文案不得声称已证实关闭。
 */
export function thinkingVerificationNeedsWarning(
  verdict: ThinkingVerifyVerdict,
): boolean {
  return (
    verdict === "observed-disabled" ||
    verdict === "not-observed-enabled" ||
    verdict === "unknown-enabled"
  );
}

/**
 * 把 verifyThinking 失败收敛为固定分类（只写分类，不写错误原文）：
 * 错误消息可能包含远端响应、URL 或密钥片段，日志只允许稳定枚举。
 * 分类不追求精确，只用于区分“哪个用途、哪类失败”。
 */
export function classifyThinkingVerifyFailure(error: unknown): string {
  const record =
    typeof error === "object" && error !== null
      ? (error as unknown as Record<string, unknown>)
      : {};
  const status =
    typeof record.status === "number" && Number.isFinite(record.status)
      ? record.status
      : undefined;
  if (record.name === "AbortError") {
    return "cancelled";
  }
  if (status === 401 || status === 403) {
    return "auth";
  }
  if (status === 429) {
    return "rate-limit";
  }
  if (status !== undefined && status >= 500) {
    return "server";
  }
  if (status !== undefined && status >= 400) {
    return "client";
  }
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  if (/abort|cancel/.test(message)) {
    return "cancelled";
  }
  if (/timeout|timed out/.test(message)) {
    return "timeout";
  }
  if (/network|fetch failed|econn|enotfound/.test(message)) {
    return "network";
  }
  if (/api key|unauthorized|forbidden/.test(message)) {
    return "auth";
  }
  return "unknown";
}

/**
 * 把 endpoint 脱敏成只含 origin 的文本：去掉用户名/密码、路径、查询串与片段，
 * 避免密钥被拼进 path/query；无法解析时返回固定占位符（绝不回显原值）。
 */
export function safeEndpointForLog(endpoint: unknown): string {
  if (typeof endpoint !== "string") {
    return "(unknown-endpoint)";
  }
  try {
    return new URL(endpoint).origin;
  } catch {
    return "(unparsed-endpoint)";
  }
}

/**
 * verifyThinking 结果的安全单行摘要（不含思考正文/usage/密钥）：
 * 只含 purpose 枚举、脱敏 model、延迟计数、脱敏 endpoint 与验证结论。
 */
export function formatThinkingVerifyLine(
  result: ThinkingVerificationResult,
): string {
  const diagnostics = result?.diagnostics;
  const record = (result ?? {}) as unknown as Record<string, unknown>;
  const purpose = pickEnum(
    (diagnostics as unknown as Record<string, unknown> | undefined)?.purpose,
    PURPOSES,
    "unknown",
  );
  const model = pickToken(record.model, 64) ?? "(unknown-model)";
  const latency = pickCount(record.latencyMs) ?? 0;
  return [
    "[thinking-verify]",
    `purpose=${purpose}`,
    `model=${model}`,
    `latencyMs=${latency}`,
    `endpoint=${safeEndpointForLog(record.endpoint)}`,
    `verdict=${classifyThinkingVerification(diagnostics)}`,
  ].join(" ");
}
