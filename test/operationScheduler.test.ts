/** 测试：操作调度器的同文件串行、跨文件并行、排队与取消语义。 */
import { describe, expect, it, vi } from "vitest";
import { OperationScheduler } from "../src/status/operationScheduler";
import { TranslationTaskMonitor } from "../src/status/taskMonitor";
import type { TranslationRetryInfo } from "../src/translation/types";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });
  return { promise, resolve, reject };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function file(name: string) {
  return {
    toString: () => `file:///${name}`,
    fsPath: `/${name}`,
  } as never;
}

describe("OperationScheduler", () => {
  it("runs one task per file and lets other files use free slots", async () => {
    const monitor = new TranslationTaskMonitor();
    const scheduler = new OperationScheduler(monitor, () => 2);
    const started: string[] = [];
    const first = deferred();
    const second = deferred();
    const other = deferred();

    const a1 = scheduler.enqueue({
      label: "a1",
      operation: "sync",
      uri: file("a.md"),
      run: async () => {
        started.push("a1");
        await first.promise;
      },
    });
    const a2 = scheduler.enqueue({
      label: "a2",
      operation: "retranslate",
      uri: file("a.md"),
      run: async () => {
        started.push("a2");
        await second.promise;
      },
    });
    const b1 = scheduler.enqueue({
      label: "b1",
      operation: "sync",
      uri: file("b.md"),
      run: async () => {
        started.push("b1");
        await other.promise;
      },
    });

    await tick();
    expect(started).toEqual(["a1", "b1"]);
    expect(monitor.getTask(a1.taskId)?.status).toBe("running");
    expect(monitor.getTask(a2.taskId)?.status).toBe("queued");
    expect(monitor.getTask(b1.taskId)?.status).toBe("running");

    first.resolve();
    await a1.done;
    await tick();
    expect(started).toEqual(["a1", "b1", "a2"]);

    second.resolve();
    other.resolve();
    await Promise.all([a2.done, b1.done]);
    expect(monitor.snapshot().activeCount).toBe(0);
    scheduler.dispose();
  });

  it("cancels a queued task without running it", async () => {
    const monitor = new TranslationTaskMonitor();
    const scheduler = new OperationScheduler(monitor, () => 1);
    const first = deferred();
    const runQueued = vi.fn(async () => undefined);

    const running = scheduler.enqueue({
      label: "running",
      operation: "sync",
      uri: file("a.md"),
      run: async () => {
        await first.promise;
      },
    });
    const queued = scheduler.enqueue({
      label: "queued",
      operation: "review",
      uri: file("a.md"),
      run: runQueued,
    });

    await tick();
    scheduler.cancelTask(queued.taskId);
    const settlement = await queued.done;
    expect(settlement.status).toBe("cancelled");
    expect(runQueued).not.toHaveBeenCalled();
    expect(monitor.getTask(queued.taskId)?.status).toBe("cancelled");

    first.resolve();
    await running.done;
    scheduler.dispose();
  });

  it("aborts a running task and settles it as cancelled", async () => {
    const monitor = new TranslationTaskMonitor();
    const scheduler = new OperationScheduler(monitor, () => 1);
    const started = deferred();
    const job = scheduler.enqueue({
      label: "running",
      operation: "summary",
      uri: file("a.md"),
      run: ({ signal }) =>
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
          started.resolve();
        }),
    });

    await started.promise;
    scheduler.cancelTask(job.taskId);
    const settlement = await job.done;
    expect(settlement.status).toBe("cancelled");
    expect(monitor.getTask(job.taskId)?.status).toBe("cancelled");
    scheduler.dispose();
  });

  it("records failures in the monitor", async () => {
    const monitor = new TranslationTaskMonitor();
    const scheduler = new OperationScheduler(monitor, () => 1);
    const job = scheduler.enqueue({
      label: "failed",
      operation: "backtranslate",
      uri: file("a.md"),
      run: async () => {
        throw new Error("boom");
      },
    });

    const settlement = await job.done;
    expect(settlement.status).toBe("failed");
    expect(settlement.error).toBe("boom");
    expect(monitor.getTask(job.taskId)?.error).toBe("boom");
    scheduler.dispose();
  });

  it("carries task target metadata", async () => {
    const monitor = new TranslationTaskMonitor();
    const scheduler = new OperationScheduler(monitor, () => 1);
    const job = scheduler.enqueue({
      label: "target",
      operation: "review",
      uri: file("a.md"),
      target: { scope: "block", blockKey: "3" },
      run: async () => undefined,
    });

    await job.done;
    expect(monitor.getTask(job.taskId)).toMatchObject({
      scope: "block",
      blockKey: "3",
    });
    scheduler.dispose();
  });

  it("records retry counts on the task", async () => {
    const monitor = new TranslationTaskMonitor();
    const scheduler = new OperationScheduler(monitor, () => 1);
    const job = scheduler.enqueue({
      label: "retry",
      operation: "retranslate",
      uri: file("a.md"),
      run: async ({ recordRetry }) => {
        recordRetry();
        recordRetry(2);
      },
    });

    await job.done;
    expect(monitor.getTask(job.taskId)?.retries).toBe(3);
    scheduler.dispose();
  });

  it("cancels queued and running tasks on dispose", async () => {
    const monitor = new TranslationTaskMonitor();
    const scheduler = new OperationScheduler(monitor, () => 1);
    const first = deferred();
    const running = scheduler.enqueue({
      label: "running",
      operation: "sync",
      uri: file("a.md"),
      run: async () => {
        await first.promise;
      },
    });
    const queuedRun = vi.fn(async () => undefined);
    const queued = scheduler.enqueue({
      label: "queued",
      operation: "sync",
      uri: file("a.md"),
      run: queuedRun,
    });

    await tick();
    scheduler.dispose();
    expect((await running.done).status).toBe("cancelled");
    expect((await queued.done).status).toBe("cancelled");
    expect(queuedRun).not.toHaveBeenCalled();
    expect(monitor.getTask(running.taskId)?.status).toBe("cancelled");
    expect(monitor.getTask(queued.taskId)?.status).toBe("cancelled");
  });

  it("writes queued/start/end lines with cumulative retries and elapsed", async () => {
    const monitor = new TranslationTaskMonitor();
    const lines: string[] = [];
    const scheduler = new OperationScheduler(monitor, () => 1, (line) =>
      lines.push(line),
    );
    const retryInfo: TranslationRetryInfo = {
      reasons: ["http"],
      attempt: 2,
      batchSize: 3,
      itemIds: ["a", "b"],
      delayMs: 700,
      status: 429,
      detail: "HTTP 429 rate limit",
    };
    const job = scheduler.enqueue({
      label: "a.md",
      operation: "sync",
      uri: file("a.md"),
      run: async ({ recordRetry }) => {
        recordRetry(retryInfo);
        recordRetry();
        recordRetry(2);
        return { status: "success" };
      },
    });

    expect((await job.done).status).toBe("success");

    expect(lines).toHaveLength(6);
    expect(lines[0]?.startsWith("[")).toBe(true);
    expect(lines[0]).toContain("task #");
    expect(lines[0]).toContain(" [sync] a.md queued");
    expect(lines[1]).toContain(" [sync] a.md start");
    const retryLine = lines[2];
    expect(retryLine).toContain("retry=1 attempt=2");
    expect(retryLine).toContain("reason=http");
    expect(retryLine).toContain("detail=HTTP 429 rate limit");
    expect(retryLine).toContain("status=429");
    expect(retryLine).toContain("delay=700ms");
    expect(retryLine).toContain("batch=3");
    expect(retryLine).toContain("items=2");
    expect(lines[3]).toContain("retry=2 count=1 reason=legacy-count");
    expect(lines[4]).toContain("retry=4 count=2 reason=legacy-count");

    const end = lines[5];
    expect(end).toContain(" end ");
    expect(end).toContain("status=success");
    expect(end).toContain("retries=4");
    expect(end).toContain("elapsed=");
    expect(end).not.toContain("elapsed=undefined");
    scheduler.dispose();
  });

  it("always reports retries=0 on the end line when nothing was retried", async () => {
    const monitor = new TranslationTaskMonitor();
    const lines: string[] = [];
    const scheduler = new OperationScheduler(monitor, () => 1, (line) =>
      lines.push(line),
    );
    const job = scheduler.enqueue({
      label: "b.md",
      operation: "retranslate",
      uri: file("b.md"),
      run: async () => ({ status: "partial", error: "1 block failed" }),
    });

    expect((await job.done).status).toBe("partial");
    const end = lines.find((line) => line.includes(" end "));
    expect(end).toBeDefined();
    expect(end).toContain("status=partial");
    expect(end).toContain("retries=0");
    expect(end).toContain("error=1 block failed");
    expect(lines.filter((line) => line.includes(" end "))).toHaveLength(1);
    scheduler.dispose();
  });

  it("keeps translations working when the log callback throws", async () => {
    const monitor = new TranslationTaskMonitor();
    const scheduler = new OperationScheduler(monitor, () => 1, () => {
      throw new Error("log sink broken");
    });
    const job = scheduler.enqueue({
      label: "c.md",
      operation: "review",
      uri: file("c.md"),
      run: async ({ recordRetry }) => {
        recordRetry({
          reasons: ["validation"],
          attempt: 2,
          itemIds: ["c1"],
          detail: "missing 1 block(s)",
        });
      },
    });

    expect((await job.done).status).toBe("success");
    expect(monitor.getTask(job.taskId)?.retries).toBe(1);
    scheduler.dispose();
  });

  it("logs a single sanitized end line for a cancelled running task", async () => {
    const monitor = new TranslationTaskMonitor();
    const lines: string[] = [];
    const scheduler = new OperationScheduler(monitor, () => 1, (line) =>
      lines.push(line),
    );
    const started = deferred();
    const job = scheduler.enqueue({
      label: "d.md",
      operation: "summary",
      uri: file("d.md"),
      run: ({ signal }) =>
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new Error("aborted with sk-secret-123 Bearer token-abc"));
          });
          started.resolve();
        }),
    });

    await started.promise;
    scheduler.cancelTask(job.taskId);
    expect((await job.done).status).toBe("cancelled");

    const ends = lines.filter((line) => line.includes(" end "));
    expect(ends).toHaveLength(1);
    expect(ends[0]).toContain("status=cancelled");
    expect(ends[0]).toContain("retries=0");
    expect(ends[0]).not.toContain("sk-secret-123");
    expect(ends[0]).not.toContain("token-abc");
    scheduler.dispose();
  });

  it("logs a failed end line with a redacted error", async () => {
    const monitor = new TranslationTaskMonitor();
    const lines: string[] = [];
    const scheduler = new OperationScheduler(monitor, () => 1, (line) =>
      lines.push(line),
    );
    const job = scheduler.enqueue({
      label: "f.md",
      operation: "backtranslate",
      uri: file("f.md"),
      run: async () => {
        throw new Error("boom with Bearer token-abc sk-secret-123");
      },
    });

    expect((await job.done).status).toBe("failed");
    const end = lines.find((line) => line.includes(" end "));
    expect(end).toBeDefined();
    expect(end).toContain("status=failed");
    expect(end).toContain("retries=0");
    expect(end).toContain("error=boom");
    expect(end).not.toContain("sk-secret-123");
    expect(end).not.toContain("token-abc");
    scheduler.dispose();
  });

  it("logs a cancelled end line for a queued task", async () => {
    const monitor = new TranslationTaskMonitor();
    const lines: string[] = [];
    const scheduler = new OperationScheduler(monitor, () => 1, (line) =>
      lines.push(line),
    );
    const first = deferred();
    const running = scheduler.enqueue({
      label: "e.md",
      operation: "sync",
      uri: file("e.md"),
      run: async () => {
        await first.promise;
      },
    });
    const queued = scheduler.enqueue({
      label: "e2.md",
      operation: "sync",
      uri: file("e.md"),
      run: async () => undefined,
    });

    await tick();
    scheduler.cancelTask(queued.taskId);
    expect((await queued.done).status).toBe("cancelled");

    const queuedEnd = lines.find((line) => line.includes("e2.md end"));
    expect(queuedEnd).toBeDefined();
    expect(queuedEnd).toContain("status=cancelled");
    expect(queuedEnd).toContain("retries=0");
    first.resolve();
    await running.done;
    scheduler.dispose();
  });
});
