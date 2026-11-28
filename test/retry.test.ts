import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_TIMER_DELAY_MS, parseRetryAfterMs, resolveRetryDelayMs, waitForRetry } from "../src/translation/retry";

afterEach(() => vi.useRealTimers());

describe("retry timing helpers", () => {
  it("reads seconds, fractions, and zero without shortening default backoff", () => {
    expect(parseRetryAfterMs("2")).toBe(2_000);
    expect(parseRetryAfterMs(" 0.125 ")).toBe(125);
    expect(parseRetryAfterMs("0")).toBe(0);
    expect(resolveRetryDelayMs(700, 2_000)).toBe(2_000);
    expect(resolveRetryDelayMs(700, 0)).toBe(700);
  });

  it("reads HTTP-date relative to receipt time and handles an expired date", () => {
    const now = Date.UTC(2026, 10, 28, 5, 30, 0);
    expect(parseRetryAfterMs(new Date(now + 5_000).toUTCString(), now)).toBe(5_000);
    expect(parseRetryAfterMs(new Date(now - 5_000).toUTCString(), now)).toBe(0);
    expect(resolveRetryDelayMs(700, parseRetryAfterMs(new Date(now - 5_000).toUTCString(), now))).toBe(700);
  });

  it("rejects invalid and unsafe header values and normalizes the fallback", () => {
    for (const value of [undefined, null, "", "not a date", "-1", "+1", "1e3", "Infinity", "9999999999999999999999999"]) {
      expect(parseRetryAfterMs(value)).toBeUndefined();
    }
    expect(resolveRetryDelayMs(700, undefined)).toBe(700);
    expect(resolveRetryDelayMs(Number.NaN, 2_000)).toBe(2_000);
    expect(resolveRetryDelayMs(-1)).toBe(0);
  });

  it("waits the full duration and removes timer and abort listener", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    let finished = false;
    const pending = waitForRetry(2_000, controller.signal).then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(finished).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    controller.abort();
  });

  it("cancels an active wait and clears all timers", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const rejection = expect(waitForRetry(2_000, controller.signal)).rejects.toThrow(/取消/);
    await vi.advanceTimersByTimeAsync(700);
    controller.abort();
    await rejection;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects an already cancelled signal even for a zero wait", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(waitForRetry(0, controller.signal)).rejects.toThrow(/取消/);
  });

  it("segments a long Retry-After instead of overflowing setTimeout", async () => {
    vi.useFakeTimers();
    let finished = false;
    const pending = waitForRetry(MAX_TIMER_DELAY_MS + 10).then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS);
    expect(finished).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(10);
    await pending;
    expect(finished).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
