/**
 * 思考设置（translation/thinkingSettings）
 *
 * 职责：把"三个独立思考开关 + 思考强度"归一化为 Provider 请求字段，作为扩展配置与
 * OpenAI 兼容 Provider 之间唯一的思考语义来源。纯函数，不做 I/O，不读取 VS Code 配置。
 *
 * 关键不变量：
 * - 关闭的管线只发送 enable_thinking:false，永不携带 thinking_budget；
 * - 强度 default 表示不发送 thinking_budget，由服务端决定默认预算；
 * - low/medium/high 映射 1024/4096/16384，并裁剪到 128..32768；
 * - 新开关显式值优先；未显式设置时才回退旧 apiThinkingMode/apiDisableThinking；
 * - thinking_budget 只是请求建议，是否硬截断由服务端/模型决定，扩展不承诺硬上限；
 * - reasoning_effort 是独立的原生挡位（default 省略），只随开启管线发送，
 *   既不映射成预算也不静默降档；关闭管线不发送 effort，也不发送 "none"；
 * - reasoning_effort 按用途独立解析：分用途显式值（含 default）优先，未显式设置才
 *   回退旧统一值；显式非法值归 default，绝不静默沿用旧挡位；预算与 effort 互不影响；
 * - 官方 api.openai.com 只屏蔽 enable_thinking/thinking_budget，不屏蔽原生 reasoning_effort。
 */
import type { ThinkingMode } from "./types";

/** 三个独立思考开关对应的请求管线。 */
export type ThinkingPurpose = "translation" | "brief" | "review";

/** 思考强度：default 不发送预算，其余为建议预算档位。 */
export type ThinkingStrength = "default" | "low" | "medium" | "high";

/**
 * 原生思考努力挡位（Chat Completions 顶层 flat reasoning_effort）。
 * default 表示省略该字段、由服务端使用默认努力；其余五个值原样发送，不降档。
 */
export type ReasoningEffort =
  | "default"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

/** 全部思考管线（顺序稳定，供遍历与测试使用）。 */
export const THINKING_PURPOSES: readonly ThinkingPurpose[] = [
  "translation",
  "brief",
  "review",
];

/** 全部思考强度（含 default）。 */
export const THINKING_STRENGTHS: readonly ThinkingStrength[] = [
  "default",
  "low",
  "medium",
  "high",
];

/** 全部原生 effort 挡位（顺序稳定，供遍历与测试使用）。 */
export const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "default",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/**
 * 强度到 thinking_budget 的映射；default 为 undefined（省略该字段，使用服务端默认值）。
 * 与 SiliconFlow 文档的 128..32768 范围一致；root 的 live smoke 可直接复用。
 */
export const THINKING_BUDGET_BY_STRENGTH: Readonly<
  Record<ThinkingStrength, number | undefined>
> = {
  default: undefined,
  low: 1024,
  medium: 4096,
  high: 16384,
};

/** thinking_budget 允许范围下限；超出时裁剪。 */
export const MIN_THINKING_BUDGET = 128;

/** thinking_budget 允许范围上限；超出时裁剪。 */
export const MAX_THINKING_BUDGET = 32768;

/**
 * 已知不支持 enable_thinking/thinking_budget 字段的官方主机。
 * 只做字面量主机名匹配，不做 DNS 解析；避免把 vendor 扩展字段发给官方 OpenAI。
 */
const NO_THINKING_FIELD_HOSTS: readonly string[] = ["api.openai.com"];

/**
 * 该 baseUrl 是否已知不支持思考 vendor 字段。
 * 官方 api.openai.com 会以 400 拒绝未知参数，因此三个管线都必须省略这些字段。
 * 纯函数：非法 URL 返回 false（由 Provider 的地址校验另行报错）。
 */
export function isThinkingFieldUnsupported(
  baseUrl: string | undefined,
): boolean {
  if (!baseUrl) {
    return false;
  }
  try {
    const host = new URL(baseUrl.trim()).hostname.toLowerCase();
    return NO_THINKING_FIELD_HOSTS.includes(host);
  } catch {
    return false;
  }
}

/** 新开关默认值：翻译沿用原默认（关闭），文档简报与审校默认开启。 */
export const DEFAULT_THINKING_SWITCHES: Readonly<
  Record<ThinkingPurpose, boolean>
> = {
  translation: false,
  brief: true,
  review: true,
};

/** 归一化思考强度；未知/空值回退 default（不发送预算）。纯函数。 */
export function normalizeThinkingStrength(value: unknown): ThinkingStrength {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return raw === "low" || raw === "medium" || raw === "high" ? raw : "default";
}

/**
 * 归一化原生 effort：只接受 low/medium/high/xhigh/max，其余（空值、未知值、
 * 非字符串）回退 default（省略字段）。不做挡位映射，xhigh/max 保持原样。纯函数。
 */
export function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return raw === "low" ||
    raw === "medium" ||
    raw === "high" ||
    raw === "xhigh" ||
    raw === "max"
    ? raw
    : "default";
}

/**
 * 按用途解析原生 effort 的输入；三个管线彼此独立，未显式设置时才回退旧统一值。
 * 显式值用 unknown 接收配置原始值，由 normalizeReasoningEffort 统一校验。
 */
export interface ReasoningEffortsInput {
  /** 三个管线各自的显式 effort 原始值；undefined 表示用户未显式设置该键。 */
  explicitByPurpose?: Partial<Record<ThinkingPurpose, unknown>>;
  /** 旧统一 reasoningEffort 的原始值；只在分用途键未显式设置时回退。 */
  legacyEffort?: unknown;
}

/**
 * 逐管线解析原生 effort，返回三个管线的完整映射。
 * 优先级：分用途显式值 > 旧统一值 > default。
 * - 有效显式值（含 default）原样采用，不做挡位映射；
 * - 显式非法值归一化为 default，且不回退旧统一值（该管线使用服务端默认努力）；
 * - 只有显式 undefined 才回退 normalizeReasoningEffort(legacyEffort)；
 * - 旧值缺省或非法同样得到 default。纯函数，不读取配置、不影响预算。
 */
export function resolveReasoningEfforts(
  input: ReasoningEffortsInput,
): Record<ThinkingPurpose, ReasoningEffort> {
  const legacy = normalizeReasoningEffort(input.legacyEffort);
  const efforts: Record<ThinkingPurpose, ReasoningEffort> = {
    translation: legacy,
    brief: legacy,
    review: legacy,
  };
  for (const purpose of THINKING_PURPOSES) {
    const explicit = input.explicitByPurpose?.[purpose];
    if (explicit !== undefined) {
      efforts[purpose] = normalizeReasoningEffort(explicit);
    }
  }
  return efforts;
}

/**
 * 归一化 thinking_budget：非有限数返回 undefined，其余取整并裁剪到 128..32768。
 * 纯函数；只收敛数值，不代表服务端一定硬截断。
 */
export function normalizeThinkingBudget(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(numeric)) {
    return undefined;
  }
  return Math.min(
    MAX_THINKING_BUDGET,
    Math.max(MIN_THINKING_BUDGET, Math.trunc(numeric)),
  );
}

/** 强度对应的建议预算；default 返回 undefined。纯函数。 */
export function thinkingBudgetForStrength(
  strength: unknown,
): number | undefined {
  return THINKING_BUDGET_BY_STRENGTH[normalizeThinkingStrength(strength)];
}

/**
 * 构造单个请求的思考字段。
 * - default：不发送 enable_thinking（沿用服务端默认）；
 * - disabled：只发送 enable_thinking:false，绝不携带 thinking_budget；
 * - enabled：发送 enable_thinking:true，预算有效时才附带 thinking_budget。
 * 纯函数。
 */
export function thinkingRequestFields(
  mode: ThinkingMode,
  budget?: unknown,
): { enable_thinking?: boolean; thinking_budget?: number } {
  if (mode === "default") {
    return {};
  }
  if (mode === "disabled") {
    return { enable_thinking: false };
  }
  const normalized = normalizeThinkingBudget(budget);
  return {
    enable_thinking: true,
    ...(normalized === undefined ? {} : { thinking_budget: normalized }),
  };
}

/**
 * 构造原生 reasoning_effort 字段（Chat Completions 顶层 flat 字段）。
 * - 只有开启管线才发送；default/disabled 均省略（不发送 "none"，避免模型不支持）；
 * - effort 为 default 时省略，绝不映射成 thinking_budget，也不降档；
 * - 官方 api.openai.com 支持原生 effort，因此这里不做 vendor 字段 guard。
 * 纯函数。
 */
export function reasoningEffortRequestField(
  mode: ThinkingMode,
  effort?: unknown,
): { reasoning_effort?: string } {
  if (mode !== "enabled") {
    return {};
  }
  const normalized = normalizeReasoningEffort(effort);
  return normalized === "default" ? {} : { reasoning_effort: normalized };
}

/** 旧思考配置的显式值；undefined 表示用户未显式设置该键。 */
export interface LegacyThinkingInput {
  /** 旧 apiThinkingMode 的显式值。 */
  apiThinkingMode?: unknown;
  /** 旧 apiDisableThinking 的显式值。 */
  apiDisableThinking?: unknown;
}

/**
 * 还原旧配置语义：
 * - apiThinkingMode 为 enabled/disabled 时直接覆盖旧布尔开关；
 * - 其余情况（default 或未设置）下，apiDisableThinking===true 仍然关闭；
 * - 显式 default 返回 default（服务端默认），完全未设置返回 undefined，交给新默认值。
 * 纯函数；保证升级用户的旧配置行为不变。
 */
export function resolveLegacyThinkingMode(
  input: LegacyThinkingInput,
): ThinkingMode | undefined {
  const mode = input.apiThinkingMode;
  if (mode === "enabled" || mode === "disabled") {
    return mode;
  }
  if (input.apiDisableThinking === true) {
    return "disabled";
  }
  return mode === "default" ? "default" : undefined;
}

/** 解析思考设置所需的输入；所有字段都来自扩展配置，未显式设置时为 undefined。 */
export interface ThinkingSettingsInput {
  /** 新开关的显式配置值；undefined 表示用户未显式设置。 */
  explicitSwitches?: Partial<Record<ThinkingPurpose, boolean>>;
  /** 旧配置显式解析出的模式；undefined 表示旧配置未显式设置。 */
  legacyMode?: ThinkingMode;
  /** 思考强度原始值；非法值回退 default。 */
  strength?: unknown;
}

/** 解析后的思考设置：三个管线各自的模式 + 强度 + 建议预算。 */
export interface ThinkingSettings {
  /** 三个管线各自的思考模式；彼此独立，不会跨管线复用。 */
  modes: Record<ThinkingPurpose, ThinkingMode>;
  /** 归一化后的思考强度。 */
  strength: ThinkingStrength;
  /** 强度对应的建议预算；default 时省略。 */
  budget?: number;
}

/**
 * 解析三个独立开关的最终模式。
 * 优先级：新开关显式值 > 旧配置显式模式 > 新开关默认值。
 * 纯函数，不读取配置也不访问网络。
 */
export function resolveThinkingSettings(
  input: ThinkingSettingsInput,
): ThinkingSettings {
  const strength = normalizeThinkingStrength(input.strength);
  const budget = thinkingBudgetForStrength(strength);
  const modes = {
    translation: DEFAULT_THINKING_SWITCHES.translation
      ? "enabled"
      : "disabled",
    brief: DEFAULT_THINKING_SWITCHES.brief ? "enabled" : "disabled",
    review: DEFAULT_THINKING_SWITCHES.review ? "enabled" : "disabled",
  } as Record<ThinkingPurpose, ThinkingMode>;

  for (const purpose of THINKING_PURPOSES) {
    const explicit = input.explicitSwitches?.[purpose];
    // 只接受真正的布尔值：非法字符串等真值不得当作显式开启。
    if (typeof explicit === "boolean") {
      modes[purpose] = explicit ? "enabled" : "disabled";
      continue;
    }
    if (input.legacyMode) {
      modes[purpose] = input.legacyMode;
    }
  }

  return {
    modes,
    strength,
    ...(budget === undefined ? {} : { budget }),
  };
}
