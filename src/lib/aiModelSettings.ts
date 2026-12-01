import { query } from './db';
import {
  AI_FEATURE_VALUES,
  AI_FEATURES,
  AI_MODEL_CATEGORIES,
  AI_MODELS,
  AI_PROVIDER_KEYS,
  aiModelProvider,
  type AiFeature,
  type AiModel,
  type AiModelCategory,
  isAiFeature,
  isAiModel,
  isAiModelCategory,
  SYSTEM_AI_MODEL_CATEGORY,
} from './aiModelList';
import { currentAiModelCategory } from './aiTokenUsage';
import { ensureUserSchema } from './users';

// Which OpenAI or Anthropic model each AI feature uses for each category of caller (Admin or User; see
// aiModelCategoryOf), chosen on the Admin page's AI Model Control section and kept in "SiteSettings" (key
// ai_model:<category>:<feature>). A category with no row for a feature uses its default (AI_FEATURES in
// src/lib/aiModelList.ts). Every AI call gets its model from chatModel or structuredModel below, which read the
// setting each time, so a change applies to the next call without a restart. The AI Gateway (src/lib/aiGateway)
// uses the choice as a feature's cloud model unless AI Management overrides it.

const settingKey = (category: AiModelCategory, feature: AiFeature) => `ai_model:${category}:${feature}`;

// The models whose provider has an API key set; only these are offered and can be saved
export function availableAiModels(): AiModel[] {
  return AI_MODELS.filter((model) => !!process.env[AI_PROVIDER_KEYS[aiModelProvider(model)]]);
}

export function isAvailableAiModel(value: unknown): value is AiModel {
  return isAiModel(value) && availableAiModels().includes(value);
}

export type AiModelsByCategory = Record<AiModelCategory, Record<AiFeature, AiModel>>;

// Every category's model for every feature, saved or default
export async function getAiModels(): Promise<AiModelsByCategory> {
  await ensureUserSchema();
  const rows = await query<{ key: string; value: string }>(
    `SELECT key, value FROM "SiteSettings" WHERE key LIKE 'ai_model:%'`
  );
  const saved: Partial<Record<AiModelCategory, Partial<Record<AiFeature, AiModel>>>> = {};
  for (const row of rows) {
    const [, category, feature] = row.key.split(':');
    if (isAiModelCategory(category) && isAiFeature(feature) && isAiModel(row.value)) {
      (saved[category] ??= {})[feature] = row.value;
    }
  }
  return Object.fromEntries(
    AI_MODEL_CATEGORIES.map((category) => [
      category,
      Object.fromEntries(AI_FEATURE_VALUES.map((feature) => [feature, saved[category]?.[feature] ?? AI_FEATURES[feature]])),
    ])
  ) as AiModelsByCategory;
}

export async function setAiModel(category: AiModelCategory, feature: AiFeature, model: AiModel, userId: number): Promise<void> {
  await ensureUserSchema();
  await query(
    `INSERT INTO "SiteSettings" (key, value, updated_by) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [settingKey(category, feature), model, userId]
  );
}

// A feature's model for the caller in context (aiRateLimit's track(); the Admin category outside it). A failed
// read falls back to the default rather than failing the feature
export async function getAiModel(feature: AiFeature, categoryOverride?: string): Promise<AiModel> {
  const context = categoryOverride ?? currentAiModelCategory();
  const category = isAiModelCategory(context) ? context : SYSTEM_AI_MODEL_CATEGORY;
  try {
    await ensureUserSchema();
    const [row] = await query<{ value: string }>('SELECT value FROM "SiteSettings" WHERE key = $1', [
      settingKey(category, feature),
    ]);
    return isAiModel(row?.value) ? row.value : AI_FEATURES[feature];
  } catch (error) {
    console.error(`Failed to read the AI model for ${feature}:`, error);
    return AI_FEATURES[feature];
  }
}
