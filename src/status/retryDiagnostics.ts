/**
 * 重试诊断与任务日志（status/retryDiagnostics）。
 *
 * 职责：把 TranslationRetryInfo 与任务生命周期事件格式化成输出通道的一行文本，
 * 并提供统一的脱敏/截断工具；OperationScheduler 用这些纯函数写日志。
 *
 * 关键不变量：
 * - 纯函数：不做 I/O、不读取配置、不依赖 VS Code API；
 * - 日志行只含任务 id/标签/操作、重试序号、物理 attempt、原因分类、状态码、
 *   等待时间、批次/块数量与已脱敏摘要；
 * - 不写入提示词、源文/译文正文、完整响应体、请求头或密钥；
 * - 所有外部文本先脱敏再截断，避免日志泄露与刷屏；格式化本身不抛错。
 */
import type { TranslationRetryInfo } from "../translation/types";

/** 单条日志字段的最大长度；超出截断并加省略号。 */
export const MAX_LOG_TEXT = 240;

/** 任务日志的公共标识字段。 */
export interface TaskLogIdentity {
  taskId: number;
  /** 展示标签，通常是工作区相对路径。 */
  label: string;
  /** 操作类型（sync/retranslate/review 等）；旧调用方可能没有。 */
  operation?: string;
}

/** 任务生命周期日志：queued → start → end（成功/失败/取消）。 */
export interface TaskLifecycleLog extends TaskLogIdentity {
  event: "queued" | "start" | "end";
  /** end 事件的终态；queued/start 忽略。 */
  status?: string;
  /** end 事件从启动到结束的毫秒数；排队取消时没有该值。 */
  elapsedMs?: number;
  /** 结束时的累计自动重试次数。 */
  retries?: number;
  /** 失败/部分失败的已脱敏原因；成功与取消通常为空。 */
  error?: string;
}

/** 一次自动重试日志。retryIndex 是累计第几次重试，attempt 是物理尝试序号。 */
export interface RetryLog extends TaskLogIdentity {
  /** 累计重试序号（1 基）；首次请求不算重试。 */
  retryIndex: number;
  info: TranslationRetryInfo;
}

/** 旧式按次数上报（无具体原因）的日志。 */
export interface RetryCountLog extends TaskLogIdentity {
  /** 累计重试序号（1 基）。 */
  retryIndex: number;
  /** 本次上报增加的重试次数。 */
  count: number;
}

const REDACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***"],
  [/\bsk-[A-Za-z0-9_-]{6,}\b/g, "sk-***"],
  [
    /((?:api[_-]?key|authorization|token)["'\s:=]+)(?!bearer\s+\*\*\*)[^\s"',}]+/gi,
    "$1***",
  ],
];

/**
 * 折叠空白、遮盖密钥形态并按长度截断。
 * 纯函数且幂等：已脱敏文本再次调用不会继续变形（除长度截断外）。
 */
export function sanitizeLogText(
  value: unknown,
  maxLength = MAX_LOG_TEXT,
): string {
  if (value === undefined || value === null) {
    return "";
  }
  let text = String(value).replace(/\s+/g, " ").trim();
  for (const [pattern, replacement] of REDACTIONS) {
    text = text.replace(pattern, replacement);
  }
  if (maxLength <= 0) {
    return "…";
  }
  return text.length > maxLength
    ? `${text.slice(0, Math.max(0, maxLength - 1))}…`
    : text;
}

/** 本地时间 HH:MM:SS.mmm；纯函数。 */
export function formatLogTime(date = new Date()): string {
  const pad = (value: number, length = 2): string =>
    String(value).padStart(length, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(
    date.getSeconds(),
  )}.${pad(date.getMilliseconds(), 3)}`;
}

/** 毫秒 → 紧凑时长（480ms / 12.6s / 2m5s）；非有限值按 0 处理。纯函数。 */
export function formatDuration(milliseconds: number): string {
  const ms = Number.isFinite(milliseconds)
    ? Math.max(0, Math.round(milliseconds))
    : 0;
  if (ms < 1_000) {
    return `${ms}ms`;
  }
  if (ms < 60_000) {
    return `${(ms / 1_000).toFixed(1)}s`;
  }
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1_000);
  return `${minutes}m${seconds}s`;
}

/** task #id [operation] label；各字段先脱敏。纯函数。 */
function formatIdentity(identity: TaskLogIdentity): string {
  const operation = identity.operation
    ? ` [${sanitizeLogText(identity.operation, 40)}]`
    : "";
  return `task #${identity.taskId}${operation} ${sanitizeLogText(
    identity.label,
    120,
  )}`;
}

/**
 * 组装一次重试的诊断摘要：原因分类 + 具体脱敏原因 + 状态/等待/批次/块数量。
 * 不输出块 id 列表，只给数量。纯函数。
 */
export function describeRetry(info: TranslationRetryInfo): string {
  const parts: string[] = [];
  const reasons = (info.reasons ?? [])
    .map((reason) => sanitizeLogText(reason, 40))
    .filter(Boolean);
  parts.push(`reason=${reasons.length > 0 ? reasons.join("+") : "unknown"}`);
  const detail = sanitizeLogText(info.detail, 200);
  if (detail) {
    parts.push(`detail=${detail}`);
  }
  if (info.status !== undefined) {
    parts.push(`status=${info.status}`);
  }
  if (info.delayMs !== undefined) {
    parts.push(`delay=${formatDuration(info.delayMs)}`);
  }
  if (info.batchSize !== undefined) {
    parts.push(`batch=${info.batchSize}`);
  }
  if (info.itemIds !== undefined) {
    parts.push(`items=${info.itemIds.length}`);
  }
  return parts.join(" ");
}

/** 一条重试日志：时间、任务、累计第几次重试、物理 attempt、具体原因。 */
export function formatRetryLogLine(entry: RetryLog, date = new Date()): string {
  return `[${formatLogTime(date)}] ${formatIdentity(entry)} retry=${
    entry.retryIndex
  } attempt=${entry.info.attempt} ${describeRetry(entry.info)}`;
}

/** 旧式按次数上报的重试日志：没有 attempt 与具体原因，明确标注 legacy-count。 */
export function formatRetryCountLogLine(
  entry: RetryCountLog,
  date = new Date(),
): string {
  return `[${formatLogTime(date)}] ${formatIdentity(entry)} retry=${
    entry.retryIndex
  } count=${entry.count} reason=legacy-count`;
}

/**
 * 一条任务生命周期日志：queued/start 只有标识；
 * end 追加终态、elapsed、累计重试次数与已脱敏原因。
 */
export function formatTaskLogLine(
  entry: TaskLifecycleLog,
  date = new Date(),
): string {
  const head = `[${formatLogTime(date)}] ${formatIdentity(entry)} ${entry.event}`;
  if (entry.event !== "end") {
    return head;
  }
  const parts: string[] = [`status=${entry.status ?? "unknown"}`];
  if (entry.elapsedMs !== undefined) {
    parts.push(`elapsed=${formatDuration(entry.elapsedMs)}`);
  }
  // end 始终输出累计重试次数（含 0），让用户明确知道没有发生重试。
  parts.push(`retries=${entry.retries ?? 0}`);
  const error = sanitizeLogText(entry.error, 200);
  if (error) {
    parts.push(`error=${error}`);
  }
  return `${head} ${parts.join(" ")}`;
}
