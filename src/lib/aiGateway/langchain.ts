// The AI Gateway as LangChain runnables (docs/ai-gateway.md), so the features' chains (prompt templates with system
// prompts, conversation history placeholders and variables, piped into a model) work unchanged: chatModel() returns
// a GatewayChatModel and structuredModel() a runnable that answers in the schema's shape (src/lib/aiModels.ts).

import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager';
import type { BaseLanguageModelInput } from '@langchain/core/language_models/base';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, AIMessageChunk, coerceMessageLikeToMessage, HumanMessage, type BaseMessage, type BaseMessageLike } from '@langchain/core/messages';
import { ChatGenerationChunk, type ChatResult } from '@langchain/core/outputs';
import { RunnableLambda, type Runnable } from '@langchain/core/runnables';
import type { z } from 'zod';
import { SYSTEM_AI_MODEL_CATEGORY, type AiFeature } from '../aiModelList';
import { currentAiModelCategory, currentAiUserId } from '../aiTokenUsage';
import type { Capability } from './config';
import { runGateway, streamGateway } from './runtime';
import type { GatewayContext, GatewayRequest, RequestSource } from './types';

export type GatewayModelOptions = {
  // The languages the request reads or writes (e.g. the language being learned and the learner's own)
  languages?: (string | null | undefined)[];
  capabilities?: Capability[];
  source?: RequestSource;
  force?: GatewayRequest['force'];
};

function contextFor(options: GatewayModelOptions): GatewayContext {
  return {
    userId: currentAiUserId(),
    category: currentAiModelCategory() ?? SYSTEM_AI_MODEL_CATEGORY,
    languages: [...new Set((options.languages ?? []).filter((l): l is string => typeof l === 'string' && l.length > 0))],
    source: options.source ?? 'app',
  };
}

export function toMessages(input: BaseLanguageModelInput): BaseMessage[] {
  if (typeof input === 'string') return [new HumanMessage(input)];
  if (Array.isArray(input)) return (input as BaseMessageLike[]).map((m) => coerceMessageLikeToMessage(m));
  return (input as { toChatMessages: () => BaseMessage[] }).toChatMessages();
}

export class GatewayChatModel extends BaseChatModel {
  readonly #feature: AiFeature;
  readonly #temperature: number;
  readonly #options: GatewayModelOptions;

  constructor(feature: AiFeature, temperature: number, options: GatewayModelOptions = {}) {
    super({});
    this.#feature = feature;
    this.#temperature = temperature;
    this.#options = options;
  }

  _llmType() {
    return 'talkninja-ai-gateway';
  }

  #request(messages: BaseMessage[], signal: AbortSignal | undefined): GatewayRequest {
    return {
      feature: this.#feature,
      messages,
      output: { kind: 'text' },
      temperature: this.#temperature,
      capabilities: this.#options.capabilities,
      context: contextFor(this.#options),
      signal,
      force: this.#options.force,
    };
  }

  async _generate(messages: BaseMessage[], options: this['ParsedCallOptions']): Promise<ChatResult> {
    const result = await runGateway(this.#request(messages, options.signal));
    const message = result.message ?? new AIMessage(result.text);
    message.response_metadata = { ...message.response_metadata, gateway: { requestId: result.requestId, location: result.location, provider: result.provider } };
    return { generations: [{ text: result.text, message }] };
  }

  // Streams through the gateway: it falls back only before the first token (AiGatewayError streamInterrupted after)
  async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this['ParsedCallOptions'],
    runManager?: CallbackManagerForLLMRun
  ): AsyncGenerator<ChatGenerationChunk> {
    const gen = streamGateway({ ...this.#request(messages, options.signal), capabilities: [...(this.#options.capabilities ?? []), 'streaming'] });
    while (true) {
      const next = await gen.next();
      if (next.done) {
        const usage = next.value.usage;
        yield new ChatGenerationChunk({
          text: '',
          message: new AIMessageChunk({
            content: '',
            response_metadata: { model_name: next.value.model, gateway: { requestId: next.value.requestId, location: next.value.location } },
            usage_metadata: usage ? { input_tokens: usage.input, output_tokens: usage.output, total_tokens: usage.input + usage.output } : undefined,
          }),
        });
        return;
      }
      const text = next.value.text;
      yield new ChatGenerationChunk({ text, message: new AIMessageChunk({ content: text }) });
      await runManager?.handleLLMNewToken(text);
    }
  }
}

export function gatewayStructuredModel<T extends Record<string, unknown>>(
  feature: AiFeature,
  schema: z.ZodType<T>,
  temperature: number,
  options: GatewayModelOptions = {}
): Runnable<BaseLanguageModelInput, T> {
  return RunnableLambda.from(async (input: BaseLanguageModelInput, config) => {
    const result = await runGateway<T>({
      feature,
      messages: toMessages(input),
      output: { kind: 'json', schema, name: feature },
      temperature,
      capabilities: options.capabilities,
      context: contextFor(options),
      signal: config?.signal,
      force: options.force,
    });
    return result.parsed as T;
  }).withConfig({ runName: `ai-gateway:${feature}` }) as Runnable<BaseLanguageModelInput, T>;
}
