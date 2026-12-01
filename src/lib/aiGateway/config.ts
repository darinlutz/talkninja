// AI Gateway settings (docs/ai-gateway.md): the global routing configuration, each AI feature's overrides, the local
// model catalog (what each local model can do, and in which languages), and the cloud budget. Pure: it imports only
// import-free modules, so the Admin page's client components and `node --test` can use it. Saved values are parsed
// defensively (parseGlobalSettings and friends): anything missing or invalid keeps its default, so a bad row can
// never send a feature somewhere it shouldn't go.

import { AI_FEATURE_VALUES, AI_FEATURES, AI_MODELS, aiModelProvider, type AiFeature } from '../aiModelList';
import { LANGUAGES } from '../languages';

// auto: the preferred local model when it's available and suitable, else the cloud (the default). localOnly: only the
// local model; never a paid cloud call; an error when local inference is unavailable. cloudOnly: the cloud model.
export const ROUTING_MODES = ['auto', 'localOnly', 'cloudOnly'] as const;
export type RoutingMode = (typeof ROUTING_MODES)[number];
export const ROUTING_MODE_LABELS: Record<RoutingMode, string> = {
  auto: 'Auto (local preferred)',
  localOnly: 'Local only',
  cloudOnly: 'Cloud only',
};
export const isRoutingMode = (value: unknown): value is RoutingMode =>
  typeof value === 'string' && (ROUTING_MODES as readonly string[]).includes(value);

// A feature either inherits the global mode or sets its own
export const FEATURE_ROUTING = ['inherit', ...ROUTING_MODES] as const;
export type FeatureRouting = (typeof FEATURE_ROUTING)[number];
export const isFeatureRouting = (value: unknown): value is FeatureRouting =>
  typeof value === 'string' && (FEATURE_ROUTING as readonly string[]).includes(value);

// What a request may need from a model. multilingual also means every language the request names must be in the
// model's language list.
export const CAPABILITIES = ['structuredOutput', 'multilingual', 'streaming', 'toolCalling', 'longContext'] as const;
export type Capability = (typeof CAPABILITIES)[number];
export const CAPABILITY_LABELS: Record<Capability, string> = {
  structuredOutput: 'Structured JSON',
  multilingual: 'Multilingual',
  streaming: 'Streaming',
  toolCalling: 'Tool calling',
  longContext: 'Long context (32k+)',
};
export const isCapability = (value: unknown): value is Capability =>
  typeof value === 'string' && (CAPABILITIES as readonly string[]).includes(value);

// The cloud models the gateway may call: the Admin page's offered list (src/lib/aiModelList.ts). Anything else is
// refused, so a saved setting can't name an arbitrary model.
export const CLOUD_MODELS: readonly string[] = AI_MODELS;
export const isCloudModel = (value: unknown): value is string => typeof value === 'string' && CLOUD_MODELS.includes(value);
export const CLOUD_PROVIDERS = ['OpenAI', 'Anthropic'] as const;
export type CloudProvider = (typeof CLOUD_PROVIDERS)[number];
export const LOCAL_PROVIDER = 'Ollama';

// ---- Local models ----

// An Ollama tag: letters, digits and . _ - / : (e.g. qwen3:8b, library/gemma3:12b)
export const LOCAL_MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._\-/]{0,79}(:[a-z0-9._-]{1,40})?$/i;

export type LocalModelInfo = {
  id: string;
  label: string;
  enabled: boolean; // on the allowlist: only enabled models are ever sent requests
  contextTokens: number; // what Ollama serves (OLLAMA_CONTEXT_LENGTH), not the model's maximum
  capabilities: Capability[];
  languages: string[]; // the languages it's trusted with; empty = none checked (English-only work)
  requestExtras: Record<string, unknown>; // added to every request body (reasoning effort)
  notes: string;
};

// Languages a smaller open model handles well enough for teaching. Low-resource ones (Irish, Swahili, Punjabi,
// Gujarati, Latin...) stay on the cloud until an Admin has checked a model with them.
const WELL_SUPPORTED = [
  'Arabic',
  'Chinese (Mandarin)',
  'Dutch',
  'English',
  'French',
  'German',
  'Hindi',
  'Indonesian',
  'Italian',
  'Japanese',
  'Korean',
  'Polish',
  'Portuguese',
  'Russian',
  'Spanish',
  'Thai',
  'Turkish',
  'Vietnamese',
];

// The models RacingCoach's Mac already has (docs/local-ai.md there), so TalkNinja needs no second download. Both
// Apache 2.0. Qwen3 is trained on 119 languages; GPT-OSS is mostly English, so it isn't marked multilingual.
export const DEFAULT_LOCAL_MODELS: LocalModelInfo[] = [
  {
    id: 'qwen3:8b',
    label: 'Qwen3 8B',
    enabled: true,
    contextTokens: 32_768,
    capabilities: ['structuredOutput', 'multilingual', 'streaming', 'toolCalling', 'longContext'],
    languages: WELL_SUPPORTED,
    // Without it Qwen3 thinks first, spending output tokens and seconds on text that is thrown away
    requestExtras: { reasoning_effort: 'none' },
    notes: 'Multilingual (119 languages trained). ~5 GB.',
  },
  {
    id: 'gpt-oss:20b',
    label: 'GPT-OSS 20B',
    enabled: true,
    contextTokens: 32_768,
    capabilities: ['structuredOutput', 'streaming', 'toolCalling', 'longContext'],
    languages: ['English', 'Spanish', 'French', 'German', 'Italian', 'Portuguese'],
    requestExtras: { reasoning_effort: 'low' },
    notes: 'Strongest in English. ~14 GB.',
  },
];

export const LANGUAGE_NAMES: readonly string[] = LANGUAGES;

// ---- Global settings ----

export type GlobalAiSettings = {
  routingMode: RoutingMode;
  localEnabled: boolean;
  preferredLocalModel: string | null;
  primaryCloudProvider: CloudProvider | null; // only filters the model lists; the model decides
  primaryCloudModel: string | null; // null: each feature's AI Model Control choice
  cloudFallbackModel: string | null; // tried when the primary cloud model fails
  maxConcurrentLocal: number;
  maxLocalQueue: number;
  localTimeoutMs: number;
  cloudTimeoutMs: number;
  heartbeatIntervalMs: number;
  offlineThresholdMs: number;
  localRetries: number;
  cloudRetries: number;
  retryBackoffMs: number;
  circuitFailures: number;
  circuitOpenMs: number;
  contextShare: number;
  defaultTemperature: number | null; // null: each feature's own (set in its code)
  defaultMaxOutputTokens: number | null; // null: the provider's default
  localCostPerMillionTokens: number; // an optional estimate of the Mac's running cost; never billed
  repairStructuredOutput: boolean;
};

export const SETTING_LIMITS = {
  maxConcurrentLocal: { min: 1, max: 16 },
  maxLocalQueue: { min: 0, max: 64 },
  localTimeoutMs: { min: 5_000, max: 300_000 },
  cloudTimeoutMs: { min: 5_000, max: 300_000 },
  heartbeatIntervalMs: { min: 5_000, max: 60_000 },
  offlineThresholdMs: { min: 15_000, max: 300_000 },
  localRetries: { min: 0, max: 2 },
  cloudRetries: { min: 0, max: 3 },
  retryBackoffMs: { min: 100, max: 10_000 },
  circuitFailures: { min: 1, max: 20 },
  circuitOpenMs: { min: 10_000, max: 3_600_000 },
  contextShare: { min: 0.1, max: 0.95 },
  temperature: { min: 0, max: 2 },
  maxOutputTokens: { min: 16, max: 32_000 },
  featureTimeoutMs: { min: 5_000, max: 600_000 },
  localCostPerMillionTokens: { min: 0, max: 100 },
} as const;

export function defaultGlobalSettings(): GlobalAiSettings {
  return {
    routingMode: 'auto',
    localEnabled: true,
    preferredLocalModel: 'qwen3:8b',
    primaryCloudProvider: null,
    primaryCloudModel: null,
    cloudFallbackModel: null,
    maxConcurrentLocal: 2,
    maxLocalQueue: 4,
    localTimeoutMs: 60_000,
    cloudTimeoutMs: 120_000,
    heartbeatIntervalMs: 10_000,
    offlineThresholdMs: 30_000,
    localRetries: 0,
    cloudRetries: 1,
    retryBackoffMs: 500,
    circuitFailures: 3,
    circuitOpenMs: 60_000,
    contextShare: 0.75,
    defaultTemperature: null,
    defaultMaxOutputTokens: null,
    localCostPerMillionTokens: 0,
    repairStructuredOutput: true,
  };
}

const num = (value: unknown) => (typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN);

function clamp(value: unknown, limits: { min: number; max: number }, fallback: number, integer = true): number {
  const n = num(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(limits.max, Math.max(limits.min, n));
  return integer ? Math.round(clamped) : clamped;
}

function nullableClamp(value: unknown, limits: { min: number; max: number }, fallback: number | null, integer = true) {
  if (value === null) return null;
  if (value === undefined) return fallback;
  const n = num(value);
  return Number.isFinite(n) ? clamp(n, limits, 0, integer) : fallback;
}

const localModelOrNull = (value: unknown, fallback: string | null) =>
  value === null ? null : typeof value === 'string' && LOCAL_MODEL_ID_PATTERN.test(value) ? value : fallback;
const cloudModelOrNull = (value: unknown, fallback: string | null) =>
  value === null ? null : isCloudModel(value) ? value : fallback;

export function parseGlobalSettings(raw: unknown): GlobalAiSettings {
  const base = defaultGlobalSettings();
  if (!raw || typeof raw !== 'object') return base;
  const v = raw as Record<string, unknown>;
  const L = SETTING_LIMITS;
  return {
    routingMode: isRoutingMode(v.routingMode) ? v.routingMode : base.routingMode,
    localEnabled: typeof v.localEnabled === 'boolean' ? v.localEnabled : base.localEnabled,
    preferredLocalModel: localModelOrNull(v.preferredLocalModel, base.preferredLocalModel),
    primaryCloudProvider:
      v.primaryCloudProvider === null
        ? null
        : (CLOUD_PROVIDERS as readonly unknown[]).includes(v.primaryCloudProvider)
          ? (v.primaryCloudProvider as CloudProvider)
          : base.primaryCloudProvider,
    primaryCloudModel: cloudModelOrNull(v.primaryCloudModel, base.primaryCloudModel),
    cloudFallbackModel: cloudModelOrNull(v.cloudFallbackModel, base.cloudFallbackModel),
    maxConcurrentLocal: clamp(v.maxConcurrentLocal, L.maxConcurrentLocal, base.maxConcurrentLocal),
    maxLocalQueue: clamp(v.maxLocalQueue, L.maxLocalQueue, base.maxLocalQueue),
    localTimeoutMs: clamp(v.localTimeoutMs, L.localTimeoutMs, base.localTimeoutMs),
    cloudTimeoutMs: clamp(v.cloudTimeoutMs, L.cloudTimeoutMs, base.cloudTimeoutMs),
    heartbeatIntervalMs: clamp(v.heartbeatIntervalMs, L.heartbeatIntervalMs, base.heartbeatIntervalMs),
    offlineThresholdMs: clamp(v.offlineThresholdMs, L.offlineThresholdMs, base.offlineThresholdMs),
    localRetries: clamp(v.localRetries, L.localRetries, base.localRetries),
    cloudRetries: clamp(v.cloudRetries, L.cloudRetries, base.cloudRetries),
    retryBackoffMs: clamp(v.retryBackoffMs, L.retryBackoffMs, base.retryBackoffMs),
    circuitFailures: clamp(v.circuitFailures, L.circuitFailures, base.circuitFailures),
    circuitOpenMs: clamp(v.circuitOpenMs, L.circuitOpenMs, base.circuitOpenMs),
    contextShare: clamp(v.contextShare, L.contextShare, base.contextShare, false),
    defaultTemperature: nullableClamp(v.defaultTemperature, L.temperature, base.defaultTemperature, false),
    defaultMaxOutputTokens: nullableClamp(v.defaultMaxOutputTokens, L.maxOutputTokens, base.defaultMaxOutputTokens),
    localCostPerMillionTokens: clamp(v.localCostPerMillionTokens, L.localCostPerMillionTokens, base.localCostPerMillionTokens, false),
    repairStructuredOutput: typeof v.repairStructuredOutput === 'boolean' ? v.repairStructuredOutput : base.repairStructuredOutput,
  };
}

// The offline threshold must leave room for at least two missed heartbeats
export function settingsProblem(settings: GlobalAiSettings): string | null {
  if (settings.offlineThresholdMs < settings.heartbeatIntervalMs * 2) {
    return 'The offline threshold must be at least twice the heartbeat interval.';
  }
  if (settings.primaryCloudModel && settings.primaryCloudProvider && aiModelProvider(settings.primaryCloudModel) !== settings.primaryCloudProvider) {
    return 'The primary cloud model must belong to the primary cloud provider.';
  }
  return null;
}

// ---- Features ----

export type FeatureSettings = {
  routing: FeatureRouting;
  localModel: string | null; // null: the global preferred local model
  cloudModel: string | null; // null: the global primary cloud model, else AI Model Control's choice
  temperature: number | null; // null: the global default, else the feature's own
  maxOutputTokens: number | null;
  timeoutMs: number | null; // the whole request, every attempt included; null: local + cloud timeouts
  capabilities: Capability[];
};

// What each feature needs. Every structured feature needs JSON, and every feature that writes or reads a language
// other than English needs that language. Grammar checking and Reading Tests grade a learner, so they stay on the
// cloud's stronger models until an Admin decides otherwise.
export const DEFAULT_FEATURE_SETTINGS: Record<AiFeature, FeatureSettings> = Object.fromEntries(
  AI_FEATURE_VALUES.map((feature) => {
    const capabilities: Capability[] =
      feature === 'friendChat' ? ['multilingual'] : feature === 'wordRelevance' ? ['structuredOutput'] : ['structuredOutput', 'multilingual'];
    const routing: FeatureRouting = feature === 'grammarCheck' || feature === 'readingTest' ? 'cloudOnly' : 'inherit';
    return [feature, { routing, localModel: null, cloudModel: null, temperature: null, maxOutputTokens: null, timeoutMs: null, capabilities }];
  })
) as Record<AiFeature, FeatureSettings>;

// What each feature is, for the Admin page (TalkNinja's own words for the features in AI_FEATURES)
export const FEATURE_DESCRIPTIONS: Record<AiFeature, string> = {
  translate: 'Translator tab and test translations',
  uiTranslate: 'Translating the site’s interface',
  friendChat: 'AI Friend conversation practice',
  grammarCheck: 'AI Friend grammar correction',
  wordAlignment: 'Word-by-word alignment of translations',
  practiceSentence: 'Reading/Writing practice sentences',
  readingTest: 'Reading Test question generation (belt tests)',
  testSentence: 'Training and Writing Test sentence generation',
  levelWordTranslation: 'Belt level vocabulary generation',
  wordRelevance: 'Personalized word weighting (custom instructions)',
};

export function parseFeatureSettings(feature: AiFeature, raw: unknown): FeatureSettings {
  const base = DEFAULT_FEATURE_SETTINGS[feature];
  if (!raw || typeof raw !== 'object') return { ...base, capabilities: [...base.capabilities] };
  const v = raw as Record<string, unknown>;
  const L = SETTING_LIMITS;
  return {
    routing: isFeatureRouting(v.routing) ? v.routing : base.routing,
    localModel: localModelOrNull(v.localModel, base.localModel),
    cloudModel: cloudModelOrNull(v.cloudModel, base.cloudModel),
    temperature: nullableClamp(v.temperature, L.temperature, base.temperature, false),
    maxOutputTokens: nullableClamp(v.maxOutputTokens, L.maxOutputTokens, base.maxOutputTokens),
    timeoutMs: nullableClamp(v.timeoutMs, L.featureTimeoutMs, base.timeoutMs),
    capabilities: Array.isArray(v.capabilities) ? [...new Set(v.capabilities.filter(isCapability))] : [...base.capabilities],
  };
}

export function parseLocalModel(raw: unknown): LocalModelInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.id !== 'string' || !LOCAL_MODEL_ID_PATTERN.test(v.id)) return null;
  const known = DEFAULT_LOCAL_MODELS.find((m) => m.id === v.id);
  const extras = v.requestExtras && typeof v.requestExtras === 'object' && !Array.isArray(v.requestExtras) ? v.requestExtras : known?.requestExtras;
  return {
    id: v.id,
    label: typeof v.label === 'string' && v.label.trim() ? v.label.trim().slice(0, 60) : (known?.label ?? v.id),
    enabled: typeof v.enabled === 'boolean' ? v.enabled : false,
    contextTokens: clamp(v.contextTokens, { min: 2_048, max: 1_048_576 }, known?.contextTokens ?? 8_192),
    capabilities: Array.isArray(v.capabilities) ? [...new Set(v.capabilities.filter(isCapability))] : [...(known?.capabilities ?? [])],
    languages: Array.isArray(v.languages)
      ? [...new Set(v.languages.filter((l): l is string => typeof l === 'string' && LANGUAGE_NAMES.includes(l)))]
      : [...(known?.languages ?? [])],
    // Only the reasoning effort may be set from outside the code
    requestExtras: pickExtras(extras),
    notes: typeof v.notes === 'string' ? v.notes.slice(0, 200) : (known?.notes ?? ''),
  };
}

function pickExtras(value: unknown): Record<string, unknown> {
  const effort = (value as { reasoning_effort?: unknown } | undefined)?.reasoning_effort;
  return typeof effort === 'string' && ['none', 'low', 'medium', 'high'].includes(effort) ? { reasoning_effort: effort } : {};
}

// ---- Budget ----

export const BUDGET_THRESHOLDS = [50, 75, 90, 100] as const;
export const BUDGET_ACTIONS = ['warn', 'block'] as const;
export type BudgetAction = (typeof BUDGET_ACTIONS)[number];

export type BudgetSettings = {
  dailyUsd: number | null;
  monthlyUsd: number | null;
  thresholds: number[]; // percentages that send a warning
  action: BudgetAction; // at 100%: warn only, or refuse further cloud requests
};

export function defaultBudget(): BudgetSettings {
  return { dailyUsd: null, monthlyUsd: null, thresholds: [...BUDGET_THRESHOLDS], action: 'warn' };
}

export function parseBudget(raw: unknown): BudgetSettings {
  const base = defaultBudget();
  if (!raw || typeof raw !== 'object') return base;
  const v = raw as Record<string, unknown>;
  const money = (value: unknown, fallback: number | null) => nullableClamp(value, { min: 0, max: 1_000_000 }, fallback, false);
  return {
    dailyUsd: money(v.dailyUsd, base.dailyUsd),
    monthlyUsd: money(v.monthlyUsd, base.monthlyUsd),
    thresholds: Array.isArray(v.thresholds)
      ? [...new Set(v.thresholds.map(Number).filter((t) => (BUDGET_THRESHOLDS as readonly number[]).includes(t)))].sort((a, b) => a - b)
      : base.thresholds,
    action: (BUDGET_ACTIONS as readonly unknown[]).includes(v.action) ? (v.action as BudgetAction) : base.action,
  };
}

// ---- The configuration one request runs with ----

export type EffectiveFeatureConfig = {
  mode: RoutingMode;
  localEnabled: boolean;
  localModelId: string | null;
  cloudModel: string;
  cloudFallbackModel: string | null;
  temperature: number;
  maxOutputTokens: number | null;
  localTimeoutMs: number;
  cloudTimeoutMs: number;
  totalTimeoutMs: number;
  capabilities: Capability[];
};

// Puts the layers together: the feature's own setting, else the global one, else the feature's code. aiModelControl is
// the model the Admin page's AI Model Control section chose for the caller's category (or the feature's default).
export function effectiveFeatureConfig(
  feature: AiFeature,
  global: GlobalAiSettings,
  featureSettings: FeatureSettings,
  aiModelControl: string,
  codeTemperature: number
): EffectiveFeatureConfig {
  const mode: RoutingMode = featureSettings.routing === 'inherit' ? global.routingMode : featureSettings.routing;
  const cloudModel = featureSettings.cloudModel ?? global.primaryCloudModel ?? aiModelControl ?? AI_FEATURES[feature];
  const fallback = global.cloudFallbackModel && global.cloudFallbackModel !== cloudModel ? global.cloudFallbackModel : null;
  const localTimeoutMs = global.localTimeoutMs;
  const cloudTimeoutMs = global.cloudTimeoutMs;
  return {
    mode,
    localEnabled: global.localEnabled,
    localModelId: featureSettings.localModel ?? global.preferredLocalModel,
    cloudModel,
    cloudFallbackModel: fallback,
    temperature: featureSettings.temperature ?? global.defaultTemperature ?? codeTemperature,
    maxOutputTokens: featureSettings.maxOutputTokens ?? global.defaultMaxOutputTokens,
    localTimeoutMs: featureSettings.timeoutMs ? Math.min(localTimeoutMs, featureSettings.timeoutMs) : localTimeoutMs,
    cloudTimeoutMs: featureSettings.timeoutMs ? Math.min(cloudTimeoutMs, featureSettings.timeoutMs) : cloudTimeoutMs,
    totalTimeoutMs: featureSettings.timeoutMs ?? localTimeoutMs + cloudTimeoutMs * 2,
    capabilities: featureSettings.capabilities,
  };
}

// Why a local model can't serve a request, or null when it can
export function localModelProblem(
  model: LocalModelInfo | null | undefined,
  capabilities: readonly Capability[],
  languages: readonly string[]
): 'noLocalModel' | 'modelDisabled' | 'modelIncompatible' | null {
  if (!model) return 'noLocalModel';
  if (!model.enabled) return 'modelDisabled';
  for (const capability of capabilities) if (!model.capabilities.includes(capability)) return 'modelIncompatible';
  // Any language other than English needs the model to be trusted with it, whether or not the feature said multilingual
  const needed = languages.filter((language) => language && language !== 'English');
  if (needed.length > 0 && !model.capabilities.includes('multilingual')) return 'modelIncompatible';
  if (needed.some((language) => !model.languages.includes(language))) return 'modelIncompatible';
  return null;
}

// About 4 characters a token, rounded up. It over-counts JSON a little, which errs toward the cloud for big requests.
export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

// A server ID: lowercase letters, digits and dashes, as in the heartbeat and the gateway's .env
export const SERVER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
