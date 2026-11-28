/** 真实 Provider → OperationScheduler 的重试次数/取消/等待口径回归；全部使用 mock fetch。 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAITranslationProvider } from "../src/translation/openaiProvider";
import { GenericHttpTranslationProvider } from "../src/translation/genericHttpProvider";
import { OperationScheduler } from "../src/status/operationScheduler";
import { ConcurrencyLimiter, type RequestLimiter } from "../src/translation/concurrency";
import { TranslationTaskMonitor } from "../src/status/taskMonitor";
import type { TranslationProvider, TranslationRequest } from "../src/translation/types";

const schedulers: OperationScheduler[] = [];
afterEach(() => {
  for (const scheduler of schedulers.splice(0)) scheduler.dispose();
  vi.useRealTimers();
});

function request(): TranslationRequest {
  return { sourceLanguage: "en", targetLanguage: "zh-CN", glossary: [], items: [{ id: "a", text: "Hello world.", kind: "paragraph", headingPath: [] }] };
}

function provider(kind: "openai" | "http", fetchImpl: typeof fetch, limiter?: RequestLimiter): TranslationProvider {
  if (kind === "openai") {
    return new OpenAITranslationProvider({
      getConfig: () => ({ baseUrl: "https://audit.invalid/v1", model: "mock", apiKey: "placeholder", batchSize: 12, timeoutMs: 10_000 }),
      fetchImpl,
      limiter,
    });
  }
  return new GenericHttpTranslationProvider({
    getConfig: () => ({ endpoint: "https://audit.invalid/translate", method: "POST", headersTemplate: "{}", bodyTemplate: JSON.stringify({ q: "{{text}}" }), responseType: "json", responsePath: "translation", apiKey: "placeholder", timeoutMs: 10_000 }),
    fetchImpl,
  });
}

function success(kind: "openai" | "http"): Response {
  const content = kind === "openai"
    ? { choices: [{ message: { role: "assistant", content: JSON.stringify([{ id: "a", text: "你好世界。" }]) } }] }
    : { translation: "你好世界。" };
  return new Response(JSON.stringify(content));
}

function setup(p: TranslationProvider) {
  const monitor = new TranslationTaskMonitor();
  const lines: string[] = [];
  const scheduler = new OperationScheduler(monitor, () => 1, line => lines.push(line));
  schedulers.push(scheduler);
  const job = scheduler.enqueue({
    label: "mock-retry-task",
    operation: "sync",
    run: async ({ signal, recordRetry }) => {
      await p.translate({ ...request(), onRetry: info => recordRetry(info) }, signal);
    },
  });
  return { monitor, lines, scheduler, job };
}

for (const kind of ["openai", "http"] as const) {
  describe(kind + " retry task lifecycle", () => {
    it("does not count a retry cancelled during backoff", async () => {
      vi.useFakeTimers();
      let calls = 0;
      const p = provider(kind, (async () => {
        calls++;
        return new Response("{}", { status: 503 });
      }) as typeof fetch);
      const { monitor, lines, scheduler, job } = setup(p);
      await vi.advanceTimersByTimeAsync(100);
      expect(calls).toBe(1);
      expect(monitor.getTask(job.taskId)?.retries ?? 0).toBe(0);
      scheduler.cancelTask(job.taskId);
      expect((await job.done).status).toBe("cancelled");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toBe(1);
      expect(monitor.getTask(job.taskId)?.retries ?? 0).toBe(0);
      expect(lines.filter(line => line.includes(" retry="))).toHaveLength(0);
      expect(lines.filter(line => line.includes(" end "))).toHaveLength(1);
      expect(lines.find(line => line.includes(" end "))).toContain("retries=0");
    });

    it("counts one actual dispatch after the server's Retry-After minimum", async () => {
      vi.useFakeTimers();
      let calls = 0;
      const p = provider(kind, (async () => {
        calls++;
        return calls === 1
          ? new Response("{}", { status: 429, headers: { "Retry-After": "2" } })
          : success(kind);
      }) as typeof fetch);
      const { monitor, lines, job } = setup(p);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(calls).toBe(1);
      expect(monitor.getTask(job.taskId)?.retries ?? 0).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect((await job.done).status).toBe("success");
      expect(calls).toBe(2);
      expect(monitor.getTask(job.taskId)?.retries).toBe(1);
      const retries = lines.filter(line => line.includes(" retry="));
      expect(retries).toHaveLength(1);
      expect(retries[0]).toContain("retry=1 attempt=2");
      expect(retries[0]).toContain("status=429");
      expect(retries[0]).toContain("delay=2.0s");
      expect(lines.find(line => line.includes(" end "))).toContain("retries=1");
    });

    it("keeps a dispatched retry counted even when it is later cancelled", async () => {
      vi.useFakeTimers();
      let calls = 0;
      const p = provider(kind, (async (_input, init) => {
        calls++;
        if (calls === 1) return new Response("{}", { status: 503 });
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch);
      const { monitor, lines, scheduler, job } = setup(p);
      await vi.advanceTimersByTimeAsync(701);
      expect(calls).toBe(2);
      expect(monitor.getTask(job.taskId)?.retries).toBe(1);
      scheduler.cancelTask(job.taskId);
      expect((await job.done).status).toBe("cancelled");
      expect(lines.filter(line => line.includes(" retry="))).toHaveLength(1);
      expect(lines.find(line => line.includes(" end "))).toContain("retries=1");
    });
  });
}

describe("OpenAI per-attempt limiter ownership", () => {
  it("tests the connection under a real single-slot limiter without nesting", async () => {
    vi.useFakeTimers();
    const limiter = new ConcurrencyLimiter(() => 1);
    let calls = 0;
    const p = provider("openai", (async (_input, init) => {
      calls++;
      const body = JSON.parse(String(init?.body));
      const data = JSON.parse(body.messages[1].content);
      const content = JSON.stringify(data.items.map((entry: { id: string }) => ({ id: entry.id, text: "你好，连接成功。" })));
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
    }) as typeof fetch, limiter);
    const pending = p.testConnection!("en", "zh-CN");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await expect(pending).resolves.toMatchObject({ sample: "你好，连接成功。" });
    expect(limiter.activeCount).toBe(0);
    expect(limiter.waitingCount).toBe(0);
  });

  it("releases the network slot while waiting for Retry-After", async () => {
    vi.useFakeTimers();
    const limiter = new ConcurrencyLimiter(() => 1);
    let calls = 0;
    const p = provider("openai", (async () => {
      calls++;
      return calls === 1 ? new Response("{}", { status: 429, headers: { "Retry-After": "2" } }) : success("openai");
    }) as typeof fetch, limiter);
    const { job } = setup(p);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    expect(limiter.activeCount).toBe(0);
    let otherRan = false;
    await limiter.run(async () => { otherRan = true; });
    expect(otherRan).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect((await job.done).status).toBe("success");
    expect(calls).toBe(2);
    expect(limiter.activeCount).toBe(0);
    expect(limiter.waitingCount).toBe(0);
  });
});
