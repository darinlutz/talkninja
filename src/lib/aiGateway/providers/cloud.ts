// The cloud providers (OpenAI and Anthropic, through LangChain) behind the AI Gateway (docs/ai-gateway.md). The only
// place that builds a cloud chat model (scripts/ai-guard.test.mjs checks), with the same settings the features always
// used: Claude models get no temperature and low effort; gpt-5 and later are reasoning models on the Responses API
// with low reasoning effort instead of a temperature. Structured answers use LangChain's withStructuredOutput as
// before (Claude: native JSON schema; OpenAI: its default), with the raw message kept for the token counts. The
// SDKs' own retries are off: the gateway retries, logs each attempt, and stops at its limits.

import { ChatAnthropic } from '@langchain/anthropic';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { AIMessage, AIMessageChunk } from '@langchain/core/messages';
import { ChatOpenAI } from '@langchain/openai';
import { aiModelProvider, isClaudeModel } from '../../aiModelList';
import type { AiProvider, ProviderCall, ProviderResult, StreamChunk, TokenUsage } from '../types';

const isReasoningModel = (model: string) => model.startsWith('gpt-5');

export function makeCloudChatModel(model: string, temperature: number, options: { maxOutputTokens?: number | null; timeoutMs?: number } = {}): BaseChatModel {
  const common = { maxRetries: 0, ...(options.timeoutMs ? { timeout: options.timeoutMs } : {}) };
  if (isClaudeModel(model)) {
    if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not configured');
    return new ChatAnthropic({ model, maxTokens: options.maxOutputTokens ?? 16000, outputConfig: { effort: 'low' }, ...common });
  }
  if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is not configured');
  const maxTokens = options.maxOutputTokens ? { maxTokens: options.maxOutputTokens } : {};
  return isReasoningModel(model)
    ? new ChatOpenAI({ model, reasoning: { effort: 'low' }, useResponsesApi: true, ...maxTokens, ...common })
    : new ChatOpenAI({ model, temperature, ...maxTokens, ...common });
}

type UsageMetadata = { input_tokens?: number; output_tokens?: number; input_token_details?: { cache_read?: number }; output_token_details?: { reasoning?: number } };

export function usageOfMessage(message: AIMessage | AIMessageChunk | null | undefined): TokenUsage | null {
  const usage = message?.usage_metadata as UsageMetadata | undefined;
  if (!usage || typeof usage.input_tokens !== 'number') return null;
  return {
    input: usage.input_tokens,
    cachedInput: usage.input_token_details?.cache_read ?? 0,
    output: usage.output_tokens ?? 0,
    reasoning: usage.output_token_details?.reasoning ?? 0,
  };
}

function actualModelOf(message: AIMessage | null | undefined): string | null {
  const meta = (message?.response_metadata ?? {}) as Record<string, unknown>;
  const name = meta.model_name ?? meta.model;
  return typeof name === 'string' && name ? name.slice(0, 200) : null;
}

export function cloudProvider(model: string): AiProvider {
  return {
    name: aiModelProvider(model),
    location: 'cloud',
    async generate(call: ProviderCall): Promise<ProviderResult> {
      const chat = makeCloudChatModel(model, call.temperature, { maxOutputTokens: call.maxOutputTokens, timeoutMs: call.timeoutMs });
      if (call.output.kind === 'json') {
        const structured = chat.withStructuredOutput(call.output.schema, {
          includeRaw: true,
          ...(isClaudeModel(model) ? { method: 'jsonSchema' as const } : {}),
        });
        const answer = (await structured.invoke(call.messages, { signal: call.signal })) as { raw: AIMessage; parsed: unknown };
        return {
          text: answer.raw?.text ?? '',
          parsed: answer.parsed ?? null,
          actualModel: actualModelOf(answer.raw),
          usage: usageOfMessage(answer.raw),
          raw: answer.raw,
        };
      }
      const message = (await chat.invoke(call.messages, { signal: call.signal })) as AIMessage;
      return { text: message.text ?? '', actualModel: actualModelOf(message), usage: usageOfMessage(message), raw: message };
    },
    async *stream(call: ProviderCall): AsyncIterable<StreamChunk> {
      const chat = makeCloudChatModel(model, call.temperature, { maxOutputTokens: call.maxOutputTokens, timeoutMs: call.timeoutMs });
      for await (const chunk of await chat.stream(call.messages, { signal: call.signal })) {
        yield { text: chunk.text ?? '', usage: usageOfMessage(chunk), actualModel: actualModelOf(chunk as unknown as AIMessage) };
      }
    },
  };
}
