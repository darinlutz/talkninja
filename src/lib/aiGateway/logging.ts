import { notifyAdminAlert } from '../adminNotification';
import { query, transaction } from '../db';
import { budgetAllows, budgetCheck, type BudgetCheck } from './costs';
import type { BudgetSettings } from './config';
import type { BudgetReservation } from './engine';
import { ensureAiGatewaySchema } from './schema';
import { loadGatewayConfig } from './store';
import type { AttemptRecord, Recorder, RequestFinish, RequestStart } from './types';

// Writes the AI Gateway's records (docs/ai-gateway.md): one "AIRequestLogs" row per request, one "AIRequestAttempts"
// row per provider attempt, and the request's totals added to "AIUsageDaily". Writes for one request go one after
// another in the background; a failure is logged and never fails the AI request. No prompt, answer, system prompt,
// key or IP address is ever written.

export class DbRecorder implements Recorder {
  #chain: Promise<void> = Promise.resolve();
  #start: RequestStart | null = null;

  #then(work: () => Promise<unknown>) {
    this.#chain = this.#chain.then(work).then(
      () => undefined,
      (error) => console.error('AI gateway logging failed:', error instanceof Error ? error.message : error)
    );
  }

  begin(start: RequestStart) {
    this.#start = start;
    this.#then(async () => {
      await ensureAiGatewaySchema();
      await query(
        `INSERT INTO "AIRequestLogs" (request_id, created_at, user_id, feature, languages, source, routing_mode, streaming, requested_model, status, decision)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'running', $10) ON CONFLICT (request_id) DO NOTHING`,
        [
          start.requestId,
          start.startedAt,
          start.userId,
          start.feature,
          start.languages.slice(0, 5),
          start.source,
          start.routingMode,
          start.streaming,
          start.requestedModel,
          JSON.stringify(start.decision),
        ]
      );
    });
  }

  attempt(a: AttemptRecord) {
    const requestId = this.#start?.requestId;
    if (!requestId) return;
    this.#then(() =>
      query(
        `INSERT INTO "AIRequestAttempts" (request_id, attempt, started_at, provider, location, server_id, requested_model, actual_model,
           status, route_reason, is_fallback, error_category, error_message, input_tokens, cached_input_tokens, output_tokens,
           usage_estimated, latency_ms, ttft_ms, cost_usd, local_cost_usd, avoided_cost_usd, pricing)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
         ON CONFLICT (request_id, attempt) DO NOTHING`,
        [
          requestId,
          a.attempt,
          a.startedAt,
          a.provider,
          a.location,
          a.serverId,
          a.requestedModel,
          a.actualModel,
          a.status,
          a.routeReason,
          a.isFallback,
          a.errorCategory,
          a.errorMessage,
          a.usage?.input ?? null,
          a.usage?.cachedInput ?? null,
          a.usage?.output ?? null,
          a.usageEstimated,
          a.latencyMs,
          a.ttftMs,
          a.costUsd,
          a.localCostUsd,
          a.avoidedUsd,
          a.price ? JSON.stringify(a.price) : null,
        ]
      )
    );
  }

  finish(f: RequestFinish) {
    const start = this.#start;
    if (!start) return;
    this.#then(async () => {
      await query(
        `UPDATE "AIRequestLogs" SET finished_at = now(), status = $2, location = $3, provider = $4, actual_model = $5,
           input_tokens = $6, cached_input_tokens = $7, output_tokens = $8, usage_estimated = $9, cost_usd = $10,
           local_cost_usd = $11, avoided_cost_usd = $12, attempts = $13, fallback = $14, fallback_reason = $15,
           error_category = $16, latency_ms = $17, ttft_ms = $18, reserved_cost_usd = 0
         WHERE request_id = $1`,
        [
          start.requestId,
          f.status,
          f.location,
          f.provider,
          f.actualModel,
          f.usage?.input ?? null,
          f.usage?.cachedInput ?? null,
          f.usage?.output ?? null,
          f.usageEstimated,
          f.costUsd,
          f.localCostUsd,
          f.avoidedUsd,
          f.attempts,
          f.fallback,
          f.fallbackReason,
          f.errorCategory,
          f.latencyMs,
          f.ttftMs,
        ]
      );
      await query(
        `INSERT INTO "AIUsageDaily" AS d (day, feature, provider, model, location, source, requests, completed, failed, fallbacks, attempts,
           input_tokens, output_tokens, cost_usd, local_cost_usd, avoided_cost_usd, latency_ms_sum, latency_count)
         VALUES (($1::timestamptz AT TIME ZONE 'UTC')::date, $2, $3, $4, $5, $6, 1, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
         ON CONFLICT (day, feature, provider, model, location, source) DO UPDATE SET
           requests = d.requests + 1, completed = d.completed + EXCLUDED.completed, failed = d.failed + EXCLUDED.failed,
           fallbacks = d.fallbacks + EXCLUDED.fallbacks, attempts = d.attempts + EXCLUDED.attempts,
           input_tokens = d.input_tokens + EXCLUDED.input_tokens, output_tokens = d.output_tokens + EXCLUDED.output_tokens,
           cost_usd = d.cost_usd + EXCLUDED.cost_usd, local_cost_usd = d.local_cost_usd + EXCLUDED.local_cost_usd,
           avoided_cost_usd = d.avoided_cost_usd + EXCLUDED.avoided_cost_usd,
           latency_ms_sum = d.latency_ms_sum + EXCLUDED.latency_ms_sum, latency_count = d.latency_count + EXCLUDED.latency_count`,
        [
          start.startedAt,
          start.feature,
          f.provider ?? '',
          f.actualModel ?? start.requestedModel ?? '',
          f.location ?? 'none',
          start.source,
          f.status === 'completed' ? 1 : 0,
          f.status === 'completed' ? 0 : 1,
          f.fallback ? 1 : 0,
          f.attempts,
          f.usage?.input ?? 0,
          f.usage?.output ?? 0,
          f.costUsd,
          f.localCostUsd,
          f.avoidedUsd,
          f.status === 'completed' ? f.latencyMs : 0,
          f.status === 'completed' ? 1 : 0,
        ]
      );
    });
  }

  flush() {
    return this.#chain;
  }
}

// ---- Budget ----

// Reservations of requests that never finished (the server stopped) stop counting after this long
const STALE_RESERVATION = "interval '15 minutes'";

const SPEND_SQL = `
  SELECT
    coalesce(sum(cost_usd) FILTER (WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 0) AS day_cost,
    coalesce(sum(reserved_cost_usd) FILTER (WHERE status = 'running' AND created_at > now() - ${STALE_RESERVATION}
      AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 0) AS day_reserved,
    coalesce(sum(cost_usd), 0) AS month_cost,
    coalesce(sum(reserved_cost_usd) FILTER (WHERE status = 'running' AND created_at > now() - ${STALE_RESERVATION}), 0) AS month_reserved
  FROM "AIRequestLogs" WHERE created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;

// Holds `amount` against the budget for this request, under one lock for the whole site, so requests starting together
// can't all fit under the last dollar. Settled spending plus the reservations of requests still running count.
export async function reserveBudget(requestId: string, recorder: Recorder, budget: BudgetSettings, amount: number): Promise<BudgetReservation> {
  await recorder.flush();
  return transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('talkninja_ai_budget'))");
    const { rows } = await client.query(SPEND_SQL);
    const day = Number(rows[0].day_cost) + Number(rows[0].day_reserved);
    const month = Number(rows[0].month_cost) + Number(rows[0].month_reserved);
    if (!budgetAllows(budget.dailyUsd, day, amount)) return { ok: false, period: 'day' } as const;
    if (!budgetAllows(budget.monthlyUsd, month, amount)) return { ok: false, period: 'month' } as const;
    await client.query('UPDATE "AIRequestLogs" SET reserved_cost_usd = reserved_cost_usd + $2 WHERE request_id = $1', [requestId, amount]);
    return { ok: true } as const;
  });
}

export type BudgetStatus = { day: BudgetCheck | null; month: BudgetCheck | null; dayCost: number; monthCost: number; reserved: number };

export async function readBudgetStatus(budget?: BudgetSettings): Promise<BudgetStatus> {
  await ensureAiGatewaySchema();
  const b = budget ?? (await loadGatewayConfig()).budget;
  const [row] = await query<Record<string, string>>(SPEND_SQL);
  const dayCost = Number(row.day_cost);
  const monthCost = Number(row.month_cost);
  return {
    day: budgetCheck('day', b.dailyUsd, dayCost + Number(row.day_reserved), b.thresholds),
    month: budgetCheck('month', b.monthlyUsd, monthCost + Number(row.month_reserved), b.thresholds),
    dayCost,
    monthCost,
    reserved: Number(row.month_reserved),
  };
}

let lastAlertCheck = 0;

// Emails the owner once per threshold per day/month as spending crosses 50/75/90/100% (whichever are configured).
// At most one check a minute per server.
export function checkBudgetAlerts() {
  if (Date.now() - lastAlertCheck < 60_000) return;
  lastAlertCheck = Date.now();
  void (async () => {
    const config = await loadGatewayConfig();
    if (config.budget.dailyUsd === null && config.budget.monthlyUsd === null) return;
    const status = await readBudgetStatus(config.budget);
    const now = new Date();
    const keys = { day: `day:${now.toISOString().slice(0, 10)}`, month: `month:${now.toISOString().slice(0, 7)}` };
    await transaction(async (client) => {
      const { rows } = await client.query('SELECT alerts FROM "AIBudgetConfiguration" WHERE id = 1 FOR UPDATE');
      const sent = (rows[0]?.alerts ?? {}) as Record<string, number[]>;
      const next: Record<string, number[]> = { [keys.day]: sent[keys.day] ?? [], [keys.month]: sent[keys.month] ?? [] };
      const messages: string[] = [];
      for (const check of [status.day, status.month]) {
        if (!check) continue;
        const key = keys[check.period];
        for (const threshold of check.crossed) {
          if (next[key].includes(threshold)) continue;
          next[key].push(threshold);
          messages.push(
            `${check.period === 'day' ? 'Daily' : 'Monthly'} cloud AI spending reached ${threshold}% of its budget: $${check.spent.toFixed(2)} of $${check.budget.toFixed(2)}.`
          );
        }
      }
      if (messages.length === 0) return;
      await client.query('UPDATE "AIBudgetConfiguration" SET alerts = $1 WHERE id = 1', [JSON.stringify(next)]);
      const action =
        config.budget.action === 'block'
          ? 'At 100%, new cloud AI requests are refused (requests that can run on the local AI server still do).'
          : 'The budget is set to warn only; cloud requests continue.';
      void notifyAdminAlert('TalkNinja AI budget warning', `${messages.join('\n')}\n\n${action}\nAdmin > AI Management > Cost Analysis.`);
    });
  })().catch((error) => console.error('AI budget alert check failed:', error instanceof Error ? error.message : error));
}
