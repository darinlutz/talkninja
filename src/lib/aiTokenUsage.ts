import { AsyncLocalStorage } from 'node:async_hooks';
import { query } from './db';

// Token counts for the Admin page's AI Usage report. aiRateLimit's track() runs a route's AI work with its
// "AiUsage" row in context; the AI Gateway (src/lib/aiGateway/runtime.ts) adds each answered model call's tokens to
// that row (addTokensToCurrentAiUsage), whether it ran on the local AI server or a cloud model. A route can make
// several model calls per AI call (the Reading Test's word translation and relevance rating), so they add up. AI
// calls made outside track() (or without a chat model, e.g. speech) record none. track() also puts the caller's AI
// model category (Admin or User) and user ID in context, which the gateway uses to pick the feature's model and to
// attribute its request log.

const currentUsage = new AsyncLocalStorage<{ usageId: number | null; category: string; userId: number | null }>();

// Runs work with the AiUsage row usageId (null when the call wasn't logged), the caller's AI model category and
// their user ID in context
export function withAiUsage<T>(usageId: number | null, category: string, work: () => Promise<T>, userId: number | null = null): Promise<T> {
  return currentUsage.run({ usageId, category, userId }, work);
}

// The AI model category of the call in context, or undefined outside track()
export function currentAiModelCategory(): string | undefined {
  return currentUsage.getStore()?.category;
}

// The signed-in user of the call in context, or null
export function currentAiUserId(): number | null {
  return currentUsage.getStore()?.userId ?? null;
}

// Adds one answered model call's tokens (and its model) to the AiUsage row in context. Never fails the AI call.
export function addTokensToCurrentAiUsage(tokens: { input: number; cachedInput: number; output: number }, model: string): void {
  const usageId = currentUsage.getStore()?.usageId;
  if (usageId === undefined || usageId === null) return;
  query(
    `UPDATE "AiUsage"
     SET input_tokens = input_tokens + $2, cached_input_tokens = cached_input_tokens + $3,
         output_tokens = output_tokens + $4, model_calls = model_calls + 1, model = $5
     WHERE id = $1`,
    [usageId, tokens.input, tokens.cachedInput, tokens.output, model.slice(0, 100)]
  ).catch((error) => console.error('Failed to record AI token usage:', error));
}
