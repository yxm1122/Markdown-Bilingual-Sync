/** 测试：重试与任务日志的格式化、脱敏、截断与计数展示。 */
import { describe, expect, it } from "vitest";
import {
  describeRetry,
  formatDuration,
  formatLogTime,
  formatRetryCountLogLine,
  formatRetryLogLine,
  formatTaskLogLine,
  sanitizeLogText,
} from "../src/status/retryDiagnostics";

const DATE = new Date(2026, 0, 2, 3, 4, 5, 6);

describe("retryDiagnostics", () => {
  it("formats a retry line with retry index, physical attempt and safe metadata", () => {
    const line = formatRetryLogLine(
      {
        taskId: 7,
        label: "docs/a.md",
        operation: "sync",
        retryIndex: 2,
        info: {
          reasons: ["http"],
          attempt: 3,
          batchSize: 5,
          itemIds: ["a", "b", "c"],
          delayMs: 1_500,
          status: 429,
          detail: "HTTP 429 rate limit",
        },
      },
      DATE,
    );

    expect(line).toContain("[03:04:05.006] task #7 [sync] docs/a.md");
    expect(line).toContain("retry=2 attempt=3");
    expect(line).toContain("reason=http");
    expect(line).toContain("detail=HTTP 429 rate limit");
    expect(line).toContain("status=429");
    expect(line).toContain("delay=1.5s");
    expect(line).toContain("batch=5");
    expect(line).toContain("items=3");
    expect(line).not.toContain("a, b, c");
  });

  it("describes retry reasons with sanitized detail and no secret", () => {
    expect(describeRetry({ reasons: [], attempt: 2 })).toBe(
      "reason=unknown",
    );
    expect(
      describeRetry({
        reasons: ["validation"],
        attempt: 2,
        detail: "missing 2 block(s)",
      }),
    ).toBe("reason=validation detail=missing 2 block(s)");

    const secretDetail = describeRetry({
      reasons: ["http"],
      attempt: 2,
      detail: "Bearer abc.def for key sk-abcdefghij",
    });
    expect(secretDetail).not.toContain("abc.def");
    expect(secretDetail).not.toContain("abcdefghij");
  });

  it("sanitizes credentials, collapses whitespace and truncates", () => {
    const text = sanitizeLogText(
      "Bearer abc.def  sk-abcdefghij apiKey=secret-123 token: tok-9",
      400,
    );
    expect(text).toContain("Bearer ***");
    expect(text).not.toContain("abc.def");
    expect(text).not.toContain("abcdefghij");
    expect(text).not.toContain("secret-123");
    expect(text).not.toContain("tok-9");

    expect(sanitizeLogText("a\n b   c")).toBe("a b c");
    expect(sanitizeLogText("x".repeat(20), 10)).toBe("xxxxxxxxx…");
    expect(sanitizeLogText("abc", 0)).toBe("…");
    expect(sanitizeLogText(undefined)).toBe("");
  });

  it("formats queued/start/end task lines and always shows retries", () => {
    expect(
      formatTaskLogLine(
        {
          taskId: 1,
          label: "a.md",
          operation: "sync",
          event: "queued",
        },
        DATE,
      ),
    ).toBe("[03:04:05.006] task #1 [sync] a.md queued");

    expect(
      formatTaskLogLine(
        { taskId: 1, label: "a.md", operation: "sync", event: "start" },
        DATE,
      ),
    ).toBe("[03:04:05.006] task #1 [sync] a.md start");

    expect(
      formatTaskLogLine(
        {
          taskId: 1,
          label: "a.md",
          operation: "sync",
          event: "end",
          status: "success",
          elapsedMs: 12_600,
          retries: 0,
        },
        DATE,
      ),
    ).toBe(
      "[03:04:05.006] task #1 [sync] a.md end status=success elapsed=12.6s retries=0",
    );

    const failed = formatTaskLogLine(
      {
        taskId: 2,
        label: "b.md",
        event: "end",
        status: "failed",
        elapsedMs: 480,
        retries: 3,
        error: "Bearer abc.def sk-abcdefghij",
      },
      DATE,
    );
    expect(failed).toContain("retries=3");
    expect(failed).toContain("elapsed=480ms");
    expect(failed).not.toContain("abc.def");
    expect(failed).not.toContain("abcdefghij");
  });

  it("formats the legacy retry count line", () => {
    expect(
      formatRetryCountLogLine(
        { taskId: 3, label: "c.md", operation: "review", retryIndex: 2, count: 2 },
        DATE,
      ),
    ).toBe("[03:04:05.006] task #3 [review] c.md retry=2 count=2 reason=legacy-count");
  });

  it("formats durations at boundaries", () => {
    expect(formatDuration(0)).toBe("0ms");
    expect(formatDuration(999)).toBe("999ms");
    expect(formatDuration(1_000)).toBe("1.0s");
    expect(formatDuration(12_500)).toBe("12.5s");
    expect(formatDuration(60_000)).toBe("1m0s");
    expect(formatDuration(285_000)).toBe("4m45s");
    expect(formatDuration(Number.NaN)).toBe("0ms");
  });

  it("formats local time with milliseconds", () => {
    expect(formatLogTime(DATE)).toBe("03:04:05.006");
  });
});
