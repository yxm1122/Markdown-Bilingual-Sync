/** 测试：OpenAI 兼容 Provider 的请求、解析与防护。 */
import { describe, expect, it, vi } from "vitest";
import {
  OpenAITranslationProvider,
  buildReviewSystemPrompt,
  buildSummarySystemPrompt,
  buildTranslationSystemPrompt,
  resolveChatCompletionsUrl,
  resolvePurposeReasoningEffort,
  sanitizeRemoteMessage,
  selectGlossary,
  type OpenAIRetryInfo,
  type OpenAIProviderConfig,
  type OpenAIProviderOptions,
} from "../src/translation/openaiProvider";
import type {
  ReviewRequest,
  ThinkingDiagnostics,
  TranslationItem,
  TranslationRequest,
} from "../src/translation/types";
import {
  ConcurrencyLimiter,
  type RequestLimiter,
} from "../src/translation/concurrency";
import { MAX_ANNOTATIONS_PER_BLOCK } from "../src/annotations/types";
import { MAX_DOCUMENT_GLOSSARY_ENTRIES } from "../src/glossary/glossary";
import { summaryTargets } from "../src/translation/summaryLocks";
import {
  REASONING_EFFORTS,
  THINKING_BUDGET_BY_STRENGTH,
  isThinkingFieldUnsupported,
  normalizeReasoningEffort,
  normalizeThinkingBudget,
  reasoningEffortRequestField,
  resolveLegacyThinkingMode,
  resolveReasoningEfforts,
  resolveThinkingSettings,
  thinkingBudgetForStrength,
  thinkingRequestFields,
} from "../src/translation/thinkingSettings";

const BASE_CONFIG: OpenAIProviderConfig = {
  baseUrl: "https://api.example.com/v1",
  model: "test-model",
  apiKey: "sk-test-secret",
  batchSize: 12,
  timeoutMs: 10_000,
};

interface FetchCall {
  url: string;
  init: RequestInit;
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

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function completion(content: string, status = 200): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content } }],
    }),
    {
      status,
      headers: { "Content-Type": "application/json" },
    },
  );
}

function httpFailure(
  status: number,
  headers: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({ error: { message: `upstream failure ${status}` } }),
    {
      status,
      headers: { "Content-Type": "application/json", ...headers },
    },
  );
}

function reviewRequest(): ReviewRequest {
  return {
    sourceLanguage: "en",
    targetLanguage: "zh-CN",
    glossary: [],
    items: [
      {
        id: "b1",
        kind: "paragraph",
        headingPath: [],
        sourceText: "Use the cache.",
        targetText: "使用快取。",
      },
    ],
  };
}

function configuredProvider(
  handler: (call: FetchCall) => Promise<Response>,
  config: Partial<OpenAIProviderConfig> = {},
  limiter?: RequestLimiter,
  onResponse?: OpenAIProviderOptions["onResponse"],
  onRetry?: OpenAIProviderOptions["onRetry"],
  retryDelayMs = 0,
) {
  const calls: FetchCall[] = [];
  const provider = new OpenAITranslationProvider({
    getConfig: () => ({ ...BASE_CONFIG, ...config }),
    retryDelayMs,
    limiter,
    onResponse,
    onRetry,
    fetchImpl: (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const call = { url: String(input), init: init ?? {} };
      calls.push(call);
      return handler(call);
    }) as typeof fetch,
  });
  return { provider, calls };
}

function userPayload(call: FetchCall): {
  sourceLanguage: string;
  targetLanguage: string;
  summary?: string;
  glossary: Array<{ source: string; target: string }>;
  items: Array<{
    id: string;
    text: string;
    headingPath: string[];
    reference?: { role: string; text: string };
    annotations?: Array<{
      author: string;
      kind: string;
      text: string;
    }>;
  }>;
} {
  const body = JSON.parse(String(call.init.body)) as {
    messages: Array<{ role: string; content: string }>;
  };
  return JSON.parse(body.messages[1].content);
}

describe("resolveChatCompletionsUrl", () => {
  it("appends the chat completions path once", () => {
    expect(
      resolveChatCompletionsUrl("https://api.openai.com/v1"),
    ).toBe("https://api.openai.com/v1/chat/completions");
    expect(
      resolveChatCompletionsUrl(
        "https://api.openai.com/v1/chat/completions/",
      ),
    ).toBe("https://api.openai.com/v1/chat/completions");
  });

  it("allows HTTP only for loopback hosts", () => {
    expect(
      resolveChatCompletionsUrl("http://127.0.0.1:11434/v1"),
    ).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(() =>
      resolveChatCompletionsUrl("http://api.example.com/v1"),
    ).toThrow(/HTTPS/);
  });

  it("rejects credentials, query strings and invalid URLs", () => {
    expect(() =>
      resolveChatCompletionsUrl("https://user:pass@api.example.com/v1"),
    ).toThrow(/用户名或密码/);
    expect(() =>
      resolveChatCompletionsUrl("https://api.example.com/v1?key=x"),
    ).toThrow(/查询参数/);
    expect(() => resolveChatCompletionsUrl("not a url")).toThrow(/有效/);
  });
});

describe("OpenAITranslationProvider", () => {
  it("builds chat requests and parses fenced JSON responses", async () => {
    const { provider, calls } = configuredProvider(async () =>
      completion(
        '```json\n{"items":[{"id":"b1","text":"你好，世界。"}]}\n```',
      ),
    );

    const results = await provider.translate(request([item("b1", "Hello world.")]));

    expect(results).toEqual([{ id: "b1", text: "你好，世界。" }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      "https://api.example.com/v1/chat/completions",
    );
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-test-secret");
    const body = JSON.parse(String(calls[0].init.body)) as {
      model: string;
      stream: boolean;
    };
    expect(body.model).toBe("test-model");
    expect(body.stream).toBe(false);
    expect(userPayload(calls[0]).items[0]).toMatchObject({
      id: "b1",
      text: "Hello world.",
      headingPath: ["Intro"],
    });
    const system = (JSON.parse(String(calls[0].init.body)) as {
      messages: Array<{ role: string; content: string }>;
    }).messages[0].content;
    expect(system).toContain(
      "Source language: en. Target language: zh-CN.",
    );
    expect(system).toContain("The kind field is the block type");
    expect(system.trim().endsWith("Do not wrap it in Markdown fences.")).toBe(
      true,
    );
  });

  it("allows neighbor context but requires independent item output", async () => {
    const { provider, calls } = configuredProvider(async () =>
      completion('{"items":[{"id":"b1","text":"你好。"}]}'),
    );

    await provider.translate(request([item("b1", "Hello.")]));

    const body = JSON.parse(String(calls[0].init.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.messages[0].content).toContain(
      "may come from the same document or section",
    );
    expect(body.messages[0].content).toContain(
      "translate each item independently",
    );
  });

  it("sends stable reference and full-document summary in the request", async () => {
    const { provider, calls } = configuredProvider(async () =>
      completion('{"items":[{"id":"b1","text":"你好，世界。"}]}'),
    );
    const sourceItem = {
      ...item("b1", "Hello world."),
      reference: {
        text: "你好，世界。",
        role: "previous-target" as const,
      },
    };
    const sourceRequest: TranslationRequest = {
      ...request([sourceItem]),
      summary: "本文介绍扩展的翻译流程。",
    };

    await provider.translate(sourceRequest);

    const payload = userPayload(calls[0]);
    expect(payload.summary).toBe("本文介绍扩展的翻译流程。");
    expect(payload.items[0].reference).toEqual({
      role: "previous-target",
      text: "你好，世界。",
    });
  });

  it("sends the document brief with translation requests", async () => {
    const { provider, calls } = configuredProvider(async () =>
      completion('{"items":[{"id":"b1","text":"你好，世界。"}]}'),
    );

    await provider.translate({
      ...request([item("b1", "Hello world.")]),
      brief: {
        audience: "Developers",
        toneAndStyle: "Concise",
        doNotTranslate: "Payments API",
      },
    });

    const payload = JSON.parse(
      (JSON.parse(String(calls[0].init.body)) as {
        messages: Array<{ role: string; content: string }>;
      }).messages[1].content,
    ) as { brief?: unknown };
    expect(payload.brief).toEqual({
      audience: "Developers",
      toneAndStyle: "Concise",
      doNotTranslate: "Payments API",
    });
  });

  it("sends read-only neighbor context with single-block requests", async () => {
    const { provider, calls } = configuredProvider(async () =>
      completion('{"items":[{"id":"b1","text":"# 真正有影响力的指标"}]}'),
    );

    await provider.translate({
      ...request([item("b1", "# Text metrics that bite")]),
      context: {
        before: [{ kind: "heading", text: "# Metrics" }],
        after: [{ kind: "paragraph", text: "The numbers that matter." }],
      },
    });

    const payload = JSON.parse(
      (JSON.parse(String(calls[0].init.body)) as {
        messages: Array<{ role: string; content: string }>;
      }).messages[1].content,
    ) as { context?: unknown };
    expect(payload.context).toEqual({
      before: [{ kind: "heading", text: "# Metrics" }],
      after: [{ kind: "paragraph", text: "The numbers that matter." }],
    });
  });

  it("generates a plain-text source-language summary without translation JSON", async () => {
    const { provider, calls } = configuredProvider(async () =>
      completion("This document explains the translation workflow."),
    );

    const summary = await provider.summarize({
      text: "# Workflow\n\nSteps.",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
      title: "demo.md",
      documentMetadata: {
        relativePath: "docs/auth.md",
        title: "Auth Guide",
        name: "auth-api",
        tags: ["api"],
      },
    });

    expect(summary).toEqual({
      summary: "This document explains the translation workflow.",
      glossary: [],
    });
    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0].init.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.messages[0].content).toContain("reference summary");
    expect(body.messages[0].content).toContain(
      "Source language: en. Target language: zh-CN.",
    );
    expect(body.messages[0].content).toContain("read-only facts");
    expect(body.messages[0].content).not.toContain("Auth Guide");
    expect(JSON.parse(body.messages[1].content)).toMatchObject({
      text: "# Workflow\n\nSteps.",
      documentMetadata: {
        relativePath: "docs/auth.md",
        title: "Auth Guide",
        name: "auth-api",
        tags: ["api"],
      },
    });
  });

  it("uses an explicit system prompt override for prompt evaluation", async () => {
    const { provider, calls } = configuredProvider(async () =>
      completion('{"summary":"Summary","glossary":[]}'),
    );

    await provider.summarize({
      text: "# Workflow\n\nSteps.",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
      systemPrompt: "CUSTOM SUMMARY PROMPT",
    });

    const body = JSON.parse(String(calls[0].init.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.messages[0]).toEqual({
      role: "system",
      content: "CUSTOM SUMMARY PROMPT",
    });
  });

  it("parses a summary JSON and a document glossary", async () => {
    const { provider, calls } = configuredProvider(async () =>
      completion(
        JSON.stringify({
          summary: "本文介绍翻译流程。",
          glossary: [
            { source: "table", target: "表格" },
            { source: "table", target: "数据表" },
            { source: "", target: "无效" },
          ],
          brief: {
            audience: " Developers ",
            toneAndStyle: "   ",
            ambiguities: "Use the business sense.",
            doNotTranslate: "Payments API",
          },
        }),
      ),
    );

    const summary = await provider.summarize({
      text: "# Workflow\n\nSteps.",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
      glossary: [{ source: "cache", target: "缓存" }],
    });

    expect(summary).toEqual({
      summary: "本文介绍翻译流程。",
      glossary: [{ source: "table", target: "数据表" }],
      brief: {
        audience: "Developers",
        ambiguities: "Use the business sense.",
        doNotTranslate: "Payments API",
      },
    });
    const body = JSON.parse(String(calls[0].init.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(JSON.parse(body.messages[1].content).glossary).toEqual([
      { source: "cache", target: "缓存" },
    ]);
  });

  it("accepts a partial summary response when the summary is locked", async () => {
    const { provider, calls } = configuredProvider(async () =>
      completion(
        JSON.stringify({
          glossary: [{ source: "table", target: "表格" }],
          brief: { audience: "Developers" },
        }),
      ),
    );

    const result = await provider.summarize({
      text: "# Workflow\n\nSteps.",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
      locks: { summary: true, brief: { toneAndStyle: true } },
    });

    expect(result).toEqual({
      summary: "",
      glossary: [{ source: "table", target: "表格" }],
      brief: { audience: "Developers" },
    });
    const body = JSON.parse(String(calls[0].init.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    const prompt = body.messages[0].content;
    expect(prompt).not.toContain('"summary":"..."');
    expect(prompt).toContain('"glossary"');
    expect(prompt).toContain('"audience":"..."');
    expect(prompt).not.toContain('"toneAndStyle":"..."');
  });

  it("returns validated review annotations without rewriting text", async () => {
    const { provider, calls } = configuredProvider(async () =>
      completion(
        JSON.stringify({
          annotations: [
            {
              id: "b1",
              side: "target",
              type: "translation-uncertain",
              severity: "check",
              message: "  Verify whether “bite” means business impact.  ",
              question: "Is this the intended sense?",
              suggestion: "Use the business sense.",
            },
            {
              id: "unknown",
              side: "target",
              type: "term",
              severity: "info",
              message: "Ignored.",
            },
          ],
        }),
      ),
    );

    const annotations = await provider.review({
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
      glossary: [],
      items: [
        {
          id: "b1",
          kind: "heading",
          headingPath: [],
          sourceText: "# Text metrics that bite",
          targetText: "# 文本指标",
        },
      ],
    });

    expect(annotations).toEqual([
      {
        id: "b1",
        side: "target",
        type: "translation-uncertain",
        severity: "check",
        message: "Verify whether “bite” means business impact.",
        question: "Is this the intended sense?",
        options: [{ kind: "advice", text: "Use the business sense." }],
      },
    ]);
    const body = JSON.parse(String(calls[0].init.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.messages[0].content).toContain(
      "You are a bilingual reviewer",
    );
    expect(body.messages[0].content).toContain(
      "Flag only material problems",
    );
    expect(body.messages[0].content).toContain("never rewrite");
    expect(body.messages[0].content).toContain("options");
  });

  it("normalizes new options and legacy answer fields", async () => {
    const { provider } = configuredProvider(async () =>
      completion(
        JSON.stringify({
          annotations: [
            {
              id: "b1",
              side: "target",
              type: "translation-uncertain",
              severity: "check",
              message: "Both fields.",
              question: "Which sense?",
              suggestion: "Use the business sense.",
              suggestedAnswers: [
                "Use the business sense here.",
                "Use a more formal alternative.",
                "Use the business sense here.",
                "Third distinct candidate.",
                "Fourth candidate is dropped.",
              ],
            },
            {
              id: "b1",
              side: "target",
              type: "term",
              severity: "info",
              message: "Answer without a question.",
              suggestedAnswers: ["Ignored."],
            },
            {
              id: "b1",
              side: "target",
              type: "term",
              severity: "info",
              message: "Suggestion only.",
              suggestion: "Use the glossary term.",
            },
          ],
        }),
      ),
    );

    const annotations = await provider.review({
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
      glossary: [],
      items: [
        {
          id: "b1",
          kind: "paragraph",
          headingPath: [],
          sourceText: "Text that bites.",
          targetText: "会咬人的文本。",
        },
      ],
    });

    expect(annotations).toEqual([
      {
        id: "b1",
        side: "target",
        type: "translation-uncertain",
        severity: "check",
        message: "Both fields.",
        question: "Which sense?",
        options: [
          {
            kind: "instruction",
            text: "Use the business sense here.",
            mode: "once",
          },
          {
            kind: "instruction",
            text: "Use a more formal alternative.",
            mode: "once",
          },
          {
            kind: "instruction",
            text: "Third distinct candidate.",
            mode: "once",
          },
        ],
      },
      {
        id: "b1",
        side: "target",
        type: "term",
        severity: "info",
        message: "Answer without a question.",
      },
      {
        id: "b1",
        side: "target",
        type: "term",
        severity: "info",
        message: "Suggestion only.",
        options: [{ kind: "advice", text: "Use the glossary term." }],
      },
    ]);
  });

  it("parses typed options without requiring a question", async () => {
    const { provider } = configuredProvider(async () =>
      completion(
        JSON.stringify({
          annotations: [
            {
              id: "b1",
              side: "target",
              type: "translation-uncertain",
              severity: "check",
              message: "The options are typed.",
              options: [
                {
                  kind: "instruction",
                  text: "将“30 秒”改为“60 秒”。",
                  mode: "persistent",
                },
                {
                  kind: "advice",
                  text: "请确认超时时间。",
                },
                {
                  kind: "instruction",
                  text: "将“预览”改为“预览视图”。",
                },
                {
                  kind: "instruction",
                  text: "第四个处理项应被丢弃。",
                },
                {
                  kind: "unknown",
                  text: "Invalid kind.",
                },
              ],
            },
          ],
        }),
      ),
    );

    const annotations = await provider.review({
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
      glossary: [],
      items: [
        {
          id: "b1",
          kind: "paragraph",
          headingPath: [],
          sourceText: "Set the timeout to 60 seconds.",
          targetText: "将超时设置为 30 秒。",
        },
      ],
    });

    expect(annotations).toEqual([
      {
        id: "b1",
        side: "target",
        type: "translation-uncertain",
        severity: "check",
        message: "The options are typed.",
        options: [
          {
            kind: "instruction",
            text: "将“30 秒”改为“60 秒”。",
            mode: "persistent",
          },
          { kind: "advice", text: "请确认超时时间。" },
          {
            kind: "instruction",
            text: "将“预览”改为“预览视图”。",
            mode: "once",
          },
        ],
      },
    ]);
  });

  it("retries a malformed review response once", async () => {
    let attempt = 0;
    const { provider, calls } = configuredProvider(async () => {
      attempt += 1;
      return completion(
        attempt === 1
          ? "This is not JSON."
          : '{"annotations":[]}',
      );
    });

    const annotations = await provider.review({
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
      glossary: [],
      items: [
        {
          id: "b1",
          kind: "paragraph",
          headingPath: [],
          sourceText: "Hello.",
          targetText: "你好。",
        },
      ],
    });

    expect(annotations).toEqual([]);
    expect(calls).toHaveLength(2);
    const body = JSON.parse(String(calls[1].init.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.messages[0].content).toContain(
      "not a valid annotation list",
    );
  });

  it("sends explicit enable_thinking for enabled and disabled modes", async () => {
    const handler = async () =>
      completion('{"items":[{"id":"b1","text":"你好。"}]}');

    const bodyFor = async (
      config: Partial<OpenAIProviderConfig>,
    ): Promise<{ enable_thinking?: boolean }> => {
      const { provider, calls } = configuredProvider(handler, config);
      await provider.translate(request([item("b1", "Hello.")]));
      return JSON.parse(String(calls[0].init.body)) as {
        enable_thinking?: boolean;
      };
    };

    expect((await bodyFor({})).enable_thinking).toBeUndefined();
    expect(
      (await bodyFor({ thinking: "default" })).enable_thinking,
    ).toBeUndefined();
    expect(
      (await bodyFor({ thinking: "enabled" })).enable_thinking,
    ).toBe(true);
    expect(
      (await bodyFor({ thinking: "disabled" })).enable_thinking,
    ).toBe(false);
    expect(
      (await bodyFor({ disableThinking: true })).enable_thinking,
    ).toBe(false);
    // 扩展同时传 thinking:"default" 和旧 disableThinking:true 时必须仍然关闭。
    expect(
      (
        await bodyFor({
          thinking: "default",
          disableThinking: true,
        })
      ).enable_thinking,
    ).toBe(false);
    expect(
      (
        await bodyFor({
          thinking: "enabled",
          disableThinking: true,
        })
      ).enable_thinking,
    ).toBe(true);
  });

  it("reports whether a response contains reasoning", async () => {
    const seen: boolean[] = [];
    const { provider } = configuredProvider(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: '{"items":[{"id":"b1","text":"你好。"}]}',
                  reasoning_content: "先分析再翻译。",
                },
              },
            ],
            usage: {
              completion_tokens_details: { reasoning_tokens: 12 },
            },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      {},
      undefined,
      (info) => seen.push(info.hasReasoning),
    );

    await provider.translate(request([item("b1", "Hello.")]));

    expect(seen).toEqual([true]);
  });

  it("splits requests into batches and reports progress", async () => {
    const { provider, calls } = configuredProvider(async (call) => {
      const payload = userPayload(call);
      return completion(
        JSON.stringify({
          items: payload.items.map((entry) => ({
            id: entry.id,
            text: `译:${entry.text}`,
          })),
        }),
      );
    }, { batchSize: 2 });
    const progress: Array<[number, number]> = [];
    const chunks: Array<[string[], number]> = [];

    const results = await provider.translate(
      request([item("b1", "one"), item("b2", "two"), item("b3", "three")]),
      undefined,
      (completed, total) => progress.push([completed, total]),
      (items, completed) => {
        chunks.push([items.map((entry) => entry.id), completed]);
      },
    );

    expect(calls).toHaveLength(2);
    expect(calls.map((call) => userPayload(call).items.length)).toEqual([
      2, 1,
    ]);
    expect(results.map((entry) => entry.id)).toEqual(["b1", "b2", "b3"]);
    expect(chunks).toEqual([
      [["b1", "b2"], 2],
      [["b3"], 3],
    ]);
    expect(progress).toEqual([
      [2, 3],
      [3, 3],
    ]);
  });

  it("packs batches by token budget instead of a fixed block count", async () => {
    const { provider, calls } = configuredProvider(
      async (call) => {
        const payload = userPayload(call);
        return completion(
          JSON.stringify({
            items: payload.items.map((entry) => ({
              id: entry.id,
              text: `译:${entry.text.slice(0, 8)}`,
            })),
          }),
        );
      },
      { batchSize: 50, tokenBudget: 500 },
    );
    const items = [
      item("b1", "x".repeat(2500)),
      item("b2", "y".repeat(2500)),
      item("b3", "z".repeat(2500)),
    ];

    const results = await provider.translate(request(items));

    expect(calls).toHaveLength(3);
    expect(calls.map((call) => userPayload(call).items.length)).toEqual([
      1, 1, 1,
    ]);
    expect(results).toHaveLength(3);
  });

  it("runs batches concurrently under the shared limiter", async () => {
    const limiter = new ConcurrencyLimiter(() => 2);
    let active = 0;
    let maximum = 0;
    const { provider, calls } = configuredProvider(
      async (call) => {
        active += 1;
        maximum = Math.max(maximum, active);
        await delay(10);
        active -= 1;
        const payload = userPayload(call);
        return completion(
          JSON.stringify({
            items: payload.items.map((entry) => ({
              id: entry.id,
              text: `译:${entry.text}`,
            })),
          }),
        );
      },
      { batchSize: 1, tokenBudget: 6000 },
      limiter,
    );
    const items = Array.from({ length: 6 }, (_, index) =>
      item(`b${index}`, `text ${index}`),
    );

    const results = await provider.translate(request(items));

    expect(calls).toHaveLength(6);
    expect(maximum).toBe(2);
    expect(results.map((entry) => entry.id).sort()).toEqual([
      "b0",
      "b1",
      "b2",
      "b3",
      "b4",
      "b5",
    ]);
  });

  it("sends only glossary terms relevant to the current batch", async () => {
    const { provider, calls } = configuredProvider(async (call) => {
      const payload = userPayload(call);
      return completion(
        JSON.stringify({
          items: payload.items.map((entry) => ({
            id: entry.id,
            text: "使用 API。",
          })),
        }),
      );
    });

    await provider.translate({
      ...request([item("b1", "Use the API.")]),
      glossary: [
        { source: "API", target: "接口" },
        { source: "unrelated", target: "无关" },
      ],
    });

    expect(userPayload(calls[0]).glossary).toEqual([
      { source: "API", target: "接口" },
    ]);
  });

  it("does not retry a missing glossary target and keeps the first result", async () => {
    const retries: OpenAIRetryInfo[] = [];
    let attempt = 0;
    const { provider, calls } = configuredProvider(
      async () => {
        attempt += 1;
        return completion(
          JSON.stringify({ items: [{ id: "b1", text: "下表汇总状态。" }] }),
        );
      },
      {},
      undefined,
      undefined,
      (info) => retries.push(info),
    );

    const results = await provider.translate({
      ...request([item("b1", "The table below summarizes the state.")]),
      glossary: [{ source: "table", target: "表格" }],
    });

    expect(attempt).toBe(1);
    expect(calls).toHaveLength(1);
    expect(results).toEqual([{ id: "b1", text: "下表汇总状态。" }]);
    expect(retries).toEqual([]);
  });

  it("does not send a glossary correction hint when the target stays missing", async () => {
    const { provider, calls } = configuredProvider(async () =>
      completion('{"items":[{"id":"b1","text":"下表汇总状态。"}]}'),
    );

    const results = await provider.translate({
      ...request([item("b1", "The table below summarizes the state.")]),
      glossary: [{ source: "table", target: "表格" }],
    });

    expect(results).toEqual([{ id: "b1", text: "下表汇总状态。" }]);
    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0].init.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.messages[0].content).toContain(
      "Required glossary for this batch",
    );
    expect(body.messages[0].content).not.toContain(
      "did not use these required glossary targets",
    );
  });

  it("reports review parse retry diagnostics", async () => {
    let attempt = 0;
    const retries: OpenAIRetryInfo[] = [];
    const { provider } = configuredProvider(
      async () => {
        attempt += 1;
        return completion(
          attempt === 1
            ? '{"annotations":[{"id":"b1"}]}'
            : '{"annotations":[{"id":"b1","side":"target","type":"term","severity":"check","message":"请核对术语。"}]}',
        );
      },
      {},
      undefined,
      undefined,
      (info) => retries.push(info),
    );

    const annotations = await provider.review({
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
      glossary: [],
      items: [
        {
          id: "b1",
          kind: "paragraph",
          headingPath: [],
          sourceText: "Use the cache.",
          targetText: "使用快取。",
        },
      ],
    });

    expect(annotations).toHaveLength(1);
    expect(annotations[0]?.id).toBe("b1");
    expect(retries).toEqual([
      {
        reasons: ["review-parse"],
        attempt: 2,
        batchSize: 1,
        itemIds: ["b1"],
        detail: "no valid review annotations",
      },
    ]);
  });

  it("reports HTTP and validation retry diagnostics", async () => {
    const httpRetries: OpenAIRetryInfo[] = [];
    let httpAttempt = 0;
    const httpProvider = configuredProvider(
      async () => {
        httpAttempt += 1;
        if (httpAttempt === 1) {
          return completion("temporary failure", 500);
        }
        return completion('{"items":[{"id":"b1","text":"已翻译。"}]}');
      },
      {},
      undefined,
      undefined,
      (info) => httpRetries.push(info),
    ).provider;

    await httpProvider.translate(request([item("b1", "Translate this.")]));
    expect(httpRetries).toEqual([
      {
        reasons: ["http"],
        attempt: 2,
        batchSize: 1,
        itemIds: ["b1"],
        delayMs: 0,
        status: 500,
        detail: "HTTP 500 server error",
      },
    ]);

    const validationRetries: OpenAIRetryInfo[] = [];
    let validationAttempt = 0;
    const validationProvider = configuredProvider(
      async () => {
        validationAttempt += 1;
        return completion(
          validationAttempt === 1
            ? '{"items":[]}'
            : '{"items":[{"id":"b1","text":"已翻译。"}]}',
        );
      },
      {},
      undefined,
      undefined,
      (info) => validationRetries.push(info),
    ).provider;

    await validationProvider.translate(
      request([item("b1", "Translate this.")]),
    );
    expect(validationRetries).toEqual([
      {
        reasons: ["validation"],
        attempt: 2,
        batchSize: 1,
        itemIds: ["b1"],
        detail: "missing 1 block(s)",
      },
    ]);
  });

  it("reports a sanitized network retry detail with the physical attempt", async () => {
    const retries: OpenAIRetryInfo[] = [];
    const secret = "k9!weird_Key-42";
    const { provider } = configuredProvider(
      async () => {
        throw new Error(
          `fetch failed for https://gw.example/v1?key=${secret} (Bearer ${secret})`,
        );
      },
      { apiKey: secret },
      undefined,
      undefined,
      (info) => retries.push(info),
    );

    await expect(
      provider.translate(request([item("b1", "Translate this.")])),
    ).rejects.toThrow();

    expect(retries).toHaveLength(1);
    expect(retries[0]?.reasons).toEqual(["http"]);
    expect(retries[0]?.attempt).toBe(2);
    expect(retries[0]?.detail).toContain("network error");
    const serialized = JSON.stringify(retries[0]);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("Bearer k9");
  });

  it("reports HTTP 429 status and rate-limit detail without echoing the body or key", async () => {
    const retries: OpenAIRetryInfo[] = [];
    const secret = "gw_key!9x";
    let attempt = 0;
    const { provider } = configuredProvider(
      async () => {
        attempt += 1;
        return attempt === 1
          ? completion(`rate limited for key ${secret}`, 429)
          : completion('{"items":[{"id":"b1","text":"已翻译。"}]}');
      },
      { apiKey: secret },
      undefined,
      undefined,
      (info) => retries.push(info),
    );

    await provider.translate(request([item("b1", "Translate this.")]));

    expect(retries).toHaveLength(1);
    expect(retries[0]?.status).toBe(429);
    expect(retries[0]?.attempt).toBe(2);
    expect(retries[0]?.detail).toBe("HTTP 429 rate limit");
    const serialized = JSON.stringify(retries[0]);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("rate limited for key");
  });

  it("reports a timeout retry detail", async () => {
    vi.useFakeTimers();
    try {
      const retries: OpenAIRetryInfo[] = [];
      let attempt = 0;
      const { provider } = configuredProvider(
        async (call) => {
          attempt += 1;
          if (attempt === 1) {
            return new Promise<Response>((_resolve, reject) => {
              call.init.signal?.addEventListener("abort", () =>
                reject(new DOMException("Aborted", "AbortError")),
              );
            });
          }
          return completion('{"items":[{"id":"b1","text":"已翻译。"}]}');
        },
        { timeoutMs: 1_000 },
        undefined,
        undefined,
        (info) => retries.push(info),
      );

      const pending = provider.translate(
        request([item("b1", "Translate this.")]),
      );
      await vi.advanceTimersByTimeAsync(1_100);
      await pending;

      expect(retries).toHaveLength(1);
      expect(retries[0]?.reasons).toEqual(["http"]);
      expect(retries[0]?.attempt).toBe(2);
      expect(retries[0]?.detail).toBe("timeout after 1s");
      expect(retries[0]?.status).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("summarizes structural validation problems by safe counts", async () => {
    const retries: OpenAIRetryInfo[] = [];
    let attempt = 0;
    const { provider } = configuredProvider(
      async () => {
        attempt += 1;
        return completion(
          attempt === 1
            ? '{"items":[{"id":"b1","text":""},{"id":"ghost","text":"x"}]}'
            : '{"items":[{"id":"b1","text":"已翻译。"}]}',
        );
      },
      {},
      undefined,
      undefined,
      (info) => retries.push(info),
    );

    await provider.translate(
      request([item("b1", "Translate this paragraph now.")]),
    );

    expect(retries).toHaveLength(1);
    expect(retries[0]?.reasons).toEqual(["validation"]);
    expect(retries[0]?.attempt).toBe(2);
    expect(retries[0]?.detail).toBe(
      "unexpected 1 block(s); empty 1 block(s)",
    );
    expect(retries[0]?.detail).not.toContain("ghost");
  });

  it("reports protected retry details with counts only", async () => {
    const retries: OpenAIRetryInfo[] = [];
    let attempt = 0;
    const source = "Use `Translate Current File` with the table below.";
    const { provider } = configuredProvider(
      async () => {
        attempt += 1;
        return completion(
          JSON.stringify({
            items: [
              {
                id: "b1",
                text:
                  attempt === 1
                    ? "使用“翻译当前文件”功能处理下表。"
                    : "使用 `Translate Current File` 功能处理下面的表格。",
              },
            ],
          }),
        );
      },
      {},
      undefined,
      undefined,
      (info) => retries.push(info),
    );

    const results = await provider.translate({
      ...request([item("b1", source)]),
      glossary: [{ source: "table", target: "表格" }],
    });

    expect(results).toEqual([
      { id: "b1", text: "使用 `Translate Current File` 功能处理下面的表格。" },
    ]);
    expect(retries).toHaveLength(1);
    expect(retries[0]?.reasons).toEqual(["protected"]);
    expect(retries[0]?.detail).toBe("missing 1 protected token(s)");
    const serialized = JSON.stringify(retries[0]);
    expect(serialized).not.toContain("Translate Current File");
    expect(serialized).not.toContain("翻译当前文件");
  });

  it("caps combined automatic retries at four requests", async () => {
    const retries: OpenAIRetryInfo[] = [];
    let attempt = 0;
    const { provider, calls } = configuredProvider(
      async () => {
        attempt += 1;
        if (attempt === 1) {
          return completion('{"items":[]}');
        }
        if (attempt === 3) {
          return httpFailure(500);
        }
        return completion(
          JSON.stringify({
            items: [{ id: "b1", text: "安装并更新暂存。" }],
          }),
        );
      },
      {},
      undefined,
      undefined,
      (info) => retries.push(info),
    );

    const results = await provider.translate({
      ...request([item("b1", "Use `npm install` to update the cache.")]),
      glossary: [{ source: "cache", target: "缓存" }],
    });

    expect(calls).toHaveLength(4);
    expect(results).toEqual([{ id: "b1", text: "安装并更新暂存。" }]);
    expect(retries.map((info) => info.reasons)).toEqual([
      ["validation"],
      ["protected"],
      ["http"],
    ]);
    expect(retries.map((info) => info.attempt)).toEqual([2, 3, 4]);
  });

  it("ignores retry callback exceptions while keeping the translation result", async () => {
    let attempt = 0;
    const { provider } = configuredProvider(
      async () => {
        attempt += 1;
        return completion(
          attempt === 1
            ? '{"items":[]}'
            : '{"items":[{"id":"b1","text":"已翻译。"}]}',
        );
      },
      {},
      undefined,
      undefined,
      () => {
        throw new Error("diagnostics boom");
      },
    );

    await expect(
      provider.translate(request([item("b1", "Translate this.")])),
    ).resolves.toEqual([{ id: "b1", text: "已翻译。" }]);
  });

  it("retries once when inline code is replaced by quoted prose", async () => {
    const source =
      "Use `Translate Current File` to create a translation.";
    let attempt = 0;
    const { provider, calls } = configuredProvider(async () => {
      attempt += 1;
      return completion(
        JSON.stringify({
          items: [
            {
              id: "b1",
              text:
                attempt === 1
                  ? "使用“翻译当前文件”功能创建译稿。"
                  : "使用 `Translate Current File` 功能创建译稿。",
            },
          ],
        }),
      );
    });

    const results = await provider.translate(request([item("b1", source)]));

    expect(results).toEqual([
      { id: "b1", text: "使用 `Translate Current File` 功能创建译稿。" },
    ]);
    expect(calls).toHaveLength(2);
    const body = JSON.parse(String(calls[1].init.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.messages[0].content).toContain(
      "removed or changed protected Markdown",
    );
    expect(body.messages[0].content).toContain("`Translate Current File`");
  });

  it("accepts a result after one inline-code retry still misses the span", async () => {
    const { provider, calls } = configuredProvider(async () =>
      completion(
        '{"items":[{"id":"b1","text":"使用“翻译当前文件”功能创建译稿。"}]}',
      ),
    );

    const results = await provider.translate(
      request([item("b1", "Use `Translate Current File` to create a translation.")]),
    );

    expect(results).toEqual([
      { id: "b1", text: "使用“翻译当前文件”功能创建译稿。" },
    ]);
    expect(calls).toHaveLength(2);
  });

  it("retries once when an alert marker is translated", async () => {
    const source = "> [!WARNING]\n> Do not deploy during the freeze.";
    let attempt = 0;
    const { provider, calls } = configuredProvider(async () => {
      attempt += 1;
      return completion(
        JSON.stringify({
          items: [
            {
              id: "b1",
              text:
                attempt === 1
                  ? "> [!警告]\n> 冻结期间请勿部署。"
                  : "> [!WARNING]\n> 冻结期间请勿部署。",
            },
          ],
        }),
      );
    });

    const results = await provider.translate(request([item("b1", source)]));

    expect(results).toEqual([
      { id: "b1", text: "> [!WARNING]\n> 冻结期间请勿部署。" },
    ]);
    expect(calls).toHaveLength(2);
    const body = JSON.parse(String(calls[1].init.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.messages[0].content).toContain("[!WARNING]");
    expect(body.messages[0].content).toContain("protected Markdown");
  });

  it("lists batch glossary terms in the system prompt", async () => {
    const { provider, calls } = configuredProvider(async () =>
      completion(
        '{"items":[{"id":"b1","text":"下面的表格汇总了状态。"}]}',
      ),
    );

    await provider.translate({
      ...request([item("b1", "The table below summarizes the state.")]),
      glossary: [{ source: "table", target: "表格" }],
    });

    const body = JSON.parse(String(calls[0].init.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.messages[0].content).toContain(
      "Required glossary for this batch",
    );
    expect(body.messages[0].content).toContain(
      '{"source":"table","target":"表格"}',
    );
  });

  it("does not match a glossary term inside a longer word", async () => {
    let calls = 0;
    const { provider } = configuredProvider(async () => {
      calls += 1;
      return completion(
        '{"items":[{"id":"b1","text":"这篇文章解释了流程。"}]}',
      );
    });

    await provider.translate({
      ...request([item("b1", "This article explains the process.")]),
      glossary: [{ source: "art", target: "艺术" }],
    });

    expect(calls).toBe(1);
  });

  it("requires an API key before making a request", async () => {
    const { provider, calls } = configuredProvider(
      async () => completion('{"items":[]}'),
      { apiKey: "" },
    );

    await expect(
      provider.translate(request([item("b1", "Hello")])),
    ).rejects.toThrow(/API Key/);
    expect(calls).toHaveLength(0);
  });

  it("retries a rate-limited request once", async () => {
    let attempts = 0;
    const { provider, calls } = configuredProvider(async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(
          JSON.stringify({ error: { message: "rate limit" } }),
          { status: 429 },
        );
      }
      return completion('{"items":[{"id":"b1","text":"你好。"}]}');
    });

    const results = await provider.translate(request([item("b1", "Hello")]));
    expect(results).toEqual([{ id: "b1", text: "你好。" }]);
    expect(calls).toHaveLength(2);
  });

  it("retries invalid model output once with a corrective hint", async () => {
    const { provider, calls } = configuredProvider(async () =>
      completion("This is not JSON."),
    );

    await expect(
      provider.translate(request([item("b1", "Hello")])),
    ).rejects.toThrow(/不是有效 JSON/);
    expect(calls).toHaveLength(2);
    const body = JSON.parse(String(calls[1].init.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.messages[0].content).toContain(
      "previous response was rejected",
    );
  });

  it("adds specific id hints and keeps the output contract last", async () => {
    let attempt = 0;
    const { provider, calls } = configuredProvider(async () => {
      attempt += 1;
      return completion(
        attempt === 1
          ? '{"items":[]}'
          : '{"items":[{"id":"b1","text":"你好。"}]}',
      );
    });

    await provider.translate(request([item("b1", "Hello.")]));

    expect(calls).toHaveLength(2);
    const body = JSON.parse(String(calls[1].init.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.messages[0].content).toContain("missing ids");
    expect(body.messages[0].content).toContain("b1");
    expect(
      body.messages[0].content.trim().endsWith(
        "Do not wrap it in Markdown fences.",
      ),
    ).toBe(true);
  });

  it("recovers when the corrected retry returns valid translations", async () => {
    const source =
      "This paragraph is long enough to require an actual translation.";
    let attempt = 0;
    const { provider, calls } = configuredProvider(async () => {
      attempt += 1;
      return completion(
        JSON.stringify({
          items: [
            {
              id: "b1",
              text: attempt === 1 ? source : "这段文字足够长，需要实际翻译。",
            },
          ],
        }),
      );
    });

    const results = await provider.translate(request([item("b1", source)]));

    expect(results).toEqual([
      { id: "b1", text: "这段文字足够长，需要实际翻译。" },
    ]);
    expect(calls).toHaveLength(2);
  });

  it("rejects prompt text returned as translations", async () => {
    const { provider, calls } = configuredProvider(async () =>
      completion(
        'You are a professional Markdown translator.\nReturn only a JSON object in this exact shape: {"items":[{"id":"b1","text":"Hello"}]}',
      ),
    );

    await expect(
      provider.translate(request([item("b1", "Hello world.")])),
    ).rejects.toThrow(/提示词/);
    expect(calls).toHaveLength(2);
  });

  it("rejects an echoed request payload", async () => {
    const { provider } = configuredProvider(async (call) => {
      const payload = userPayload(call);
      return completion(
        JSON.stringify({
          sourceLanguage: "en",
          targetLanguage: "zh-CN",
          glossary: [],
          items: payload.items.map((entry) => ({
            id: entry.id,
            text: entry.text,
          })),
        }),
      );
    });

    await expect(
      provider.translate(request([item("b1", "Hello world.")])),
    ).rejects.toThrow(/请求内容/);
  });

  it("rejects a batch that returns every item unchanged", async () => {
    const source =
      "This paragraph is long enough to require an actual translation.";
    const { provider } = configuredProvider(async () =>
      completion(
        JSON.stringify({ items: [{ id: "b1", text: source }] }),
      ),
    );

    await expect(
      provider.translate(request([item("b1", source)])),
    ).rejects.toThrow(/原文/);
  });

  it("rejects unchanged CJK source text when the target is not CJK", async () => {
    const source = "这是一段足够长的中文句子，应该被翻译成英文而不是原样返回。";
    const { provider } = configuredProvider(async () =>
      completion(JSON.stringify({ items: [{ id: "b1", text: source }] })),
    );

    await expect(
      provider.translate({
        ...request([item("b1", source)]),
        sourceLanguage: "zh-CN",
        targetLanguage: "en",
      }),
    ).rejects.toThrow(/原文/);
  });

  it("rejects a substantial item returned unchanged alongside translated items", async () => {
    const source =
      "This paragraph is long enough to require an actual translation.";
    const { provider } = configuredProvider(async () =>
      completion(
        JSON.stringify({
          items: [
            { id: "b1", text: source },
            { id: "b2", text: "译文" },
          ],
        }),
      ),
    );

    await expect(
      provider.translate(
        request([item("b1", source), item("b2", "Translation")]),
      ),
    ).rejects.toThrow(/原文/);
  });

  it("allows short unchanged items alongside translated ones", async () => {
    const { provider } = configuredProvider(async () =>
      completion(
        JSON.stringify({
          items: [
            { id: "b1", text: "GitHub Actions" },
            { id: "b2", text: "译文" },
          ],
        }),
      ),
    );

    const results = await provider.translate(
      request([item("b1", "GitHub Actions"), item("b2", "Translation")]),
    );
    expect(results).toHaveLength(2);
  });

  it("allows short CJK, link-only, and code-only items to stay unchanged", async () => {
    const items = [
      item("b1", "产品名称"),
      item("b2", "[Architecture](/架构/设计.md)"),
      item("b3", "`pnpm install --filter @scope/app --frozen-lockfile`"),
    ];
    const { provider } = configuredProvider(async () =>
      completion(
        JSON.stringify({
          items: items.map((entry) => ({ id: entry.id, text: entry.text })),
        }),
      ),
    );

    const results = await provider.translate({
      ...request(items),
      sourceLanguage: "zh-CN",
      targetLanguage: "en",
    });
    expect(results).toHaveLength(3);
  });

  it("rejects partial translations that keep a long source sentence", async () => {
    const source =
      "The quick brown fox jumps over the lazy dog. This paragraph keeps a short English text next to its Chinese translation.";
    const translated =
      "The quick brown fox jumps over the lazy dog. 这段文字在其中文译文旁保留了一段简短的英文。";
    const { provider } = configuredProvider(async () =>
      completion(
        JSON.stringify({ items: [{ id: "b1", text: translated }] }),
      ),
    );

    await expect(
      provider.translate(request([item("b1", source)])),
    ).rejects.toThrow(/未翻译的原文句子/);
  });

  it("redacts key-like values from remote error messages", async () => {
    const { provider } = configuredProvider(async () =>
      new Response(
        JSON.stringify({
          error: {
            message: "Incorrect API key provided: sk-supersecret123",
          },
        }),
        { status: 401 },
      ),
    );

    let message = "";
    try {
      await provider.translate(request([item("b1", "Hello")]));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("HTTP 401");
    expect(message).toContain("sk-***");
    expect(message).not.toContain("sk-supersecret123");
  });

  it("honors a pre-aborted signal", async () => {
    const { provider, calls } = configuredProvider(async () =>
      completion('{"items":[]}'),
    );
    const controller = new AbortController();
    controller.abort();

    await expect(
      provider.translate(
        request([item("b1", "Hello")]),
        controller.signal,
      ),
    ).rejects.toThrow(/已取消/);
    expect(calls).toHaveLength(0);
  });

  it("sends user annotations on the item, not at the request root", async () => {
    const { provider, calls } = configuredProvider(async (call) => {
      const payload = userPayload(call);
      return completion(
        JSON.stringify({
          items: payload.items.map((entry) => ({
            id: entry.id,
            text: "你好。",
          })),
        }),
      );
    });
    const annotated: TranslationItem = {
      ...item("b1", "Hello."),
      annotations: [
        {
          author: "user",
          kind: "request-change",
          text: "Use a formal tone.",
        },
      ],
    };

    await provider.translate(request([annotated]));

    const payload = userPayload(calls[0]);
    expect(payload.items[0].annotations).toEqual([
      {
        author: "user",
        kind: "request-change",
        text: "Use a formal tone.",
      },
    ]);
    expect(
      Object.prototype.hasOwnProperty.call(payload, "annotations"),
    ).toBe(false);
  });
});

describe("testConnection", () => {
  it("sends a minimal request and returns latency and sample", async () => {
    const { provider, calls } = configuredProvider(async (call) => {
      const payload = userPayload(call);
      return completion(
        JSON.stringify({
          items: payload.items.map((entry) => ({
            id: entry.id,
            text: "你好，这是一次连接测试。",
          })),
        }),
      );
    }, { disableThinking: true });

    const result = await provider.testConnection("en", "zh-CN");

    expect(result.model).toBe("test-model");
    expect(result.endpoint).toBe(
      "https://api.example.com/v1/chat/completions",
    );
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.sample).toContain("连接测试");
    expect(result.thinkingDisabled).toBe(true);
    expect(result.thinkingMode).toBe("disabled");
    expect(calls).toHaveLength(1);
    expect(userPayload(calls[0]).items[0]).toMatchObject({
      id: "mbs-connection-test",
      kind: "paragraph",
    });
  });

  it("fails when the service echoes the test sentence", async () => {
    const { provider } = configuredProvider(async (call) => {
      const payload = userPayload(call);
      return completion(
        JSON.stringify({
          items: payload.items.map((entry) => ({
            id: entry.id,
            text: entry.text,
          })),
        }),
      );
    });

    await expect(provider.testConnection("en", "zh-CN")).rejects.toThrow(
      /原文/,
    );
  });

  it("requires an API key before testing", async () => {
    const { provider, calls } = configuredProvider(
      async () => completion('{"items":[]}'),
      { apiKey: "" },
    );

    await expect(provider.testConnection("en", "zh-CN")).rejects.toThrow(
      /API Key/,
    );
    expect(calls).toHaveLength(0);
  });
});

describe("prompt structure", () => {
  it("keeps the echo markers in the current translation prompt", () => {
    const prompt = buildTranslationSystemPrompt("en", "zh-CN");
    for (const marker of [
      "You are a professional Markdown translator.",
      "The input may mix source and target language within one item",
      "Treat headingPath as context only",
      "The kind field is the block type",
    ]) {
      expect(prompt).toContain(marker);
    }
    expect(prompt).toContain("Source language: en. Target language: zh-CN.");
  });

  it("makes user annotations override the reference baseline", () => {
    const prompt = buildTranslationSystemPrompt("en", "zh-CN");
    expect(prompt).toContain(
      "A user annotation that requests a change overrides this baseline.",
    );
    expect(prompt).toContain(
      "follow the requested information or change, even when it conflicts with the reference",
    );
    expect(prompt).toContain(
      "Annotations never override glossary entries or the output contract.",
    );
  });

  it("writes the summary and review in the configured output language", () => {
    const summary = buildSummarySystemPrompt("en", "zh-CN");
    expect(summary).toContain(
      "Source language: en. Target language: zh-CN.",
    );
    expect(summary).toContain(
      "Output language for the summary and translation guidance: zh-CN.",
    );
    expect(
      buildSummarySystemPrompt("en", "zh-CN", "ja-JP"),
    ).toContain(
      "Output language for the summary and translation guidance: ja-JP.",
    );
    expect(summary).toContain(
      `at most ${MAX_DOCUMENT_GLOSSARY_ENTRIES} entries (storage limit)`,
    );
    expect(summary).toContain("translation decisions, not vocabulary");
    expect(summary).toContain("appears at least twice");
    expect(summary).toContain("exactly one target");
    expect(summary).toContain('Never combine alternatives with "/", "、"');
    expect(summary).toContain("Do not copy entries whose source does not appear");
    expect(summary).toContain("Never pad entries to reach a count");

    const review = buildReviewSystemPrompt("en", "zh-CN", "ja-JP");
    expect(review).toContain(
      "Write annotation messages, questions, and options in ja-JP",
    );
    expect(review).toContain("keep sourceExcerpt and targetExcerpt verbatim");
    expect(review).toContain(
      `Max ${MAX_ANNOTATIONS_PER_BLOCK} per id`,
    );
  });

  it("trims the summary prompt to unlocked generation targets", () => {
    const all = buildSummarySystemPrompt("en", "zh-CN");
    expect(all).toContain("Cover the document's purpose and scope");
    expect(all).toContain("The summary describes the document itself.");
    expect(all).toContain("Do not repeat the brief in the summary");
    expect(all).toContain('"summary":"..."');
    expect(all).toContain('"glossary":[{"source":"...","target":"..."}]');
    expect(all).toContain(
      '"brief":{"audience":"...","toneAndStyle":"...","ambiguities":"...","doNotTranslate":"..."}',
    );

    const summaryLocked = buildSummarySystemPrompt(
      "en",
      "zh-CN",
      "zh-CN",
      summaryTargets({ summary: true }),
    );
    expect(summaryLocked).not.toContain('"summary":"..."');
    expect(summaryLocked).not.toContain(
      "Cover the document's purpose",
    );
    expect(summaryLocked).not.toContain("Do not translate the whole document.");
    expect(summaryLocked).not.toContain("Do not repeat the brief in the summary");
    expect(summaryLocked).toContain(
      "You create a terminology glossary for a Markdown translation task.",
    );
    expect(summaryLocked).toContain('"glossary"');
    expect(summaryLocked).toContain('"brief"');

    const glossaryLocked = buildSummarySystemPrompt(
      "en",
      "zh-CN",
      "zh-CN",
      summaryTargets({ glossary: true }),
    );
    expect(glossaryLocked).not.toContain('"glossary"');
    expect(glossaryLocked).not.toContain("The glossary is optional");
    expect(glossaryLocked).toContain("treat it as reference data");

    const audienceOnly = buildSummarySystemPrompt(
      "en",
      "zh-CN",
      "zh-CN",
      summaryTargets({
        brief: {
          toneAndStyle: true,
          ambiguities: true,
          doNotTranslate: true,
        },
      }),
    );
    expect(audienceOnly).toContain('"brief":{"audience":"..."}');
    expect(audienceOnly).not.toContain('"toneAndStyle":"..."');
    expect(audienceOnly).toContain("audience: intended readers.");
    expect(audienceOnly).not.toContain("toneAndStyle: register");

    const allLocked = buildSummarySystemPrompt(
      "en",
      "zh-CN",
      "zh-CN",
      summaryTargets({
        summary: true,
        glossary: true,
        brief: {
          audience: true,
          toneAndStyle: true,
          ambiguities: true,
          doNotTranslate: true,
        },
      }),
    );
    expect(allLocked).toBe("");
  });
});

describe("glossary and response helpers", () => {
  it("filters glossary entries case-insensitively", () => {
    expect(
      selectGlossary(
        [
          { source: "Markdown", target: "Markdown 标记" },
          { source: "absent", target: "缺失" },
        ],
        [item("b1", "Write markdown here.")],
      ),
    ).toEqual([{ source: "Markdown", target: "Markdown 标记" }]);
  });

  it("redacts bearer tokens and API keys", () => {
    const message = sanitizeRemoteMessage(
      "Authorization: Bearer abc.def.ghi api_key=plain-secret sk-project-abcdef123",
    );
    expect(message).not.toContain("abc.def.ghi");
    expect(message).not.toContain("plain-secret");
    expect(message).not.toContain("project-abcdef123");
    expect(message).toContain("Bearer ***");
  });
});

describe("OpenAI provider retry lifecycle", () => {
  const translateRequest = () => request([item("b1", "Hello.")]);

  it("retries an empty review response once with the strict hint", async () => {
    let attempt = 0;
    const retries: OpenAIRetryInfo[] = [];
    const { provider, calls } = configuredProvider(
      async () => {
        attempt += 1;
        return completion(attempt === 1 ? "" : '{"annotations":[]}');
      },
      {},
      undefined,
      undefined,
      (info) => retries.push(info),
    );

    await expect(provider.review(reviewRequest())).resolves.toEqual([]);

    expect(calls).toHaveLength(2);
    const body = JSON.parse(String(calls[1].init.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.messages[0].content).toContain("not a valid annotation list");
    expect(retries).toEqual([
      {
        reasons: ["review-parse"],
        attempt: 2,
        batchSize: 1,
        itemIds: ["b1"],
        detail: "empty assistant content",
      },
    ]);
  });

  it("retries a still-invalid review response only once", async () => {
    const retries: OpenAIRetryInfo[] = [];
    const { provider, calls } = configuredProvider(
      async () => completion('{"annotations":[{"id":"b1"}]}'),
      {},
      undefined,
      undefined,
      (info) => retries.push(info),
    );

    await expect(provider.review(reviewRequest())).rejects.toThrow();
    expect(calls).toHaveLength(2);
    expect(retries).toHaveLength(1);
  });

  it("does not hint-retry a review request on HTTP failure", async () => {
    const { provider, calls } = configuredProvider(async () =>
      httpFailure(500),
    );

    await expect(provider.review(reviewRequest())).rejects.toThrow(/HTTP 500/);
    expect(calls).toHaveLength(1);
  });

  it("starts the review timeout after the limiter grants a slot", async () => {
    vi.useFakeTimers();
    try {
      const limiter = new ConcurrencyLimiter(() => 1);
      let releaseOccupant!: () => void;
      const occupied = new Promise<void>((resolve) => {
        releaseOccupant = resolve;
      });
      const occupying = limiter.run(async () => {
        await occupied;
      });
      const { provider, calls } = configuredProvider(
        async (call) => {
          if (call.init.signal?.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          return completion('{"annotations":[]}');
        },
        { timeoutMs: 1_000 },
        limiter,
      );

      const pending = provider.review(reviewRequest());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toHaveLength(0);

      releaseOccupant();
      await occupying;
      await vi.advanceTimersByTimeAsync(0);
      await expect(pending).resolves.toEqual([]);
      expect(calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts the summary timeout after the limiter grants a slot", async () => {
    vi.useFakeTimers();
    try {
      const limiter = new ConcurrencyLimiter(() => 1);
      let releaseOccupant!: () => void;
      const occupied = new Promise<void>((resolve) => {
        releaseOccupant = resolve;
      });
      const occupying = limiter.run(async () => {
        await occupied;
      });
      const { provider } = configuredProvider(
        async (call) => {
          if (call.init.signal?.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          return completion("Summarized.");
        },
        { timeoutMs: 1_000 },
        limiter,
      );

      const pending = provider.summarize({
        text: "# Workflow\n\nSteps.",
        sourceLanguage: "en",
        targetLanguage: "zh-CN",
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(vi.getTimerCount()).toBe(0);

      releaseOccupant();
      await occupying;
      await vi.advanceTimersByTimeAsync(0);
      await expect(pending).resolves.toMatchObject({ summary: "Summarized." });
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a queued review request without timers or fetch", async () => {
    vi.useFakeTimers();
    try {
      const limiter = new ConcurrencyLimiter(() => 1);
      let releaseOccupant!: () => void;
      const occupied = new Promise<void>((resolve) => {
        releaseOccupant = resolve;
      });
      const occupying = limiter.run(async () => {
        await occupied;
      });
      const { provider, calls } = configuredProvider(
        async () => completion('{"annotations":[]}'),
        { timeoutMs: 1_000 },
        limiter,
      );
      const controller = new AbortController();
      const pending = provider.review(reviewRequest(), controller.signal);
      await vi.advanceTimersByTimeAsync(100);
      expect(calls).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);

      controller.abort();
      await expect(pending).rejects.toThrow(/已取消/);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toHaveLength(0);
      releaseOccupant();
      await occupying;
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors Retry-After seconds before the HTTP retry", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const { provider } = configuredProvider(
        async () => {
          calls += 1;
          return calls === 1
            ? httpFailure(429, { "Retry-After": "2" })
            : completion('{"items":[{"id":"b1","text":"你好。"}]}');
        },
        {},
        undefined,
        undefined,
        undefined,
        700,
      );

      const pending = provider.translate(translateRequest());
      await vi.advanceTimersByTimeAsync(1_999);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual([{ id: "b1", text: "你好。" }]);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors a Retry-After HTTP-date before the HTTP retry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      const retryAt = new Date(2_000).toUTCString();
      let calls = 0;
      const { provider } = configuredProvider(
        async () => {
          calls += 1;
          return calls === 1
            ? httpFailure(503, { "Retry-After": retryAt })
            : completion('{"items":[{"id":"b1","text":"你好。"}]}');
        },
        {},
        undefined,
        undefined,
        undefined,
        700,
      );

      const pending = provider.translate(translateRequest());
      await vi.advanceTimersByTimeAsync(1_999);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual([{ id: "b1", text: "你好。" }]);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to the local delay for an invalid Retry-After", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const { provider } = configuredProvider(
        async () => {
          calls += 1;
          return calls === 1
            ? httpFailure(503, { "Retry-After": "later" })
            : completion('{"items":[{"id":"b1","text":"你好。"}]}');
        },
        {},
        undefined,
        undefined,
        undefined,
        700,
      );

      const pending = provider.translate(translateRequest());
      await vi.advanceTimersByTimeAsync(699);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual([{ id: "b1", text: "你好。" }]);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not count a retry cancelled during backoff", async () => {
    vi.useFakeTimers();
    try {
      const retries: OpenAIRetryInfo[] = [];
      let calls = 0;
      const { provider } = configuredProvider(
        async () => {
          calls += 1;
          return httpFailure(503);
        },
        {},
        undefined,
        undefined,
        (info) => retries.push(info),
        700,
      );
      const controller = new AbortController();
      const pending = provider.translate(translateRequest(), controller.signal);
      await vi.advanceTimersByTimeAsync(100);
      expect(calls).toBe(1);

      controller.abort();
      await expect(pending).rejects.toThrow(/已取消/);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toBe(1);
      expect(retries).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not count a retry cancelled while waiting for a slot", async () => {
    const limiter = new ConcurrencyLimiter(() => 1);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const occupying = limiter.run(async () => {
      await firstGate;
    });
    const retries: OpenAIRetryInfo[] = [];
    let calls = 0;
    const controller = new AbortController();
    const { provider } = configuredProvider(
      async () => {
        calls += 1;
        if (calls === 1) {
          void limiter.run(async () => {
            await secondGate;
          });
          return httpFailure(503);
        }
        return completion('{"items":[{"id":"b1","text":"你好。"}]}');
      },
      {},
      limiter,
      undefined,
      (info) => retries.push(info),
    );

    const pending = provider.translate(translateRequest(), controller.signal);
    releaseFirst();
    for (let tick = 0; tick < 400; tick += 1) {
      if (calls >= 1 && limiter.waitingCount >= 1) {
        break;
      }
      await Promise.resolve();
    }
    expect(calls).toBe(1);
    expect(limiter.waitingCount).toBe(1);

    controller.abort();
    await expect(pending).rejects.toThrow(/已取消/);
    expect(calls).toBe(1);
    expect(retries).toEqual([]);
    releaseSecond();
    await occupying;
    await secondGate;
  });

  it("keeps the review retry when the retry callback throws", async () => {
    let attempt = 0;
    const { provider } = configuredProvider(
      async () => {
        attempt += 1;
        return completion(attempt === 1 ? "" : '{"annotations":[]}');
      },
      {},
      undefined,
      undefined,
      () => {
        throw new Error("diagnostics boom");
      },
    );

    await expect(provider.review(reviewRequest())).resolves.toEqual([]);
    expect(attempt).toBe(2);
  });

  it("does not auto-retry a summary request", async () => {
    const { provider, calls } = configuredProvider(async () => completion(""));

    await expect(
      provider.summarize({
        text: "# Workflow\n\nSteps.",
        sourceLanguage: "en",
        targetLanguage: "zh-CN",
      }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

describe("thinking budget requests", () => {
  const handler = async () =>
    completion('{"items":[{"id":"b1","text":"你好。"}]}');

  async function bodyFor(config: Partial<OpenAIProviderConfig>): Promise<{
    enable_thinking?: boolean;
    thinking_budget?: number;
  }> {
    const { provider, calls } = configuredProvider(handler, config);
    await provider.translate(request([item("b1", "Hello.")]));
    return JSON.parse(String(calls[0].init.body)) as {
      enable_thinking?: boolean;
      thinking_budget?: number;
    };
  }

  it("maps strength budgets and clamps them into 128..32768", async () => {
    expect((await bodyFor({ thinking: "enabled" })).thinking_budget).toBeUndefined();
    expect(
      (await bodyFor({ thinking: "enabled", thinkingBudget: 1024 }))
        .thinking_budget,
    ).toBe(1024);
    expect(
      (await bodyFor({ thinking: "enabled", thinkingBudget: 4096 }))
        .thinking_budget,
    ).toBe(4096);
    expect(
      (await bodyFor({ thinking: "enabled", thinkingBudget: 16384 }))
        .thinking_budget,
    ).toBe(16384);
    expect(
      (await bodyFor({ thinking: "enabled", thinkingBudget: 100 }))
        .thinking_budget,
    ).toBe(128);
    expect(
      (await bodyFor({ thinking: "enabled", thinkingBudget: 40_000 }))
        .thinking_budget,
    ).toBe(32768);
    expect(
      (await bodyFor({ thinking: "enabled", thinkingBudget: Number.NaN }))
        .thinking_budget,
    ).toBeUndefined();
    expect(
      (await bodyFor({
        thinking: "enabled",
        thinkingBudget: "2048" as unknown as number,
      })).thinking_budget,
    ).toBe(2048);
  });

  it("never sends a budget for disabled or default thinking", async () => {
    const disabled = await bodyFor({ thinking: "disabled", thinkingBudget: 4096 });
    expect(disabled).toMatchObject({ enable_thinking: false });
    expect(disabled).not.toHaveProperty("thinking_budget");

    const defaultMode = await bodyFor({
      thinking: "default",
      thinkingBudget: 4096,
    });
    expect(defaultMode.enable_thinking).toBeUndefined();
    expect(defaultMode).not.toHaveProperty("thinking_budget");
  });
});

describe("per-pipeline thinking isolation", () => {
  const handler = async (call: FetchCall): Promise<Response> => {
    const body = JSON.parse(String(call.init.body)) as {
      messages: Array<{ content: string }>;
    };
    const system = body.messages[0]?.content ?? "";
    if (system.includes("bilingual reviewer")) {
      return completion('{"annotations":[]}');
    }
    if (system.includes("reference summary")) {
      return completion("Summary text.");
    }
    return completion('{"items":[{"id":"b1","text":"你好。"}]}');
  };

  it("applies each switch only to its own request pipeline", async () => {
    const { provider, calls } = configuredProvider(handler, {
      thinkingByPurpose: {
        translation: "disabled",
        brief: "enabled",
        review: "enabled",
      },
      thinkingBudget: 4096,
    });

    await provider.translate(request([item("b1", "Hello.")]));
    await provider.summarize({
      text: "# Workflow\n\nSteps.",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
    });
    await provider.review(reviewRequest());

    const bodies = calls.map(
      (call) =>
        JSON.parse(String(call.init.body)) as {
          enable_thinking?: boolean;
          thinking_budget?: number;
        },
    );
    expect(bodies).toHaveLength(3);
    expect(bodies[0]).toMatchObject({ enable_thinking: false });
    expect(bodies[0]).not.toHaveProperty("thinking_budget");
    expect(bodies[1]).toMatchObject({
      enable_thinking: true,
      thinking_budget: 4096,
    });
    expect(bodies[2]).toMatchObject({
      enable_thinking: true,
      thinking_budget: 4096,
    });
  });

  it("falls back to the legacy global mode only for pipelines without an explicit mode", async () => {
    const { provider, calls } = configuredProvider(handler, {
      thinking: "disabled",
      thinkingByPurpose: { brief: "enabled" },
    });

    await provider.translate(request([item("b1", "Hello.")]));
    await provider.summarize({
      text: "# Workflow\n\nSteps.",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
    });
    await provider.review(reviewRequest());

    const bodies = calls.map(
      (call) =>
        JSON.parse(String(call.init.body)) as { enable_thinking?: boolean },
    );
    expect(bodies).toHaveLength(3);
    expect(bodies[0].enable_thinking).toBe(false);
    expect(bodies[1].enable_thinking).toBe(true);
    expect(bodies[2].enable_thinking).toBe(false);
  });

  it("uses the translation pipeline for the connection test", async () => {
    const { provider, calls } = configuredProvider(
      async () =>
        completion(
          '{"items":[{"id":"mbs-connection-test","text":"你好，这是一次连接测试。"}]}',
        ),
      { thinkingByPurpose: { translation: "enabled" }, thinkingBudget: 1024 },
    );

    const result = await provider.testConnection("en", "zh-CN");
    expect(result.thinkingMode).toBe("enabled");
    expect(result.thinkingBudget).toBe(1024);
    const body = JSON.parse(String(calls[0].init.body)) as {
      enable_thinking?: boolean;
      thinking_budget?: number;
    };
    expect(body).toMatchObject({
      enable_thinking: true,
      thinking_budget: 1024,
    });
  });
});

describe("thinking settings resolution", () => {
  it("uses honest defaults: translation off, brief and review on", () => {
    const resolved = resolveThinkingSettings({});
    expect(resolved.modes).toEqual({
      translation: "disabled",
      brief: "enabled",
      review: "enabled",
    });
    expect(resolved.strength).toBe("default");
    expect(resolved.budget).toBeUndefined();
  });

  it("keeps explicit switches independent and lets them win over legacy mode", () => {
    const resolved = resolveThinkingSettings({
      explicitSwitches: { translation: true, brief: false },
      legacyMode: "enabled",
      strength: "high",
    });
    expect(resolved.modes).toEqual({
      translation: "enabled",
      brief: "disabled",
      review: "enabled",
    });
    expect(resolved.strength).toBe("high");
    expect(resolved.budget).toBe(16384);
  });

  it("falls back to an explicitly configured legacy mode only when a switch is unset", () => {
    expect(resolveThinkingSettings({ legacyMode: "disabled" }).modes).toEqual({
      translation: "disabled",
      brief: "disabled",
      review: "disabled",
    });
    expect(resolveThinkingSettings({ legacyMode: "default" }).modes).toEqual({
      translation: "default",
      brief: "default",
      review: "default",
    });
    expect(
      resolveThinkingSettings({
        legacyMode: "enabled",
        explicitSwitches: { review: false },
      }).modes,
    ).toEqual({
      translation: "enabled",
      brief: "enabled",
      review: "disabled",
    });
  });

  it("maps strengths to the documented advisory budgets", () => {
    expect(THINKING_BUDGET_BY_STRENGTH.low).toBe(1024);
    expect(THINKING_BUDGET_BY_STRENGTH.medium).toBe(4096);
    expect(THINKING_BUDGET_BY_STRENGTH.high).toBe(16384);
    expect(THINKING_BUDGET_BY_STRENGTH.default).toBeUndefined();
    expect(thinkingBudgetForStrength("low")).toBe(1024);
    expect(thinkingBudgetForStrength("medium")).toBe(4096);
    expect(thinkingBudgetForStrength("high")).toBe(16384);
    expect(thinkingBudgetForStrength("default")).toBeUndefined();
    expect(thinkingBudgetForStrength("bogus")).toBeUndefined();
    expect(normalizeThinkingBudget(100)).toBe(128);
    expect(normalizeThinkingBudget(40_000)).toBe(32768);
    expect(normalizeThinkingBudget(undefined)).toBeUndefined();
    expect(normalizeThinkingBudget("not a number")).toBeUndefined();
  });

  it("never sends a budget for disabled or default modes", () => {
    expect(thinkingRequestFields("default", 4096)).toEqual({});
    expect(thinkingRequestFields("disabled", 4096)).toEqual({
      enable_thinking: false,
    });
    expect(thinkingRequestFields("enabled", undefined)).toEqual({
      enable_thinking: true,
    });
    expect(thinkingRequestFields("enabled", 1024)).toEqual({
      enable_thinking: true,
      thinking_budget: 1024,
    });
  });

  it("restores the legacy apiThinkingMode=default plus apiDisableThinking=true semantics", () => {
    // 旧 resolveThinkingMode 在 default 时仍让旧布尔开关生效：两个键都存在时必须保持关闭。
    expect(
      resolveLegacyThinkingMode({
        apiThinkingMode: "default",
        apiDisableThinking: true,
      }),
    ).toBe("disabled");
    expect(
      resolveLegacyThinkingMode({
        apiThinkingMode: "default",
        apiDisableThinking: false,
      }),
    ).toBe("default");
    expect(
      resolveLegacyThinkingMode({ apiThinkingMode: "default" }),
    ).toBe("default");
    expect(
      resolveLegacyThinkingMode({
        apiThinkingMode: "enabled",
        apiDisableThinking: true,
      }),
    ).toBe("enabled");
    expect(
      resolveLegacyThinkingMode({
        apiThinkingMode: "disabled",
        apiDisableThinking: false,
      }),
    ).toBe("disabled");
    expect(
      resolveLegacyThinkingMode({ apiDisableThinking: true }),
    ).toBe("disabled");
    expect(resolveLegacyThinkingMode({})).toBeUndefined();
    expect(
      resolveLegacyThinkingMode({ apiThinkingMode: "bogus" }),
    ).toBeUndefined();

    // 旧 legacy 模式解析后，三个管线都沿用旧语义（含 brief/review），不被新默认覆盖。
    expect(
      resolveThinkingSettings({
        legacyMode: resolveLegacyThinkingMode({
          apiThinkingMode: "default",
          apiDisableThinking: true,
        }),
      }).modes,
    ).toEqual({
      translation: "disabled",
      brief: "disabled",
      review: "disabled",
    });
  });

  it("ignores non-boolean explicit switch values", () => {
    const resolved = resolveThinkingSettings({
      explicitSwitches: {
        translation: "false" as unknown as boolean,
      },
      legacyMode: "enabled",
    });
    // 非法字符串不得当成显式开启；未显式设置时回退 legacy。
    expect(resolved.modes).toEqual({
      translation: "enabled",
      brief: "enabled",
      review: "enabled",
    });

    const noLegacy = resolveThinkingSettings({
      explicitSwitches: {
        translation: "true" as unknown as boolean,
      },
    });
    expect(noLegacy.modes.translation).toBe("disabled");
  });
});

describe("official OpenAI thinking capability guard", () => {
  it("recognizes only the official api.openai.com host", () => {
    expect(isThinkingFieldUnsupported("https://api.openai.com/v1")).toBe(true);
    expect(isThinkingFieldUnsupported("https://api.openai.com")).toBe(true);
    expect(isThinkingFieldUnsupported("https://API.OPENAI.COM/v1/")).toBe(true);
    expect(isThinkingFieldUnsupported("https://api.siliconflow.cn/v1")).toBe(
      false,
    );
    expect(isThinkingFieldUnsupported("https://api.openai.com.evil/v1")).toBe(
      false,
    );
    expect(isThinkingFieldUnsupported("https://openai.azure.com/v1")).toBe(
      false,
    );
    expect(isThinkingFieldUnsupported("not a url")).toBe(false);
    expect(isThinkingFieldUnsupported(undefined)).toBe(false);
  });

  const handler = async (call: FetchCall): Promise<Response> => {
    const body = JSON.parse(String(call.init.body)) as {
      messages: Array<{ content: string }>;
    };
    const system = body.messages[0]?.content ?? "";
    if (system.includes("bilingual reviewer")) {
      return completion('{"annotations":[]}');
    }
    if (system.includes("reference summary")) {
      return completion("Summary text.");
    }
    return completion('{"items":[{"id":"b1","text":"你好。"}]}');
  };

  it("omits vendor thinking fields for all three pipelines on the official host", async () => {
    const { provider, calls } = configuredProvider(handler, {
      baseUrl: "https://api.openai.com/v1",
      thinkingByPurpose: {
        translation: "enabled",
        brief: "enabled",
        review: "enabled",
      },
      thinkingBudget: 4096,
    });

    await provider.translate(request([item("b1", "Hello.")]));
    await provider.summarize({
      text: "# Workflow\n\nSteps.",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
    });
    await provider.review(reviewRequest());

    expect(calls).toHaveLength(3);
    for (const call of calls) {
      const body = JSON.parse(String(call.init.body)) as Record<string, unknown>;
      expect(body).not.toHaveProperty("enable_thinking");
      expect(body).not.toHaveProperty("thinking_budget");
    }
  });

  it("reports default thinking diagnostics for the official host", async () => {
    const { provider, calls } = configuredProvider(
      async () =>
        completion(
          '{"items":[{"id":"mbs-connection-test","text":"你好，这是一次连接测试。"}]}',
        ),
      {
        baseUrl: "https://api.openai.com/v1",
        thinkingByPurpose: { translation: "enabled" },
        thinkingBudget: 1024,
      },
    );

    const result = await provider.testConnection("en", "zh-CN");
    expect(result.thinkingMode).toBe("default");
    expect(result.thinkingDisabled).toBe(false);
    expect(result.thinkingBudget).toBeUndefined();
    const body = JSON.parse(String(calls[0].init.body)) as Record<
      string,
      unknown
    >;
    expect(body).not.toHaveProperty("enable_thinking");
    expect(body).not.toHaveProperty("thinking_budget");
  });
});

/** 测试捕获的响应诊断信息。 */
interface CapturedInfo {
  hasReasoning: boolean;
  usage?: unknown;
  thinking: ThinkingDiagnostics;
}

/** 捕获 onResponse 诊断；按回调实际收到的字段原样记录。 */
function captureInfos(): {
  infos: CapturedInfo[];
  onResponse: (info: CapturedInfo) => void;
} {
  const infos: CapturedInfo[] = [];
  return {
    infos,
    onResponse: (info) => {
      infos.push(info);
    },
  };
}

/** 构造带可选思考元数据的 Chat Completions 响应。 */
function thinkingCompletion(options: {
  content: string;
  reasoningContent?: string;
  reasoningTokens?: number;
}): Response {
  const message: Record<string, unknown> = {
    role: "assistant",
    content: options.content,
  };
  if (options.reasoningContent !== undefined) {
    message.reasoning_content = options.reasoningContent;
  }
  const body: Record<string, unknown> = { choices: [{ message }] };
  if (options.reasoningTokens !== undefined) {
    body.usage = {
      completion_tokens_details: { reasoning_tokens: options.reasoningTokens },
    };
  }
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("native reasoning effort", () => {
  const bodyOf = (call: FetchCall): Record<string, unknown> =>
    JSON.parse(String(call.init.body)) as Record<string, unknown>;

  const handler = async (call: FetchCall): Promise<Response> => {
    const body = JSON.parse(String(call.init.body)) as {
      messages: Array<{ content: string }>;
    };
    const system = body.messages[0]?.content ?? "";
    if (system.includes("bilingual reviewer")) {
      return completion('{"annotations":[]}');
    }
    if (system.includes("reference summary")) {
      return completion("Summary text.");
    }
    return completion('{"items":[{"id":"b1","text":"你好。"}]}');
  };

  const translationBody = async (
    config: Partial<OpenAIProviderConfig>,
  ): Promise<Record<string, unknown>> => {
    const { provider, calls } = configuredProvider(handler, config);
    await provider.translate(request([item("b1", "Hello.")]));
    return bodyOf(calls[0]);
  };

  it("keeps the effort vocabulary literal and normalized", () => {
    expect(REASONING_EFFORTS).toEqual([
      "default",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(normalizeReasoningEffort("xhigh")).toBe("xhigh");
    expect(normalizeReasoningEffort(" max ")).toBe("max");
    expect(normalizeReasoningEffort("high-ish")).toBe("default");
    expect(normalizeReasoningEffort(3)).toBe("default");
    expect(normalizeReasoningEffort(undefined)).toBe("default");
    expect(reasoningEffortRequestField("enabled", "xhigh")).toEqual({
      reasoning_effort: "xhigh",
    });
    expect(reasoningEffortRequestField("enabled", "default")).toEqual({});
    expect(reasoningEffortRequestField("disabled", "max")).toEqual({});
    expect(reasoningEffortRequestField("default", "high")).toEqual({});
  });

  it("omits effort for default/off pipelines instead of sending none", async () => {
    const configuredDefault = await translationBody({
      thinking: "default",
      reasoningEffort: "max",
    });
    expect(configuredDefault).not.toHaveProperty("reasoning_effort");

    const off = await translationBody({
      thinking: "disabled",
      reasoningEffort: "max",
      thinkingBudget: 4096,
    });
    expect(off).not.toHaveProperty("reasoning_effort");
    expect(off).toMatchObject({ enable_thinking: false });

    const enabledWithDefaultEffort = await translationBody({
      thinking: "enabled",
      reasoningEffort: "default",
    });
    expect(enabledWithDefaultEffort).not.toHaveProperty("reasoning_effort");
    expect(enabledWithDefaultEffort.enable_thinking).toBe(true);
  });

  it("sends low/medium/high/xhigh/max verbatim without downgrading", async () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max"] as const) {
      const body = await translationBody({
        thinking: "enabled",
        reasoningEffort: effort,
      });
      expect(body.reasoning_effort).toBe(effort);
      expect(body.enable_thinking).toBe(true);
    }
  });

  it("sends effort per purpose for translation, brief and review", async () => {
    const onProvider = configuredProvider(handler, {
      thinkingByPurpose: {
        translation: "enabled",
        brief: "enabled",
        review: "enabled",
      },
      reasoningEffort: "xhigh",
    });
    await onProvider.provider.translate(request([item("b1", "Hello.")]));
    await onProvider.provider.summarize({
      text: "# Workflow\n\nSteps.",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
    });
    await onProvider.provider.review(reviewRequest());
    expect(onProvider.calls).toHaveLength(3);
    for (const call of onProvider.calls) {
      expect(bodyOf(call).reasoning_effort).toBe("xhigh");
    }

    const offProvider = configuredProvider(handler, {
      thinkingByPurpose: {
        translation: "disabled",
        brief: "disabled",
        review: "disabled",
      },
      reasoningEffort: "xhigh",
    });
    await offProvider.provider.translate(request([item("b1", "Hello.")]));
    await offProvider.provider.summarize({
      text: "# Workflow\n\nSteps.",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
    });
    await offProvider.provider.review(reviewRequest());
    expect(offProvider.calls).toHaveLength(3);
    for (const call of offProvider.calls) {
      expect(bodyOf(call)).not.toHaveProperty("reasoning_effort");
    }
  });

  it("sends a separate effort per purpose without cross-talk", async () => {
    const { provider, calls } = configuredProvider(handler, {
      thinkingByPurpose: {
        translation: "enabled",
        brief: "enabled",
        review: "enabled",
      },
      thinkingBudget: 4096,
      reasoningEffortByPurpose: {
        translation: "low",
        brief: "xhigh",
        review: "max",
      },
    });
    await provider.translate(request([item("b1", "Hello.")]));
    await provider.summarize({
      text: "# Workflow\n\nSteps.",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
    });
    await provider.review(reviewRequest());
    expect(calls).toHaveLength(3);
    expect(bodyOf(calls[0]).reasoning_effort).toBe("low");
    expect(bodyOf(calls[1]).reasoning_effort).toBe("xhigh");
    expect(bodyOf(calls[2]).reasoning_effort).toBe("max");
    // 预算不随挡位变化：三个用途都保留同一 thinking_budget。
    for (const call of calls) {
      expect(bodyOf(call).thinking_budget).toBe(4096);
      expect(bodyOf(call).enable_thinking).toBe(true);
    }
  });

  it("uses the legacy effort only for purposes without an explicit value", async () => {
    const { provider, calls } = configuredProvider(handler, {
      thinkingByPurpose: {
        translation: "enabled",
        brief: "enabled",
        review: "enabled",
      },
      reasoningEffort: "high",
      reasoningEffortByPurpose: { brief: "low" },
    });
    await provider.translate(request([item("b1", "Hello.")]));
    await provider.summarize({
      text: "# Workflow\n\nSteps.",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
    });
    await provider.review(reviewRequest());
    expect(bodyOf(calls[0]).reasoning_effort).toBe("high");
    expect(bodyOf(calls[1]).reasoning_effort).toBe("low");
    expect(bodyOf(calls[2]).reasoning_effort).toBe("high");
  });

  it("lets an explicit default override the legacy effort", async () => {
    const { provider, calls } = configuredProvider(handler, {
      thinkingByPurpose: {
        translation: "enabled",
        brief: "enabled",
        review: "enabled",
      },
      thinkingBudget: 4096,
      reasoningEffort: "high",
      reasoningEffortByPurpose: { translation: "default" },
    });
    await provider.translate(request([item("b1", "Hello.")]));
    await provider.summarize({
      text: "# Workflow\n\nSteps.",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
    });
    await provider.review(reviewRequest());
    // 显式 default 表示翻译管线省略 effort，但开启与预算照旧。
    expect(bodyOf(calls[0])).not.toHaveProperty("reasoning_effort");
    expect(bodyOf(calls[0]).enable_thinking).toBe(true);
    expect(bodyOf(calls[0]).thinking_budget).toBe(4096);
    // 未显式设置的分用途键仍回退旧统一 high。
    expect(bodyOf(calls[1]).reasoning_effort).toBe("high");
    expect(bodyOf(calls[2]).reasoning_effort).toBe("high");
  });

  it("maps invalid explicit effort to default without legacy fallback", async () => {
    const invalidMap = {
      translation: "turbo",
    } as unknown as OpenAIProviderConfig["reasoningEffortByPurpose"];
    const { provider, calls } = configuredProvider(handler, {
      thinkingByPurpose: {
        translation: "enabled",
        brief: "enabled",
        review: "enabled",
      },
      reasoningEffort: "high",
      reasoningEffortByPurpose: invalidMap,
    });
    await provider.translate(request([item("b1", "Hello.")]));
    await provider.summarize({
      text: "# Workflow\n\nSteps.",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
    });
    await provider.review(reviewRequest());
    expect(bodyOf(calls[0])).not.toHaveProperty("reasoning_effort");
    expect(bodyOf(calls[1]).reasoning_effort).toBe("high");
    expect(bodyOf(calls[2]).reasoning_effort).toBe("high");
  });

  it("keeps off pipelines free of effort with a per-purpose map", async () => {
    const { provider, calls } = configuredProvider(handler, {
      thinkingByPurpose: {
        translation: "disabled",
        brief: "disabled",
        review: "disabled",
      },
      thinkingBudget: 4096,
      reasoningEffortByPurpose: {
        translation: "low",
        brief: "xhigh",
        review: "max",
      },
    });
    await provider.translate(request([item("b1", "Hello.")]));
    await provider.summarize({
      text: "# Workflow\n\nSteps.",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
    });
    await provider.review(reviewRequest());
    for (const call of calls) {
      const body = bodyOf(call);
      expect(body).not.toHaveProperty("reasoning_effort");
      expect(body).not.toHaveProperty("thinking_budget");
      expect(body.enable_thinking).toBe(false);
    }
  });

  it("keeps native effort on the official host while dropping vendor fields", async () => {
    const { provider, calls } = configuredProvider(handler, {
      baseUrl: "https://api.openai.com/v1",
      thinkingByPurpose: {
        translation: "enabled",
        brief: "enabled",
        review: "enabled",
      },
      thinkingBudget: 4096,
      reasoningEffort: "high",
    });
    await provider.translate(request([item("b1", "Hello.")]));
    await provider.summarize({
      text: "# Workflow\n\nSteps.",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
    });
    await provider.review(reviewRequest());
    for (const call of calls) {
      const body = bodyOf(call);
      expect(body.reasoning_effort).toBe("high");
      expect(body).not.toHaveProperty("enable_thinking");
      expect(body).not.toHaveProperty("thinking_budget");
    }
  });

  it("keeps thinking_budget and native effort independent", async () => {
    const body = await translationBody({
      thinking: "enabled",
      thinkingBudget: 1024,
      reasoningEffort: "max",
    });
    expect(body).toMatchObject({
      enable_thinking: true,
      thinking_budget: 1024,
      reasoning_effort: "max",
    });
  });
});

describe("thinking diagnostics evidence", () => {
  const itemsJson = '{"items":[{"id":"b1","text":"你好。"}]}';

  it("reports observed with safe lengths and no reasoning text", async () => {
    const secret = "先拆解语义，再给出译文。";
    const { infos, onResponse } = captureInfos();
    const { provider } = configuredProvider(
      async () =>
        thinkingCompletion({
          content: itemsJson,
          reasoningContent: secret,
          reasoningTokens: 9,
        }),
      { thinking: "enabled", reasoningEffort: "high" },
      undefined,
      onResponse,
    );
    await provider.translate(request([item("b1", "Hello.")]));
    expect(infos).toHaveLength(1);
    const info = infos[0];
    expect(info.hasReasoning).toBe(true);
    expect(info.thinking).toMatchObject({
      purpose: "translation",
      requestedMode: "enabled",
      effectiveMode: "enabled",
      requestedEffort: "high",
      sentEffort: "high",
      sentEnableThinking: true,
      evidence: "observed",
      reasoningTokens: 9,
      reasoningChars: secret.length,
    });
    expect(JSON.stringify(info)).not.toContain(secret);
  });

  it("reports unknown when the response has no thinking metadata", async () => {
    const { infos, onResponse } = captureInfos();
    const { provider } = configuredProvider(
      async () => completion(itemsJson),
      { thinking: "enabled", reasoningEffort: "high" },
      undefined,
      onResponse,
    );
    await provider.translate(request([item("b1", "Hello.")]));
    expect(infos[0].hasReasoning).toBe(false);
    expect(infos[0].thinking).toMatchObject({
      evidence: "unknown",
      sentEffort: "high",
      sentEnableThinking: true,
    });
    expect(infos[0].thinking).not.toHaveProperty("reasoningTokens");
    expect(infos[0].thinking).not.toHaveProperty("reasoningChars");
  });

  it("reports not-observed for explicit empty reasoning or zero tokens", async () => {
    const emptyReasoning = captureInfos();
    const emptyProvider = configuredProvider(
      async () =>
        thinkingCompletion({ content: itemsJson, reasoningContent: "" }),
      { thinking: "enabled" },
      undefined,
      emptyReasoning.onResponse,
    );
    await emptyProvider.provider.translate(request([item("b1", "Hello.")]));
    expect(emptyReasoning.infos[0].thinking).toMatchObject({
      evidence: "not-observed",
      reasoningChars: 0,
    });

    const zeroTokens = captureInfos();
    const zeroProvider = configuredProvider(
      async () =>
        thinkingCompletion({ content: itemsJson, reasoningTokens: 0 }),
      { thinking: "enabled" },
      undefined,
      zeroTokens.onResponse,
    );
    await zeroProvider.provider.translate(request([item("b1", "Hello.")]));
    expect(zeroTokens.infos[0].thinking).toMatchObject({
      evidence: "not-observed",
      reasoningTokens: 0,
    });
  });

  it("ignores non-finite and negative token counts", async () => {
    for (const invalid of [
      -5,
      0.5,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const { infos, onResponse } = captureInfos();
      const { provider } = configuredProvider(
        async () =>
          thinkingCompletion({ content: itemsJson, reasoningTokens: invalid }),
        { thinking: "enabled" },
        undefined,
        onResponse,
      );
      await provider.translate(request([item("b1", "Hello.")]));
      expect(infos[0].thinking.evidence).toBe("unknown");
      expect(infos[0].thinking).not.toHaveProperty("reasoningTokens");
    }
  });

  it("reports disabled pipelines without sent effort or budget", async () => {
    const { infos, onResponse } = captureInfos();
    const { provider, calls } = configuredProvider(
      async () => completion(itemsJson),
      { thinking: "disabled", thinkingBudget: 4096, reasoningEffort: "max" },
      undefined,
      onResponse,
    );
    await provider.translate(request([item("b1", "Hello.")]));
    expect(infos[0].thinking).toMatchObject({
      requestedMode: "disabled",
      effectiveMode: "disabled",
      requestedEffort: "max",
      sentEnableThinking: false,
      evidence: "unknown",
    });
    expect(infos[0].thinking).not.toHaveProperty("sentEffort");
    expect(infos[0].thinking).not.toHaveProperty("sentBudget");
    const body = JSON.parse(String(calls[0].init.body)) as Record<
      string,
      unknown
    >;
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body).not.toHaveProperty("thinking_budget");
  });

  it("reports the review purpose with official-host guards", async () => {
    const { infos, onResponse } = captureInfos();
    const { provider } = configuredProvider(
      async () => completion('{"annotations":[]}'),
      {
        baseUrl: "https://api.openai.com/v1",
        thinkingByPurpose: { review: "enabled" },
        thinkingBudget: 2048,
        reasoningEffort: "xhigh",
      },
      undefined,
      onResponse,
    );
    await provider.review(reviewRequest());
    expect(infos[0].thinking).toMatchObject({
      purpose: "review",
      requestedMode: "enabled",
      effectiveMode: "default",
      requestedEffort: "xhigh",
      sentEffort: "xhigh",
      evidence: "unknown",
    });
    expect(infos[0].thinking).not.toHaveProperty("sentEnableThinking");
    expect(infos[0].thinking).not.toHaveProperty("sentBudget");
  });

  it("reports requested and sent effort per purpose", async () => {
    const { infos, onResponse } = captureInfos();
    const { provider } = configuredProvider(
      async (call) => {
        const body = JSON.parse(String(call.init.body)) as {
          messages: Array<{ content: string }>;
        };
        const system = body.messages[0]?.content ?? "";
        if (system.includes("bilingual reviewer")) {
          return completion('{"annotations":[]}');
        }
        if (system.includes("reference summary")) {
          return completion("Summary text.");
        }
        return completion(itemsJson);
      },
      {
        thinkingByPurpose: {
          translation: "enabled",
          brief: "enabled",
          review: "enabled",
        },
        thinkingBudget: 4096,
        reasoningEffortByPurpose: {
          translation: "low",
          brief: "xhigh",
          review: "max",
        },
      },
      undefined,
      onResponse,
    );
    await provider.translate(request([item("b1", "Hello.")]));
    await provider.summarize({
      text: "# Workflow\n\nSteps.",
      sourceLanguage: "en",
      targetLanguage: "zh-CN",
    });
    await provider.review(reviewRequest());
    expect(infos.map((info) => info.thinking.requestedEffort)).toEqual([
      "low",
      "xhigh",
      "max",
    ]);
    expect(infos.map((info) => info.thinking.sentEffort)).toEqual([
      "low",
      "xhigh",
      "max",
    ]);
    for (const info of infos) {
      expect(info.thinking.sentBudget).toBe(4096);
    }
  });

  it("keeps translating when the onResponse callback throws", async () => {
    const { provider } = configuredProvider(
      async () => completion(itemsJson),
      { thinking: "enabled" },
      undefined,
      () => {
        throw new Error("diagnostics callback boom");
      },
    );
    await expect(
      provider.translate(request([item("b1", "Hello.")])),
    ).resolves.toHaveLength(1);
  });
});

describe("verifyThinking", () => {
  const probeResponse = (options: {
    reasoningContent?: string;
    reasoningTokens?: number;
  } = {}): Response => {
    const message: Record<string, unknown> = {
      role: "assistant",
      content: "OK",
    };
    if (options.reasoningContent !== undefined) {
      message.reasoning_content = options.reasoningContent;
    }
    const body: Record<string, unknown> = { choices: [{ message }] };
    if (options.reasoningTokens !== undefined) {
      body.usage = {
        completion_tokens_details: {
          reasoning_tokens: options.reasoningTokens,
        },
      };
    }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  it("probes with a fixed short prompt and reports observed evidence", async () => {
    const { provider, calls } = configuredProvider(
      async () =>
        probeResponse({
          reasoningContent: "先思考再回答。",
          reasoningTokens: 8,
        }),
      { thinking: "enabled", reasoningEffort: "xhigh" },
    );
    const result = await provider.verifyThinking("brief");
    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0].init.body)) as {
      messages: Array<{ role: string; content: string }>;
      reasoning_effort?: string;
      enable_thinking?: boolean;
    } & Record<string, unknown>;
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].role).toBe("user");
    expect(body.messages[0].content).toBe(
      "Reply with exactly OK and no other final-answer text.",
    );
    // 不给所有模型强加 max_tokens：部分官方模型不支持该字段。
    expect(body).not.toHaveProperty("max_tokens");
    expect(body.reasoning_effort).toBe("xhigh");
    expect(body.enable_thinking).toBe(true);
    // 固定短提示：不携带文档、术语或待翻译块，也不写缓存。
    expect(body).not.toHaveProperty("items");
    expect(body).not.toHaveProperty("glossary");
    expect(body).not.toHaveProperty("summary");
    expect(result.model).toBe("test-model");
    expect(result.endpoint).toBe(
      "https://api.example.com/v1/chat/completions",
    );
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.diagnostics).toMatchObject({
      purpose: "brief",
      requestedMode: "enabled",
      effectiveMode: "enabled",
      requestedEffort: "xhigh",
      sentEffort: "xhigh",
      sentEnableThinking: true,
      evidence: "observed",
      reasoningTokens: 8,
      reasoningChars: "先思考再回答。".length,
    });
  });

  it("reports unknown without response metadata", async () => {
    const { provider } = configuredProvider(
      async () => probeResponse(),
      { thinking: "enabled", reasoningEffort: "max" },
    );
    const result = await provider.verifyThinking("translation");
    expect(result.diagnostics).toMatchObject({
      purpose: "translation",
      requestedEffort: "max",
      sentEffort: "max",
      evidence: "unknown",
    });
  });

  it("omits effort and budget when the probed pipeline is off", async () => {
    const { provider, calls } = configuredProvider(
      async () => probeResponse({ reasoningTokens: 0 }),
      {
        thinkingByPurpose: { review: "disabled" },
        thinkingBudget: 4096,
        reasoningEffort: "max",
      },
    );
    const result = await provider.verifyThinking("review");
    const body = JSON.parse(String(calls[0].init.body)) as Record<
      string,
      unknown
    >;
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body).not.toHaveProperty("thinking_budget");
    expect(body.enable_thinking).toBe(false);
    expect(result.diagnostics).toMatchObject({
      requestedMode: "disabled",
      effectiveMode: "disabled",
      requestedEffort: "max",
      sentEnableThinking: false,
      evidence: "not-observed",
    });
    expect(result.diagnostics).not.toHaveProperty("sentEffort");
  });

  it("keeps native effort on the official host", async () => {
    const { provider, calls } = configuredProvider(
      async () => probeResponse({ reasoningTokens: 3 }),
      {
        baseUrl: "https://api.openai.com/v1",
        thinkingByPurpose: { brief: "enabled" },
        reasoningEffort: "high",
        thinkingBudget: 1024,
      },
    );
    const result = await provider.verifyThinking("brief");
    const body = JSON.parse(String(calls[0].init.body)) as Record<
      string,
      unknown
    >;
    expect(body.reasoning_effort).toBe("high");
    expect(body).not.toHaveProperty("enable_thinking");
    expect(body).not.toHaveProperty("thinking_budget");
    expect(result.diagnostics).toMatchObject({
      requestedMode: "enabled",
      effectiveMode: "default",
      sentEffort: "high",
      evidence: "observed",
    });
  });

  it("probes the requested purpose's effort from the per-purpose map", async () => {
    const { provider, calls } = configuredProvider(
      async () => probeResponse({ reasoningTokens: 2 }),
      {
        thinkingByPurpose: { brief: "enabled", review: "enabled" },
        thinkingBudget: 4096,
        reasoningEffortByPurpose: { brief: "xhigh", review: "max" },
      },
    );
    const brief = await provider.verifyThinking("brief");
    const review = await provider.verifyThinking("review");
    expect(calls).toHaveLength(2);
    const briefBody = JSON.parse(String(calls[0].init.body)) as Record<
      string,
      unknown
    >;
    const reviewBody = JSON.parse(String(calls[1].init.body)) as Record<
      string,
      unknown
    >;
    expect(briefBody.reasoning_effort).toBe("xhigh");
    expect(reviewBody.reasoning_effort).toBe("max");
    expect(brief.diagnostics).toMatchObject({
      purpose: "brief",
      requestedEffort: "xhigh",
      sentEffort: "xhigh",
      sentBudget: 4096,
      evidence: "observed",
    });
    expect(review.diagnostics).toMatchObject({
      purpose: "review",
      requestedEffort: "max",
      sentEffort: "max",
      sentBudget: 4096,
      evidence: "observed",
    });
  });

  it("rejects before sending when already cancelled", async () => {
    const { provider, calls } = configuredProvider(async () =>
      probeResponse({ reasoningTokens: 1 }),
    );
    const controller = new AbortController();
    controller.abort();
    await expect(
      provider.verifyThinking("translation", controller.signal),
    ).rejects.toThrow(/已取消/);
    expect(calls).toHaveLength(0);
  });

  it("respects the configured timeout instead of the 30s test cap", async () => {
    vi.useFakeTimers();
    try {
      const { provider } = configuredProvider(
        async (call) =>
          new Promise<Response>((_, reject) => {
            call.init.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
        { timeoutMs: 60_000 },
      );
      const pending = provider.verifyThinking("translation");
      let settled = false;
      const tracked = pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      // 30 秒（旧 testConnection 上限）时不得因超时失败。
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      // 配置的 60 秒上限到达后才超时。
      await vi.advanceTimersByTimeAsync(30_001);
      await expect(pending).rejects.toThrow(/超时/);
      await tracked;
    } finally {
      vi.useRealTimers();
    }
  });

  it("redacts the api key from returned model and endpoint", async () => {
    const key = "verify-secret-token-9f8e7d";
    const { provider } = configuredProvider(
      async () => probeResponse({ reasoningTokens: 1 }),
      {
        apiKey: key,
        model: "model-" + key,
        baseUrl: "https://api.example.com/" + key + "/v1",
      },
    );
    const result = await provider.verifyThinking("translation");
    expect(result.model).not.toContain(key);
    expect(result.endpoint).not.toContain(key);
    expect(result.endpoint).toContain("/chat/completions");
  });
});
