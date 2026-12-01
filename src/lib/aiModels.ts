import type { BaseLanguageModelInput } from '@langchain/core/language_models/base';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { Runnable } from '@langchain/core/runnables';
import type { z } from 'zod';
import type { AiFeature } from './aiModelList';
import { assertAiServicesOn } from './aiKillSwitch';
import { GatewayChatModel, gatewayStructuredModel, type GatewayModelOptions } from './aiGateway/langchain';

export * from './aiModelList';
export * from './aiModelSettings';

// Every AI feature's model calls go through the AI Gateway (src/lib/aiGateway, docs/ai-gateway.md), which decides
// per request whether the local AI server or a cloud model answers (AI Management's routing mode, the feature's
// settings, the server's health), falls back, logs every attempt and its cost, and enforces the cloud budget. These
// two functions are the features' entry points, so their prompts, history and schemas are unchanged.

// The chat model for a feature, for the caller in context. temperature is the feature's own (AI Management may
// override it; models that refuse one ignore it). Inside an AI route's limit.track(), each answer's tokens are added
// to its AiUsage row. Read the reply with .text. Throws AiServicesStoppedError while the Admin page's emergency stop
// is on. options.languages: the languages the request reads or writes, so a local model is only used for languages
// it handles.
export async function chatModel(feature: AiFeature, temperature: number, options: GatewayModelOptions = {}): Promise<BaseChatModel> {
  await assertAiServicesOn();
  return new GatewayChatModel(feature, temperature, options);
}

// The feature's model answering in `schema`'s shape. On a cloud model, LangChain's structured output as before
// (Claude: native JSON schema; OpenAI: its default); on the local model, JSON schema output, checked against the
// schema (an answer that doesn't match falls back to the cloud in Auto mode).
export async function structuredModel<T extends Record<string, unknown>>(
  feature: AiFeature,
  schema: z.ZodType<T>,
  temperature: number,
  options: GatewayModelOptions = {}
): Promise<Runnable<BaseLanguageModelInput, T>> {
  await assertAiServicesOn();
  return gatewayStructuredModel<T>(feature, schema, temperature, options);
}
