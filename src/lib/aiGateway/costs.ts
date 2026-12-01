// AI cost arithmetic (docs/ai-gateway.md): what a cloud attempt cost, what a local one would have cost on the cloud
// model it replaced (an estimate: local and cloud tokenizers differ), the budget reservation for a request in
// flight, and where spending stands against the budget. Pure: no imports but the price list, so the Admin page and
// `node --test` use the same numbers. All amounts are US dollars.

import { AI_MODEL_PRICES } from '../aiModelPrices';
import { aiModelProvider, AI_MODELS } from '../aiModelList';

export type ModelPrice = {
  provider: string;
  model: string;
  inputPerMillion: number;
  cachedInputPerMillion: number;
  outputPerMillion: number;
  // Reasoning tokens are billed as output by OpenAI and Anthropic today; a provider that bills them separately gets
  // its own rate here (null: billed as output)
  reasoningPerMillion: number | null;
  currency: 'USD';
  effectiveDate: string; // YYYY-MM-DD
  updatedAt: string; // ISO
};

export type TokenUsage = { input: number; cachedInput: number; output: number; reasoning?: number };

// The catalog the database starts from: src/lib/aiModelPrices.ts's list prices (October 2026)
export function defaultPriceCatalog(now = new Date('2026-10-01T00:00:00Z')): ModelPrice[] {
  return AI_MODELS.map((model) => ({
    provider: aiModelProvider(model),
    model,
    inputPerMillion: AI_MODEL_PRICES[model].input,
    cachedInputPerMillion: AI_MODEL_PRICES[model].cachedInput,
    outputPerMillion: AI_MODEL_PRICES[model].output,
    reasoningPerMillion: null,
    currency: 'USD' as const,
    effectiveDate: '2026-10-01',
    updatedAt: now.toISOString(),
  }));
}

const round = (usd: number) => Math.round(usd * 1e8) / 1e8;

// What a call cost: uncached input, cached input and output (reasoning at its own rate when the provider has one).
// input includes the cached part, as the providers report it.
export function costOf(usage: TokenUsage, price: ModelPrice): number {
  const uncached = Math.max(0, usage.input - usage.cachedInput);
  const reasoning = price.reasoningPerMillion !== null ? (usage.reasoning ?? 0) : 0;
  const output = Math.max(0, usage.output - reasoning);
  return round(
    (uncached * price.inputPerMillion +
      usage.cachedInput * price.cachedInputPerMillion +
      output * price.outputPerMillion +
      reasoning * (price.reasoningPerMillion ?? 0)) /
      1_000_000
  );
}

// The Mac's estimated running cost for a local call (0 unless an Admin set a rate); never a provider charge
export const localCostOf = (usage: TokenUsage, perMillion: number) => round(((usage.input + usage.output) * perMillion) / 1_000_000);

// The cloud cost a successful local call avoided: its tokens priced at the cloud model it stood in for. Labelled an
// estimate everywhere it's shown.
export const avoidedCostOf = (usage: TokenUsage, cloudPrice: ModelPrice | null) => (cloudPrice ? costOf({ ...usage, cachedInput: 0 }, cloudPrice) : 0);

// What to hold against the budget while a cloud request runs: its input as estimated, and its output at the most it
// may produce (the feature's cap, else a typical answer's worth)
export const TYPICAL_OUTPUT_TOKENS = 1_500;
export function reservationFor(price: ModelPrice | null, estimatedInputTokens: number, maxOutputTokens: number | null): number {
  if (!price) return 0;
  return costOf({ input: estimatedInputTokens, cachedInput: 0, output: maxOutputTokens ?? TYPICAL_OUTPUT_TOKENS }, price);
}

export type BudgetCheck = {
  period: 'day' | 'month';
  budget: number;
  spent: number; // settled cost plus reservations in flight
  percent: number;
  // Thresholds now crossed, highest last
  crossed: number[];
  exceeded: boolean;
};

export function budgetCheck(period: 'day' | 'month', budget: number | null, spent: number, thresholds: readonly number[]): BudgetCheck | null {
  if (budget === null) return null;
  const percent = budget === 0 ? (spent > 0 ? Infinity : 100) : (spent / budget) * 100;
  return {
    period,
    budget,
    spent: round(spent),
    percent,
    crossed: thresholds.filter((t) => percent >= t),
    exceeded: budget === 0 ? true : spent >= budget,
  };
}

// Whether a new cloud request costing about `reservation` may start: with a blocking budget, only when it fits. A
// budget of 0 with blocking means no cloud requests at all.
export function budgetAllows(budget: number | null, spent: number, reservation: number): boolean {
  if (budget === null) return true;
  if (budget === 0) return false;
  return spent + reservation <= budget;
}

// A straight-line projection of this month's spending from the days so far (UTC)
export function projectMonth(spentSoFar: number, now: Date): number {
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const elapsedDays = now.getUTCDate() - 1 + (now.getUTCHours() * 3600 + now.getUTCMinutes() * 60 + now.getUTCSeconds()) / 86_400;
  if (elapsedDays <= 0.04) return spentSoFar; // the first hour of the month says nothing yet
  return round((spentSoFar / elapsedDays) * daysInMonth);
}
