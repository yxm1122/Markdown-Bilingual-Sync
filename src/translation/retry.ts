/**
 * 重试等待工具：解析 Retry-After，并提供不占用网络槽位的可取消等待。
 * 不发请求、不读配置；服务器等待只会延长默认退避，不会缩短它。
 */
import { tError } from "../i18n/errors";

/** Node/浏览器 setTimeout 的最大安全单段等待，避免溢出后变成 1ms。 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DEFAULT_RETRY_DELAY_MS = 700;

/** Retry-After 的秒数或 HTTP-date → 非负毫秒；无效或不可安全表示时返回 undefined。 */
export function parseRetryAfterMs(
  value: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  const text = value?.trim();
  if (!text || !Number.isFinite(nowMs)) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const milliseconds = Math.ceil(Number(text) * 1_000);
    return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
  }
  // 数字形态但不合法的值（如负数/指数形式）不能被 Date.parse 当作年份。
  if (/^[+\-.\d]/.test(text)) return undefined;
  const deadline = Date.parse(text);
  if (!Number.isFinite(deadline)) return undefined;
  const milliseconds = Math.max(0, Math.ceil(deadline - nowMs));
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
}

/** 默认退避与服务端最小等待取较大值；非法默认值回退 700ms。 */
export function resolveRetryDelayMs(
  fallbackMs: number,
  retryAfterMs?: number,
): number {
  const fallback = Number.isFinite(fallbackMs)
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.ceil(fallbackMs)))
    : DEFAULT_RETRY_DELAY_MS;
  const server = retryAfterMs !== undefined && Number.isSafeInteger(retryAfterMs)
    ? Math.max(0, retryAfterMs)
    : 0;
  return Math.max(fallback, server);
}

/** 可取消的等待；超长等待分段计时，完成/取消均移除监听器与定时器。 */
export function waitForRetry(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error(tError("common.translationCancelled")));
  }
  const duration = Number.isFinite(milliseconds)
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.ceil(milliseconds)))
    : 0;
  if (duration === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let remaining = duration;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(tError("common.translationCancelled")));
    };
    const schedule = () => {
      if (settled) return;
      if (remaining === 0) {
        settled = true;
        cleanup();
        resolve();
        return;
      }
      const chunk = Math.min(remaining, MAX_TIMER_DELAY_MS);
      remaining -= chunk;
      timer = setTimeout(schedule, chunk);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    schedule();
  });
}
