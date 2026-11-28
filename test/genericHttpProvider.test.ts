/** 测试：通用 HTTP Provider 的模板、脱敏与错误处理。 */
import { describe, expect, it, vi } from "vitest";
import {
  GenericHttpTranslationProvider,
  type GenericHttpProviderConfig,
} from "../src/translation/genericHttpProvider";
import type {
  TranslationItem,
  TranslationRequest,
  TranslationRetryInfo,
} from "../src/translation/types";
import {
  ConcurrencyLimiter,
  type RequestLimiter,
} from "../src/translation/concurrency";
import { MAX_TIMER_DELAY_MS } from "../src/translation/retry";

const BASE_CONFIG: GenericHttpProviderConfig = {
  endpoint: "https://api.example.com/translate",
  method: "POST",
  headersTemplate: JSON.stringify({
    "Content-Type": "application/json",
    Authorization: "Bearer {{apiKey}}",
  }),
  bodyTemplate: JSON.stringify({
    q: "{{text}}",
    source: "{{sourceLanguage}}",
    target: "{{targetLanguage}}",
  }),
  responseType: "json",
  responsePath: "translation",
  apiKey: "secret-key-123",
  timeoutMs: 10_000,
};

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function item(id: string, text: string): TranslationItem {
  return { id, text, kind: "paragraph", headingPath: ["Intro"] };
}

function request(items: TranslationItem[]): TranslationRequest {
  return {
    sourceLanguage: "en",
    targetLanguage: "zh-CN",
    items,
    glossary: [],
  };
}

function jsonResponse(
  value: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function createProvider(
  handler: (url: string, init?: RequestInit) => Promise<Response>,
  overrides: Partial<GenericHttpProviderConfig> = {},
  retryDelayMs = 0,
  limiter?: RequestLimiter,
) {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const text = String(url);
    calls.push({ url: text, init });
    return handler(text, init);
  }) as typeof fetch;
  const provider = new GenericHttpTranslationProvider({
    getConfig: () => ({ ...BASE_CONFIG, ...overrides }),
    fetchImpl,
    retryDelayMs,
    limiter,
  });
  return { provider, calls };
}

describe("GenericHttpTranslationProvider", () => {
  it("renders headers and a JSON body template and reads the response path", async () => {
    const { provider, calls } = createProvider(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      return jsonResponse({ translation: `译文：${body.q}` });
    });
    const sourceText = 'Line "one"\nLine two';
    const progress: Array<[number, number]> = [];

    const results = await provider.translate(
      request([item("a", sourceText)]),
      undefined,
      (completed, total) => progress.push([completed, total]),
    );

    expect(results).toEqual([{ id: "a", text: `译文：${sourceText}` }]);
    expect(progress).toEqual([[1, 1]]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.example.com/translate");
    expect(calls[0].init?.method).toBe("POST");
    expect(calls[0].init?.headers).toMatchObject({
      "Content-Type": "application/json",
      Authorization: "Bearer secret-key-123",
    });
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body).toEqual({
      q: sourceText,
      source: "en",
      target: "zh-CN",
    });
  });

  it("passes reference and summary template variables", async () => {
    const { provider, calls } = createProvider(
      async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        return jsonResponse({ translation: `译：${body.q}` });
      },
      {
        bodyTemplate: JSON.stringify({
          q: "{{text}}",
          reference: "{{referenceText}}",
          role: "{{referenceRole}}",
          summary: "{{summary}}",
        }),
      },
    );
    const sourceItem = {
      ...item("a", "Hello."),
      reference: {
        text: "旧译文",
        role: "previous-target" as const,
      },
    };
    await provider.translate({
      ...request([sourceItem]),
      summary: "全文摘要",
    });

    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      q: "Hello.",
      reference: "旧译文",
      role: "previous-target",
      summary: "全文摘要",
    });
  });

  it("sends one request per item and reports progress", async () => {
    const { provider, calls } = createProvider(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      return jsonResponse({ translation: `译：${body.q}` });
    });
    const progress: Array<[number, number]> = [];
    const chunks: string[][] = [];

    const results = await provider.translate(
      request([item("a", "First paragraph."), item("b", "Second paragraph.")]),
      undefined,
      (completed, total) => progress.push([completed, total]),
      (items) => {
        chunks.push(items.map((entry) => entry.id));
      },
    );

    expect(results.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(calls).toHaveLength(2);
    expect(chunks).toEqual([["a"], ["b"]]);
    expect(progress).toEqual([
      [1, 2],
      [2, 2],
    ]);
  });

  it("supports nested response paths and plain-text responses", async () => {
    const nested = createProvider(
      async () => jsonResponse({ data: { translations: [{ text: "嵌套译文" }] } }),
      { responsePath: "data.translations.0.text" },
    );
    await expect(
      nested.provider.translate(request([item("a", "Hello.")])),
    ).resolves.toEqual([{ id: "a", text: "嵌套译文" }]);

    const plain = createProvider(async () => new Response("纯文本译文"), {
      responseType: "text",
    });
    await expect(
      plain.provider.translate(request([item("a", "Hello.")])),
    ).resolves.toEqual([{ id: "a", text: "纯文本译文" }]);
  });

  it("runs per-item requests concurrently under the shared limiter", async () => {
    const limiter = new ConcurrencyLimiter(() => 2);
    let active = 0;
    let maximum = 0;
    const { provider, calls } = createProvider(
      async (_url, init) => {
        active += 1;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        const body = JSON.parse(String(init?.body));
        return jsonResponse({ translation: `译:${body.q}` });
      },
      {},
      0,
      limiter,
    );
    const items = Array.from({ length: 4 }, (_, index) =>
      item(String(index), `text ${index}`),
    );

    const results = await provider.translate(request(items));

    expect(calls).toHaveLength(4);
    expect(maximum).toBe(2);
    expect(results.map((entry) => entry.id).sort()).toEqual([
      "0",
      "1",
      "2",
      "3",
    ]);
  });

  it("can omit the API key when no template references it", async () => {
    const { provider } = createProvider(
      async () => jsonResponse({ translation: "无密钥译文" }),
      {
        apiKey: "",
        headersTemplate: "{}",
        bodyTemplate: JSON.stringify({ text: "{{text}}" }),
      },
    );
    await expect(
      provider.translate(request([item("a", "Hello.")])),
    ).resolves.toEqual([{ id: "a", text: "无密钥译文" }]);
  });

  it("requires an API key when the template references it", async () => {
    const { provider } = createProvider(
      async () => jsonResponse({ translation: "不会调用" }),
      { apiKey: "" },
    );
    await expect(
      provider.translate(request([item("a", "Hello.")])),
    ).rejects.toThrow(/apiKey/);
  });

  it("rejects unknown template variables", async () => {
    const { provider } = createProvider(
      async () => jsonResponse({ translation: "不会调用" }),
      {
        bodyTemplate: JSON.stringify({ text: "{{unknownVariable}}" }),
      },
    );
    await expect(
      provider.translate(request([item("a", "Hello.")])),
    ).rejects.toThrow(/未知模板变量/);
  });

  it("rejects header values containing newlines", async () => {
    const { provider } = createProvider(
      async () => jsonResponse({ translation: "不会调用" }),
      {
        headersTemplate: JSON.stringify({ "X-Test": "{{text}}" }),
      },
    );
    await expect(
      provider.translate(request([item("a", "line one\nline two")])),
    ).rejects.toThrow(/换行符/);
  });

  it("surfaces HTTP errors without leaking the API key", async () => {
    const { provider, calls } = createProvider(async () =>
      jsonResponse(
        { error: { message: "bad key secret-key-123" } },
        401,
      ),
    );
    const failure = provider.translate(request([item("a", "Hello.")]));
    await expect(failure).rejects.toThrow(/HTTP 401/);
    await expect(failure).rejects.not.toThrow(/secret-key-123/);
    expect(calls).toHaveLength(1);
  });

  it("retries a retryable HTTP status once", async () => {
    let attempts = 0;
    const { provider, calls } = createProvider(async () => {
      attempts += 1;
      return attempts === 1
        ? jsonResponse({ error: "busy" }, 429)
        : jsonResponse({ translation: "重试成功" });
    });

    await expect(
      provider.translate(request([item("a", "Hello.")])),
    ).resolves.toEqual([{ id: "a", text: "重试成功" }]);
    expect(calls).toHaveLength(2);
  });

  it("reports retry status and a sanitized reason for a retryable HTTP status", async () => {
    const retries: TranslationRetryInfo[] = [];
    let attempts = 0;
    const { provider } = createProvider(async () => {
      attempts += 1;
      return attempts === 1
        ? jsonResponse(
            { error: { message: "rate limited for key secret-key-123" } },
            429,
          )
        : jsonResponse({ translation: "重试成功" });
    });

    const results = await provider.translate({
      ...request([item("a", "Hello.")]),
      onRetry: (info) => retries.push(info),
    });

    expect(results).toEqual([{ id: "a", text: "重试成功" }]);
    expect(retries).toHaveLength(1);
    expect(retries[0]?.reasons).toEqual(["http"]);
    expect(retries[0]?.attempt).toBe(2);
    expect(retries[0]?.status).toBe(429);
    expect(retries[0]?.delayMs).toBe(0);
    expect(retries[0]?.detail).toBe("HTTP 429 rate limit");
    const serialized = JSON.stringify(retries[0]);
    expect(serialized).not.toContain("secret-key-123");
    expect(serialized).not.toContain("rate limited for key");
  });

  it("reports a sanitized network retry detail without the configured key", async () => {
    const retries: TranslationRetryInfo[] = [];
    const { provider } = createProvider(async () => {
      throw new Error("socket closed for key=secret-key-123");
    });

    await expect(
      provider.translate({
        ...request([item("a", "Hello.")]),
        onRetry: (info) => retries.push(info),
      }),
    ).rejects.toThrow();

    expect(retries).toHaveLength(1);
    expect(retries[0]?.reasons).toEqual(["http"]);
    expect(retries[0]?.attempt).toBe(2);
    expect(retries[0]?.detail).toContain("network error");
    const serialized = JSON.stringify(retries[0]);
    expect(serialized).not.toContain("secret-key-123");
  });

  it("reports a timeout retry detail", async () => {
    vi.useFakeTimers();
    try {
      const retries: TranslationRetryInfo[] = [];
      let calls = 0;
      const { provider } = createProvider(
        async (_url, init) => {
          calls += 1;
          if (calls === 1) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () =>
                reject(new DOMException("Aborted", "AbortError")),
              );
            });
          }
          return jsonResponse({ translation: "重试成功" });
        },
        { timeoutMs: 1_000 },
      );

      const pending = provider.translate({
        ...request([item("a", "Hello.")]),
        onRetry: (info) => retries.push(info),
      });
      await vi.advanceTimersByTimeAsync(1_100);
      await expect(pending).resolves.toEqual([
        { id: "a", text: "重试成功" },
      ]);

      expect(retries).toHaveLength(1);
      expect(retries[0]?.reasons).toEqual(["http"]);
      expect(retries[0]?.attempt).toBe(2);
      expect(retries[0]?.detail).toBe("timeout after 1s");
      expect(retries[0]?.status).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects non-JSON responses in json mode", async () => {
    const { provider } = createProvider(
      async () => new Response("not json"),
    );
    await expect(
      provider.translate(request([item("a", "Hello.")])),
    ).rejects.toThrow(/非 JSON/);
  });

  it("rejects plain HTTP for remote hosts but allows loopback", async () => {
    const remote = createProvider(
      async () => jsonResponse({ translation: "不会调用" }),
      { endpoint: "http://api.example.com/translate" },
    );
    await expect(
      remote.provider.translate(request([item("a", "Hello.")])),
    ).rejects.toThrow(/HTTPS/);

    const local = createProvider(
      async () => jsonResponse({ translation: "本地译文" }),
      { endpoint: "http://127.0.0.1:8080/translate" },
    );
    await expect(
      local.provider.translate(request([item("a", "Hello.")])),
    ).resolves.toEqual([{ id: "a", text: "本地译文" }]);
  });

  it("reports a connection test result with a redacted endpoint", async () => {
    const { provider, calls } = createProvider(async () =>
      jsonResponse({ translation: "你好，连接成功。" }),
    );
    const result = await provider.testConnection("en", "zh-CN");
    expect(result.model).toBe("自定义 HTTP");
    expect(result.sample).toBe("你好，连接成功。");
    expect(result.endpoint).toBe("https://api.example.com/translate");
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(calls).toHaveLength(1);
  });

  it("honors a Retry-After seconds header and reports the retry only at dispatch", async () => {
    vi.useFakeTimers();
    try {
      const retries: TranslationRetryInfo[] = [];
      let attempts = 0;
      const { provider, calls } = createProvider(
        async () => {
          attempts += 1;
          return attempts === 1
            ? jsonResponse({ error: "busy" }, 429, { "Retry-After": "2" })
            : jsonResponse({ translation: "重试成功" });
        },
        {},
        700,
      );

      const pending = provider.translate({
        ...request([item("a", "Hello.")]),
        onRetry: (info) => retries.push(info),
      });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(calls).toHaveLength(1);
      expect(retries).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual([{ id: "a", text: "重试成功" }]);
      expect(calls).toHaveLength(2);
      expect(retries).toHaveLength(1);
      expect(retries[0]).toMatchObject({
        reasons: ["http"],
        attempt: 2,
        batchSize: 1,
        itemIds: ["a"],
        status: 429,
        delayMs: 2_000,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors an HTTP-date Retry-After computed from receipt time", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.UTC(2026, 10, 28, 5, 30, 0);
      vi.setSystemTime(now);
      const retries: TranslationRetryInfo[] = [];
      let attempts = 0;
      const { provider, calls } = createProvider(
        async () => {
          attempts += 1;
          return attempts === 1
            ? jsonResponse({ error: "busy" }, 503, {
                "Retry-After": new Date(now + 3_000).toUTCString(),
              })
            : jsonResponse({ translation: "重试成功" });
        },
        {},
        700,
      );

      const pending = provider.translate({
        ...request([item("a", "Hello.")]),
        onRetry: (info) => retries.push(info),
      });
      await vi.advanceTimersByTimeAsync(2_999);
      expect(calls).toHaveLength(1);
      expect(retries).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual([{ id: "a", text: "重试成功" }]);
      expect(calls).toHaveLength(2);
      expect(retries).toHaveLength(1);
      expect(retries[0]?.status).toBe(503);
      expect(retries[0]?.delayMs).toBe(3_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to the default backoff for an invalid Retry-After header", async () => {
    vi.useFakeTimers();
    try {
      const retries: TranslationRetryInfo[] = [];
      let attempts = 0;
      const { provider, calls } = createProvider(
        async () => {
          attempts += 1;
          return attempts === 1
            ? jsonResponse({ error: "busy" }, 429, {
                "Retry-After": "not-a-date",
              })
            : jsonResponse({ translation: "重试成功" });
        },
        {},
        700,
      );

      const pending = provider.translate({
        ...request([item("a", "Hello.")]),
        onRetry: (info) => retries.push(info),
      });
      await vi.advanceTimersByTimeAsync(699);
      expect(calls).toHaveLength(1);
      expect(retries).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual([{ id: "a", text: "重试成功" }]);
      expect(calls).toHaveLength(2);
      expect(retries).toHaveLength(1);
      expect(retries[0]?.delayMs).toBe(700);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to the default backoff for an expired Retry-After date", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.UTC(2026, 10, 28, 5, 30, 0);
      vi.setSystemTime(now);
      const retries: TranslationRetryInfo[] = [];
      let attempts = 0;
      const { provider, calls } = createProvider(
        async () => {
          attempts += 1;
          return attempts === 1
            ? jsonResponse({ error: "busy" }, 503, {
                "Retry-After": new Date(now - 60_000).toUTCString(),
              })
            : jsonResponse({ translation: "重试成功" });
        },
        {},
        700,
      );

      const pending = provider.translate({
        ...request([item("a", "Hello.")]),
        onRetry: (info) => retries.push(info),
      });
      await vi.advanceTimersByTimeAsync(699);
      expect(calls).toHaveLength(1);
      expect(retries).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual([{ id: "a", text: "重试成功" }]);
      expect(calls).toHaveLength(2);
      expect(retries).toHaveLength(1);
      expect(retries[0]?.delayMs).toBe(700);
    } finally {
      vi.useRealTimers();
    }
  });

  it("segments an oversized Retry-After wait instead of overflowing the timer", async () => {
    vi.useFakeTimers();
    try {
      const retries: TranslationRetryInfo[] = [];
      let attempts = 0;
      const { provider, calls } = createProvider(
        async () => {
          attempts += 1;
          return attempts === 1
            ? jsonResponse({ error: "busy" }, 429, {
                "Retry-After": "3000000",
              })
            : jsonResponse({ translation: "重试成功" });
        },
        {},
        700,
      );

      const pending = provider.translate({
        ...request([item("a", "Hello.")]),
        onRetry: (info) => retries.push(info),
      });
      await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS);
      expect(calls).toHaveLength(1);
      expect(retries).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(3_000_000_000 - MAX_TIMER_DELAY_MS);
      await expect(pending).resolves.toEqual([{ id: "a", text: "重试成功" }]);
      expect(calls).toHaveLength(2);
      expect(retries).toHaveLength(1);
      expect(retries[0]?.delayMs).toBe(3_000_000_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not report a retry that is cancelled during backoff", async () => {
    vi.useFakeTimers();
    try {
      const retries: TranslationRetryInfo[] = [];
      let attempts = 0;
      const { provider, calls } = createProvider(
        async () => {
          attempts += 1;
          return attempts === 1
            ? jsonResponse({ error: "busy" }, 503)
            : jsonResponse({ translation: "不应发生" });
        },
        {},
        700,
      );
      const controller = new AbortController();
      const pending = provider.translate(
        {
          ...request([item("a", "Hello.")]),
          onRetry: (info) => retries.push(info),
        },
        controller.signal,
      );
      await vi.advanceTimersByTimeAsync(100);
      expect(calls).toHaveLength(1);
      expect(retries).toHaveLength(0);

      controller.abort();
      await expect(pending).rejects.toThrow(/取消/);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toHaveLength(1);
      expect(retries).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not report a retry that is cancelled while waiting for a limiter slot", async () => {
    vi.useFakeTimers();
    try {
      const retries: TranslationRetryInfo[] = [];
      let limiterRuns = 0;
      const limiter: RequestLimiter = {
        limit: 1,
        run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
          limiterRuns += 1;
          if (limiterRuns === 1) {
            return task();
          }
          return new Promise<T>((_resolve, reject) => {
            if (signal?.aborted) {
              reject(new Error("翻译已取消"));
              return;
            }
            signal?.addEventListener(
              "abort",
              () => reject(new Error("翻译已取消")),
              { once: true },
            );
          });
        },
      };
      let attempts = 0;
      const { provider, calls } = createProvider(
        async () => {
          attempts += 1;
          return attempts === 1
            ? jsonResponse({ error: "busy" }, 503)
            : jsonResponse({ translation: "不应发生" });
        },
        {},
        0,
        limiter,
      );

      const controller = new AbortController();
      const pending = provider.translate(
        {
          ...request([item("a", "Hello.")]),
          onRetry: (info) => retries.push(info),
        },
        controller.signal,
      );
      for (let tick = 0; tick < 50 && limiterRuns < 2; tick += 1) {
        await Promise.resolve();
      }
      expect(limiterRuns).toBe(2);
      expect(calls).toHaveLength(1);
      expect(retries).toHaveLength(0);

      controller.abort();
      await expect(pending).rejects.toThrow(/取消/);
      expect(calls).toHaveLength(1);
      expect(retries).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps translating when the retry callback throws", async () => {
    let attempts = 0;
    const { provider, calls } = createProvider(async () => {
      attempts += 1;
      return attempts === 1
        ? jsonResponse({ error: "busy" }, 503)
        : jsonResponse({ translation: "重试成功" });
    });

    await expect(
      provider.translate({
        ...request([item("a", "Hello.")]),
        onRetry: () => {
          throw new Error("回调失败");
        },
      }),
    ).resolves.toEqual([{ id: "a", text: "重试成功" }]);
    expect(calls).toHaveLength(2);
  });

  it("does not call fetch when the first attempt is cancelled after a limiter grant", async () => {
    const controller = new AbortController();
    let limiterRuns = 0;
    const limiter: RequestLimiter = {
      limit: 1,
      run<T>(task: () => Promise<T>): Promise<T> {
        limiterRuns += 1;
        // 模拟“已拿到槽位、任务执行前被取消”：先 abort 再执行 task。
        controller.abort();
        return task();
      },
    };
    const { provider, calls } = createProvider(
      async () => jsonResponse({ translation: "不应发生" }),
      {},
      0,
      limiter,
    );
    const retries: TranslationRetryInfo[] = [];

    await expect(
      provider.translate(
        {
          ...request([item("a", "Hello.")]),
          onRetry: (info) => retries.push(info),
        },
        controller.signal,
      ),
    ).rejects.toThrow(/取消/);

    expect(limiterRuns).toBe(1);
    expect(calls).toHaveLength(0);
    expect(retries).toHaveLength(0);
  });

  it("reports the retry when fetchImpl throws synchronously on the retry dispatch", async () => {
    const retries: TranslationRetryInfo[] = [];
    let calls = 0;
    const fetchImpl = (() => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(jsonResponse({ error: "busy" }, 429));
      }
      throw new Error("sync fetch failure");
    }) as typeof fetch;
    const provider = new GenericHttpTranslationProvider({
      getConfig: () => ({ ...BASE_CONFIG }),
      fetchImpl,
      retryDelayMs: 0,
    });

    await expect(
      provider.translate({
        ...request([item("a", "Hello.")]),
        onRetry: (info) => retries.push(info),
      }),
    ).rejects.toThrow(/sync fetch failure/);

    expect(calls).toBe(2);
    expect(retries).toHaveLength(1);
    expect(retries[0]?.attempt).toBe(2);
    expect(retries[0]?.status).toBe(429);
    expect(retries[0]?.detail).toBe("HTTP 429 rate limit");
  });
});
