/**
 * 测试：verifyThinking 命令——用途选择、取消、真实输出通道、诊断诚实性，
 * 以及正常请求 onResponse 的 [thinking] 白名单日志。
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { formatText, UI_TEXT } from "../src/i18n";

const mocks = vi.hoisted(() => {
  const state = {
    outputLines: [] as string[],
    outputShows: 0,
    commands: new Map<string, (...args: unknown[]) => unknown>(),
    messages: { info: [] as string[], warn: [] as string[], error: [] as string[] },
    quickPickItems: [] as Array<Record<string, unknown>>,
    quickPickSelector: undefined as
      | undefined
      | ((items: Array<Record<string, unknown>>) => unknown),
    cancelCurrent: undefined as undefined | (() => void),
    cancelBeforeStart: false,
    executed: [] as string[],
    config: {
      values: {} as Record<string, unknown>,
      explicit: {} as Record<string, unknown>,
    },
    provider: {
      options: undefined as
        | undefined
        | {
            getConfig: () => Promise<Record<string, unknown>>;
            onResponse?: (info: unknown) => void;
          },
      results: {} as Record<string, unknown>,
      cancelOnProbe: false,
      failWith: undefined as undefined | unknown,
      calls: [] as string[],
    },
  };

  const configuration = {
    get(key: string, fallback?: unknown) {
      return Object.hasOwn(state.config.values, key)
        ? state.config.values[key]
        : fallback;
    },
    inspect(key: string) {
      return Object.hasOwn(state.config.explicit, key)
        ? { globalValue: state.config.explicit[key] }
        : undefined;
    },
    update: async () => undefined,
  };

  const treeView = {
    visible: true,
    title: "",
    description: "",
    message: "",
    badge: undefined as unknown,
    onDidExpandElement: () => ({ dispose() {} }),
    onDidCollapseElement: () => ({ dispose() {} }),
    onDidChangeVisibility: () => ({ dispose() {} }),
    reveal: async () => undefined,
    dispose() {},
  };

  const statusBar = {
    text: "",
    tooltip: undefined as unknown,
    command: undefined as unknown,
    backgroundColor: undefined as unknown,
    name: "",
    show() {},
    hide() {},
    dispose() {},
  };

  /** 构造一份与线上 ThinkingVerificationResult 同构的探测结果。 */
  const makeResult = (
    purpose: string,
    evidence: string,
    mode: string,
    overrides: Record<string, unknown> = {},
  ) => ({
    model: "deepseek-chat",
    endpoint:
      "https://api.deepseek.com/v1/chat/completions?api_key=sk-secret",
    latencyMs: 42,
    diagnostics: {
      purpose,
      requestedMode: mode,
      effectiveMode: mode,
      requestedEffort: "xhigh",
      sentEffort: "xhigh",
      sentEnableThinking: true,
      sentBudget: 4096,
      evidence,
      reasoningTokens: 12,
      reasoningChars: 34,
      ...overrides,
    },
  });

  return { state, configuration, treeView, statusBar, makeResult };
});

vi.mock("vscode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./vscodeStub")>();
  const stub = actual.vscodeStub;
  return {
    ...stub,
    ProgressLocation: { Source: 1, Window: 10, Notification: 15 },
    workspace: {
      ...stub.workspace,
      getConfiguration: () => mocks.configuration,
    },
    window: {
      ...stub.window,
      onDidChangeActiveTextEditor: () => ({ dispose() {} }),
      createOutputChannel: () => ({
        appendLine: (line: string) => {
          mocks.state.outputLines.push(String(line));
        },
        append() {},
        show() {
          mocks.state.outputShows += 1;
        },
        dispose() {},
      }),
      createTreeView: () => mocks.treeView,
      createStatusBarItem: () => mocks.statusBar,
      withProgress: async (_options: unknown, task: unknown) => {
        let cancel: (() => void) | undefined;
        const token = {
          isCancellationRequested: mocks.state.cancelBeforeStart,
          onCancellationRequested: (callback: () => void) => {
            cancel = callback;
            return { dispose() {} };
          },
        };
        mocks.state.cancelCurrent = () => {
          token.isCancellationRequested = true;
          cancel?.();
        };
        try {
          return await (
            task as (progress: unknown, token: unknown) => Promise<unknown>
          )({ report() {} }, token);
        } finally {
          mocks.state.cancelCurrent = undefined;
        }
      },
      showQuickPick: async (items: Array<Record<string, unknown>>) => {
        mocks.state.quickPickItems = items;
        return mocks.state.quickPickSelector?.(items);
      },
      showInformationMessage: async (message: string) => {
        mocks.state.messages.info.push(String(message));
        return undefined;
      },
      showWarningMessage: async (message: string) => {
        mocks.state.messages.warn.push(String(message));
        return undefined;
      },
      showErrorMessage: async (message: string) => {
        mocks.state.messages.error.push(String(message));
        return undefined;
      },
    },
    commands: {
      ...stub.commands,
      registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
        mocks.state.commands.set(id, handler);
        return { dispose() {} };
      },
      executeCommand: async (id: string) => {
        mocks.state.executed.push(id);
        return undefined;
      },
    },
  };
});

vi.mock("../src/translation/openaiProvider", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  class FakeOpenAITranslationProvider {
    readonly id = "openai";
    readonly label = "OpenAI";
    constructor(options: unknown) {
      mocks.state.provider.options = options as {
        getConfig: () => Promise<Record<string, unknown>>;
        onResponse?: (info: unknown) => void;
      };
    }

    async verifyThinking(purpose: string, signal?: AbortSignal) {
      mocks.state.provider.calls.push(purpose);
      if (mocks.state.provider.failWith !== undefined) {
        throw mocks.state.provider.failWith;
      }
      if (mocks.state.provider.cancelOnProbe) {
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new Error("probe aborted");
      }
      return (
        mocks.state.provider.results[purpose] ??
        mocks.makeResult(purpose, "observed", "enabled")
      );
    }
  }
  return { ...actual, OpenAITranslationProvider: FakeOpenAITranslationProvider };
});

const translateUrl = "https://api.deepseek.com/v1";

let verifyThinking: (...args: unknown[]) => unknown;
let translationSettings: (...args: unknown[]) => unknown;

function readDiagnosticsLogLine(): Record<string, unknown> {
  const line = [...mocks.state.outputLines]
    .reverse()
    .find((entry) => entry.includes("[thinking] "));
  expect(line, "a [thinking] log line").toBeTruthy();
  const marker = "[thinking] ";
  return JSON.parse(line!.slice(line!.indexOf(marker) + marker.length));
}

function readVerifyLogLine(): string {
  const line = [...mocks.state.outputLines]
    .reverse()
    .find((entry) => entry.includes("[thinking-verify]"));
  expect(line, "a [thinking-verify] log line").toBeTruthy();
  return line!;
}

beforeAll(async () => {
  const { Uri } = await import("./vscodeStub");
  const extension = await import("../src/extension");
  const context = {
    subscriptions: [] as Array<{ dispose(): void }>,
    globalState: {
      get: (_key: string, fallback?: unknown) => fallback,
      update: async () => undefined,
    },
    workspaceState: {
      get: (_key: string, fallback?: unknown) => fallback,
      update: async () => undefined,
    },
    secrets: {
      get: async () => "test-api-key",
      store: async () => undefined,
      delete: async () => undefined,
    },
    globalStorageUri: new Uri("C:/tmp/mbs-global"),
    extensionUri: new Uri("C:/tmp/mbs-extension"),
    extensionPath: "C:/tmp/mbs-extension",
  };
  extension.activate(context as never);
  verifyThinking = mocks.state.commands.get(
    "markdownBilingualSync.verifyThinking",
  )!;
  translationSettings = mocks.state.commands.get(
    "markdownBilingualSync.translationSettings",
  )!;
});

beforeEach(() => {
  mocks.state.outputLines.length = 0;
  mocks.state.messages.info.length = 0;
  mocks.state.messages.warn.length = 0;
  mocks.state.messages.error.length = 0;
  mocks.state.quickPickItems.length = 0;
  mocks.state.quickPickSelector = undefined;
  mocks.state.cancelCurrent = undefined;
  mocks.state.cancelBeforeStart = false;
  mocks.state.provider.results = {};
  mocks.state.provider.cancelOnProbe = false;
  mocks.state.provider.failWith = undefined;
  mocks.state.provider.calls = [];
  mocks.state.outputShows = 0;
  mocks.state.config.values = {
    provider: "openai",
    apiBaseUrl: translateUrl,
    apiModel: "deepseek-chat",
    reasoningEffort: "max",
    translationReasoningEffort: "low",
    briefReasoningEffort: "xhigh",
    reviewReasoningEffort: "max",
    thinkingStrength: "medium",
    sourceLanguage: "en",
    targetLanguage: "zh-CN",
  };
  mocks.state.config.explicit = {
    translationThinking: false,
    briefThinking: true,
    reviewThinking: true,
    translationReasoningEffort: "low",
    briefReasoningEffort: "xhigh",
    reviewReasoningEffort: "max",
  };
});

describe("verifyThinking command", () => {
  it("offers three purposes plus all, showing the real current switches", async () => {
    await verifyThinking();
    const items = mocks.state.quickPickItems;
    expect(items).toHaveLength(4);
    expect(items.map((item) => item.purpose)).toEqual([
      "translation",
      "brief",
      "review",
      "all",
    ]);
    // 列表逐用途展示各自配置的挡位，不再共用一个 effort。
    const effortByPurpose: Record<string, string> = {
      translation: "low",
      brief: "xhigh",
      review: "max",
    };
    const itemDescription = (purpose: string): string => formatText(
      UI_TEXT.extension.verifyThinkingItemDescription,
      {
        state:
          purpose === "translation"
            ? UI_TEXT.extension.verifyThinkingSwitchDisabled
            : UI_TEXT.extension.verifyThinkingSwitchEnabled,
        effort: effortByPurpose[purpose],
      },
    );
    const byPurpose = new Map(items.map((item) => [item.purpose, item]));
    expect(byPurpose.get("translation")?.description).toBe(
      itemDescription("translation"),
    );
    expect(byPurpose.get("brief")?.description).toBe(itemDescription("brief"));
    expect(byPurpose.get("review")?.description).toBe(itemDescription("review"));
    expect(byPurpose.get("all")?.description).toBe(
      UI_TEXT.extension.verifyThinkingAllDescription,
    );
    // 三个用途的列表描述必须体现三个不同挡位。
    expect(
      new Set([
        byPurpose.get("translation")?.description,
        byPurpose.get("brief")?.description,
        byPurpose.get("review")?.description,
      ]).size,
    ).toBe(3);
    // 命令一开始就打开真实输出通道。
    expect(mocks.state.outputShows).toBeGreaterThan(0);
    // 取消选择不做任何请求。
    expect(mocks.state.messages.info).toEqual([]);
    expect(mocks.state.outputLines).toEqual([]);
  });

  it("probes the chosen purpose, writes whitelisted logs, and never claims the effort was applied", async () => {
    mocks.state.quickPickSelector = (items) =>
      items.find((item) => item.purpose === "review");
    await verifyThinking();

    expect(mocks.state.messages.error).toEqual([]);
    expect(mocks.state.messages.warn).toEqual([]);
    expect(mocks.state.messages.info).toHaveLength(1);
    const text = mocks.state.messages.info[0];
    expect(text).toContain(
      formatText(UI_TEXT.extension.verifyThinkingObserved, {
        purpose: UI_TEXT.extension.verifyThinkingPurposeReview,
        model: "deepseek-chat",
        latency: 42,
      }),
    );
    expect(text).toContain(UI_TEXT.extension.verifyThinkingOutputHint);
    // 证据只证明响应含思考；不得声称服务端执行了所选 effort 档位。
    expect(text).not.toMatch(/effort (was|is) applied/i);
    expect(text).not.toMatch(/sk-secret/);

    const verifyLine = readVerifyLogLine();
    expect(verifyLine).toContain("purpose=review");
    expect(verifyLine).toContain("latencyMs=42");
    expect(verifyLine).toContain("verdict=observed-enabled");
    expect(verifyLine).toContain("endpoint=https://api.deepseek.com");
    expect(verifyLine).not.toMatch(/sk-secret|api_key|\/chat\/completions/);

    expect(readDiagnosticsLogLine()).toEqual({
      purpose: "review",
      requestedMode: "enabled",
      effectiveMode: "enabled",
      requestedEffort: "xhigh",
      sentEffort: "xhigh",
      sentEnableThinking: true,
      sentBudget: 4096,
      evidence: "observed",
      reasoningTokens: 12,
      reasoningChars: 34,
    });
  });

  it("warns when thinking was requested but the response has no metadata", async () => {
    mocks.state.provider.results.brief = mocks.makeResult(
      "brief",
      "unknown",
      "enabled",
      {
        reasoningTokens: undefined,
        reasoningChars: undefined,
      },
    );
    mocks.state.quickPickSelector = (items) =>
      items.find((item) => item.purpose === "brief");
    await verifyThinking();

    expect(mocks.state.messages.warn).toHaveLength(1);
    expect(mocks.state.messages.info).toEqual([]);
    expect(mocks.state.messages.warn[0]).toContain(
      formatText(UI_TEXT.extension.verifyThinkingUnknownEnabled, {
        purpose: UI_TEXT.extension.verifyThinkingPurposeBrief,
        model: "deepseek-chat",
        latency: 42,
      }),
    );
    expect(readVerifyLogLine()).toContain("verdict=unknown-enabled");
    expect(readDiagnosticsLogLine()).not.toHaveProperty("reasoningTokens");
  });

  it("warns when the pipeline is disabled but thinking was observed", async () => {
    // 官方 host 可能把 vendor 字段降级为 effective=default；用户关闭意图仍须警告。
    mocks.state.provider.results.review = mocks.makeResult(
      "review",
      "observed",
      "disabled",
      {
        effectiveMode: "default",
        sentEnableThinking: false,
        sentEffort: undefined,
        sentBudget: undefined,
      },
    );
    mocks.state.quickPickSelector = (items) =>
      items.find((item) => item.purpose === "review");
    await verifyThinking();

    expect(mocks.state.messages.warn).toHaveLength(1);
    expect(mocks.state.messages.warn[0]).toContain(
      formatText(UI_TEXT.extension.verifyThinkingObservedDisabled, {
        purpose: UI_TEXT.extension.verifyThinkingPurposeReview,
        model: "deepseek-chat",
        latency: 42,
      }),
    );
    expect(readVerifyLogLine()).toContain("verdict=observed-disabled");
    const diagnostics = readDiagnosticsLogLine();
    expect(diagnostics).toMatchObject({
      requestedMode: "disabled",
      effectiveMode: "default",
      evidence: "observed",
    });
    expect(diagnostics).not.toHaveProperty("sentEffort");
  });

  it("supports cancellation without writing results", async () => {
    mocks.state.provider.cancelOnProbe = true;
    mocks.state.quickPickSelector = (items) =>
      items.find((item) => item.purpose === "translation");
    const running = verifyThinking();
    await new Promise((resolve) => setTimeout(resolve, 0));
    mocks.state.cancelCurrent?.();
    await running;

    expect(mocks.state.messages.warn).toEqual([]);
    expect(mocks.state.messages.error).toEqual([]);
    expect(mocks.state.messages.info).toEqual([
      UI_TEXT.extension.verifyThinkingCancelled,
    ]);
    // 取消不写任何探测结果；只允许一条取消日志。
    expect(
      mocks.state.outputLines.some((line) =>
        line.includes("[thinking-verify] purpose="),
      ),
    ).toBe(false);
    expect(
      mocks.state.outputLines.some((line) =>
        line.includes("[thinking-verify] cancelled by user"),
      ),
    ).toBe(true);
  });

  it("logs a fixed failure category for the failing purpose and stops", async () => {
    mocks.state.provider.failWith = Object.assign(
      new Error("Unauthorized sk-live-secret"),
      { status: 401 },
    );
    mocks.state.quickPickSelector = (items) =>
      items.find((item) => item.purpose === "all");
    await verifyThinking();

    // 失败即停止：all 不会继续探测后续用途，避免鉴权失败重复扣调用。
    expect(mocks.state.provider.calls).toEqual(["translation"]);
    expect(mocks.state.messages.error).toHaveLength(1);
    expect(mocks.state.messages.warn).toEqual([]);
    const failureLine = mocks.state.outputLines.find((line) =>
      line.includes("[thinking-verify] purpose=translation failed:"),
    );
    expect(failureLine, "failure log line").toBeTruthy();
    expect(failureLine).toContain("category=auth");
    // 分类日志本身只含固定枚举，不含错误原文与密钥（handleErrors 的堆栈日志沿用既有行为）。
    expect(failureLine).not.toMatch(/sk-live-secret|Unauthorized/);
  });

  it("does not send a probe when the progress token is already cancelled", async () => {
    mocks.state.cancelBeforeStart = true;
    mocks.state.quickPickSelector = (items) =>
      items.find((item) => item.purpose === "translation");
    await verifyThinking();

    expect(mocks.state.provider.calls).toEqual([]);
    expect(mocks.state.messages.info).toEqual([
      UI_TEXT.extension.verifyThinkingCancelled,
    ]);
    expect(mocks.state.messages.error).toEqual([]);
  });

  it("refuses to probe non-OpenAI providers", async () => {
    mocks.state.config.values.provider = "http";
    await verifyThinking();
    expect(mocks.state.messages.warn).toEqual([
      UI_TEXT.extension.verifyThinkingRequiresOpenAI,
    ]);
    expect(mocks.state.quickPickItems).toEqual([]);
  });

  it("passes per-purpose native reasoning effort into the provider config", async () => {
    const config = await mocks.state.provider.options!.getConfig();
    expect(config.reasoningEffortByPurpose).toEqual({
      translation: "low",
      brief: "xhigh",
      review: "max",
    });
    // 非法显式值归 default，不回退旧统一值。
    mocks.state.config.explicit.reviewReasoningEffort = "turbo";
    const fallback = await mocks.state.provider.options!.getConfig();
    expect(fallback.reasoningEffortByPurpose).toEqual({
      translation: "low",
      brief: "xhigh",
      review: "default",
    });
  });

  it("lets an explicit per-purpose default override the legacy unified effort", async () => {
    mocks.state.config.explicit.reasoningEffort = "max";
    mocks.state.config.explicit.translationReasoningEffort = "default";
    delete mocks.state.config.explicit.briefReasoningEffort;
    delete mocks.state.config.explicit.reviewReasoningEffort;

    const config = await mocks.state.provider.options!.getConfig();
    expect(config.reasoningEffortByPurpose).toEqual({
      translation: "default",
      brief: "max",
      review: "max",
    });

    await verifyThinking();
    const byPurpose = new Map(
      mocks.state.quickPickItems.map((item) => [item.purpose, item]),
    );
    expect(byPurpose.get("translation")?.description).toBe(
      formatText(UI_TEXT.extension.verifyThinkingItemDescription, {
        state: UI_TEXT.extension.verifyThinkingSwitchDisabled,
        effort: "default",
      }),
    );
    expect(byPurpose.get("brief")?.description).toBe(
      formatText(UI_TEXT.extension.verifyThinkingItemDescription, {
        state: UI_TEXT.extension.verifyThinkingSwitchEnabled,
        effort: "max",
      }),
    );
  });

  it("logs normal responses with only whitelisted thinking diagnostics", () => {
    mocks.state.provider.options!.onResponse!({
      hasReasoning: true,
      usage: { prompt_tokens: 11, completion_tokens: 22, secret: "sk-secret" },
      thinking: mocks.makeResult("translation", "observed", "enabled")
        .diagnostics,
    });
    const diagnostics = readDiagnosticsLogLine();
    expect(diagnostics.evidence).toBe("observed");
    expect(diagnostics.sentBudget).toBe(4096);
    const text = mocks.state.outputLines.join("\n");
    expect(text).not.toMatch(/sk-secret|prompt_tokens|completion_tokens/);
    expect(text).toContain("[thinking]");
  });

  it("is reachable from the translation settings quick pick", async () => {
    await translationSettings();
    const item = mocks.state.quickPickItems.find(
      (entry) => entry.label === UI_TEXT.extension.verifyThinkingAction,
    );
    expect(item, "verifyThinking entry in translation settings").toBeTruthy();
    expect(item?.description).toBe(
      UI_TEXT.extension.verifyThinkingActionDescription,
    );
  });
});
