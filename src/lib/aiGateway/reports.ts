import { query } from '../db';
import { projectMonth } from './costs';
import { readBudgetStatus, type BudgetStatus } from './logging';
import { ensureAiGatewaySchema } from './schema';

// The numbers on the Admin page's AI Management tab (docs/ai-gateway.md). Totals and charts come from "AIUsageDaily"
// (kept after the detailed logs expire), per-user costs and the Activity Log from "AIRequestLogs" (90 days). All
// dates are UTC days. Admin tests (source adminTest) are left out of the overview and costs except where the cost
// itself was real (they're in Costs and the Activity Log).

export type DateRange = { from: string; to: string }; // YYYY-MM-DD, inclusive

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

// today | 7d | 30d | custom (from, to). A custom range is at most 400 days.
export function parseRange(range: string | null, from: string | null, to: string | null): DateRange {
  const t = today();
  if (range === 'today') return { from: t, to: t };
  if (range === '30d') return { from: addDays(t, -29), to: t };
  if (range === 'custom' && from && to && DAY.test(from) && DAY.test(to)) {
    const [a, b] = from <= to ? [from, to] : [to, from];
    return { from: a < addDays(b, -399) ? addDays(b, -399) : a, to: b };
  }
  return { from: addDays(t, -6), to: t };
}

const n = (v: unknown) => Number(v ?? 0);

type Totals = {
  requests: number;
  completed: number;
  failed: number;
  fallbacks: number;
  local: number;
  cloud: number;
  costUsd: number;
  avoidedUsd: number;
  localCostUsd: number;
  avgLocalMs: number | null;
  avgCloudMs: number | null;
};

const TOTALS_SQL = `
  coalesce(sum(requests), 0) AS requests, coalesce(sum(completed), 0) AS completed, coalesce(sum(failed), 0) AS failed,
  coalesce(sum(fallbacks), 0) AS fallbacks,
  coalesce(sum(completed) FILTER (WHERE location = 'local'), 0) AS local,
  coalesce(sum(completed) FILTER (WHERE location = 'cloud'), 0) AS cloud,
  coalesce(sum(cost_usd), 0) AS cost, coalesce(sum(avoided_cost_usd), 0) AS avoided, coalesce(sum(local_cost_usd), 0) AS local_cost,
  sum(latency_ms_sum) FILTER (WHERE location = 'local') AS local_ms, sum(latency_count) FILTER (WHERE location = 'local') AS local_n,
  sum(latency_ms_sum) FILTER (WHERE location = 'cloud') AS cloud_ms, sum(latency_count) FILTER (WHERE location = 'cloud') AS cloud_n`;

function totals(r: Record<string, unknown>): Totals {
  return {
    requests: n(r.requests),
    completed: n(r.completed),
    failed: n(r.failed),
    fallbacks: n(r.fallbacks),
    local: n(r.local),
    cloud: n(r.cloud),
    costUsd: n(r.cost),
    avoidedUsd: n(r.avoided),
    localCostUsd: n(r.local_cost),
    avgLocalMs: n(r.local_n) > 0 ? Math.round(n(r.local_ms) / n(r.local_n)) : null,
    avgCloudMs: n(r.cloud_n) > 0 ? Math.round(n(r.cloud_ms) / n(r.cloud_n)) : null,
  };
}

export type Overview = {
  range: DateRange;
  today: Totals;
  month: Totals;
  period: Totals;
  daily: { day: string; local: number; cloud: number; failed: number; fallbacks: number; costUsd: number; avoidedUsd: number; avgLocalMs: number | null; avgCloudMs: number | null }[];
  monthly: { month: string; costUsd: number; avoidedUsd: number; requests: number }[];
  byFeature: { feature: string; local: number; cloud: number; failed: number; costUsd: number }[];
  byModel: { model: string; location: string; requests: number; costUsd: number }[];
};

export async function readOverview(range: DateRange): Promise<Overview> {
  await ensureAiGatewaySchema();
  const t = today();
  const monthStart = `${t.slice(0, 7)}-01`;
  const app = `source = 'app'`;
  const [[todayRow], [monthRow], [periodRow], daily, monthly, byFeature, byModel] = await Promise.all([
    query(`SELECT ${TOTALS_SQL} FROM "AIUsageDaily" WHERE ${app} AND day = $1`, [t]),
    query(`SELECT ${TOTALS_SQL} FROM "AIUsageDaily" WHERE ${app} AND day >= $1`, [monthStart]),
    query(`SELECT ${TOTALS_SQL} FROM "AIUsageDaily" WHERE ${app} AND day BETWEEN $1 AND $2`, [range.from, range.to]),
    query(
      `SELECT d::date AS day, ${TOTALS_SQL}
       FROM generate_series($1::date, $2::date, interval '1 day') d
       LEFT JOIN "AIUsageDaily" u ON u.day = d::date AND u.${app}
       GROUP BY d ORDER BY d`,
      [range.from, range.to]
    ),
    query(
      `SELECT to_char(day, 'YYYY-MM') AS month, coalesce(sum(cost_usd), 0) AS cost, coalesce(sum(avoided_cost_usd), 0) AS avoided, sum(requests) AS requests
       FROM "AIUsageDaily" WHERE day >= (date_trunc('month', $1::date) - interval '11 months') GROUP BY 1 ORDER BY 1`,
      [t]
    ),
    query(
      `SELECT feature, coalesce(sum(completed) FILTER (WHERE location = 'local'), 0) AS local,
         coalesce(sum(completed) FILTER (WHERE location = 'cloud'), 0) AS cloud, coalesce(sum(failed), 0) AS failed, coalesce(sum(cost_usd), 0) AS cost
       FROM "AIUsageDaily" WHERE ${app} AND day BETWEEN $1 AND $2 GROUP BY feature ORDER BY sum(requests) DESC`,
      [range.from, range.to]
    ),
    query(
      `SELECT model, location, sum(requests) AS requests, coalesce(sum(cost_usd), 0) AS cost
       FROM "AIUsageDaily" WHERE ${app} AND day BETWEEN $1 AND $2 AND model <> '' GROUP BY model, location ORDER BY sum(requests) DESC LIMIT 12`,
      [range.from, range.to]
    ),
  ]);
  return {
    range,
    today: totals(todayRow),
    month: totals(monthRow),
    period: totals(periodRow),
    daily: daily.map((r) => {
      const x = totals(r);
      return {
        day: new Date(r.day as string).toISOString().slice(0, 10),
        local: x.local,
        cloud: x.cloud,
        failed: x.failed,
        fallbacks: x.fallbacks,
        costUsd: x.costUsd,
        avoidedUsd: x.avoidedUsd,
        avgLocalMs: x.avgLocalMs,
        avgCloudMs: x.avgCloudMs,
      };
    }),
    monthly: monthly.map((r) => ({ month: String(r.month), costUsd: n(r.cost), avoidedUsd: n(r.avoided), requests: n(r.requests) })),
    byFeature: byFeature.map((r) => ({ feature: String(r.feature), local: n(r.local), cloud: n(r.cloud), failed: n(r.failed), costUsd: n(r.cost) })),
    byModel: byModel.map((r) => ({ model: String(r.model), location: String(r.location), requests: n(r.requests), costUsd: n(r.cost) })),
  };
}

export type FeatureToday = Record<string, { requests: number; avgLatencyMs: number | null; costUsd: number }>;

export async function readFeatureToday(): Promise<FeatureToday> {
  await ensureAiGatewaySchema();
  const rows = await query(
    `SELECT feature, sum(requests) AS requests, sum(latency_ms_sum) AS ms, sum(latency_count) AS cnt, sum(cost_usd) AS cost
     FROM "AIUsageDaily" WHERE day = $1 AND source = 'app' GROUP BY feature`,
    [today()]
  );
  return Object.fromEntries(
    rows.map((r) => [String(r.feature), { requests: n(r.requests), avgLatencyMs: n(r.cnt) > 0 ? Math.round(n(r.ms) / n(r.cnt)) : null, costUsd: n(r.cost) }])
  );
}

export type CostAnalysis = {
  range: DateRange;
  budget: BudgetStatus;
  projectedMonthUsd: number;
  totals: { costUsd: number; avoidedUsd: number; localCostUsd: number; requests: number; cloudRequests: number; avgCostPerRequest: number; avgCostPerCloudRequest: number };
  daily: { day: string; costUsd: number; avoidedUsd: number }[];
  weekly: { week: string; costUsd: number; avoidedUsd: number }[];
  monthly: { month: string; costUsd: number; avoidedUsd: number }[];
  byProvider: { provider: string; costUsd: number; requests: number }[];
  byModel: { model: string; provider: string; costUsd: number; attempts: number; inputTokens: number; outputTokens: number }[];
  byFeature: { feature: string; costUsd: number; avoidedUsd: number; requests: number }[];
  byUser: { userId: number | null; userName: string | null; costUsd: number; requests: number }[];
  estimatedShare: number; // share of cost computed from estimated tokens
};

export async function readCosts(range: DateRange): Promise<CostAnalysis> {
  await ensureAiGatewaySchema();
  const t = today();
  const within = 'day BETWEEN $1 AND $2';
  const attemptsWithin = `started_at >= $1::date AND started_at < ($2::date + 1)`;
  const [[sum], daily, weekly, monthly, byProvider, byModel, byFeature, byUser, [estimated], budget, [monthSoFar]] = await Promise.all([
    query(
      `SELECT coalesce(sum(cost_usd), 0) AS cost, coalesce(sum(avoided_cost_usd), 0) AS avoided, coalesce(sum(local_cost_usd), 0) AS local_cost,
         coalesce(sum(requests), 0) AS requests, coalesce(sum(requests) FILTER (WHERE location = 'cloud'), 0) AS cloud
       FROM "AIUsageDaily" WHERE ${within}`,
      [range.from, range.to]
    ),
    query(
      `SELECT d::date AS day, coalesce(sum(u.cost_usd), 0) AS cost, coalesce(sum(u.avoided_cost_usd), 0) AS avoided
       FROM generate_series($1::date, $2::date, interval '1 day') d LEFT JOIN "AIUsageDaily" u ON u.day = d::date GROUP BY d ORDER BY d`,
      [range.from, range.to]
    ),
    query(
      `SELECT to_char(date_trunc('week', day), 'YYYY-MM-DD') AS week, sum(cost_usd) AS cost, sum(avoided_cost_usd) AS avoided
       FROM "AIUsageDaily" WHERE day >= ($1::date - 83) GROUP BY 1 ORDER BY 1`,
      [t]
    ),
    query(
      `SELECT to_char(day, 'YYYY-MM') AS month, sum(cost_usd) AS cost, sum(avoided_cost_usd) AS avoided
       FROM "AIUsageDaily" WHERE day >= (date_trunc('month', $1::date) - interval '11 months') GROUP BY 1 ORDER BY 1`,
      [t]
    ),
    query(
      `SELECT provider, sum(cost_usd) AS cost, count(*) AS requests FROM "AIRequestAttempts"
       WHERE ${attemptsWithin} AND location = 'cloud' GROUP BY provider ORDER BY 2 DESC`,
      [range.from, range.to]
    ),
    query(
      `SELECT requested_model AS model, provider, sum(cost_usd) AS cost, count(*) AS attempts,
         coalesce(sum(input_tokens), 0) AS input, coalesce(sum(output_tokens), 0) AS output
       FROM "AIRequestAttempts" WHERE ${attemptsWithin} AND location = 'cloud' GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20`,
      [range.from, range.to]
    ),
    query(
      `SELECT feature, sum(cost_usd) AS cost, sum(avoided_cost_usd) AS avoided, sum(requests) AS requests
       FROM "AIUsageDaily" WHERE ${within} GROUP BY feature ORDER BY 2 DESC`,
      [range.from, range.to]
    ),
    query(
      `SELECT l.user_id, u.user_name, sum(l.cost_usd) AS cost, count(*) AS requests
       FROM "AIRequestLogs" l LEFT JOIN "Users" u ON u.id = l.user_id
       WHERE l.created_at >= $1::date AND l.created_at < ($2::date + 1)
       GROUP BY l.user_id, u.user_name HAVING sum(l.cost_usd) > 0 ORDER BY 3 DESC LIMIT 20`,
      [range.from, range.to]
    ),
    query(
      `SELECT coalesce(sum(cost_usd) FILTER (WHERE usage_estimated), 0) AS est, coalesce(sum(cost_usd), 0) AS total
       FROM "AIRequestAttempts" WHERE ${attemptsWithin} AND location = 'cloud'`,
      [range.from, range.to]
    ),
    readBudgetStatus(),
    query(`SELECT coalesce(sum(cost_usd), 0) AS cost FROM "AIUsageDaily" WHERE day >= date_trunc('month', $1::date)`, [t]),
  ]);
  const requests = n(sum.requests);
  const cloud = n(sum.cloud);
  return {
    range,
    budget,
    projectedMonthUsd: projectMonth(n(monthSoFar.cost), new Date()),
    totals: {
      costUsd: n(sum.cost),
      avoidedUsd: n(sum.avoided),
      localCostUsd: n(sum.local_cost),
      requests,
      cloudRequests: cloud,
      avgCostPerRequest: requests ? n(sum.cost) / requests : 0,
      avgCostPerCloudRequest: cloud ? n(sum.cost) / cloud : 0,
    },
    daily: daily.map((r) => ({ day: new Date(r.day as string).toISOString().slice(0, 10), costUsd: n(r.cost), avoidedUsd: n(r.avoided) })),
    weekly: weekly.map((r) => ({ week: String(r.week), costUsd: n(r.cost), avoidedUsd: n(r.avoided) })),
    monthly: monthly.map((r) => ({ month: String(r.month), costUsd: n(r.cost), avoidedUsd: n(r.avoided) })),
    byProvider: byProvider.map((r) => ({ provider: String(r.provider), costUsd: n(r.cost), requests: n(r.requests) })),
    byModel: byModel.map((r) => ({ model: String(r.model), provider: String(r.provider), costUsd: n(r.cost), attempts: n(r.attempts), inputTokens: n(r.input), outputTokens: n(r.output) })),
    byFeature: byFeature.map((r) => ({ feature: String(r.feature), costUsd: n(r.cost), avoidedUsd: n(r.avoided), requests: n(r.requests) })),
    byUser: byUser.map((r) => ({ userId: r.user_id === null ? null : n(r.user_id), userName: (r.user_name as string | null) ?? null, costUsd: n(r.cost), requests: n(r.requests) })),
    estimatedShare: n(estimated.total) > 0 ? n(estimated.est) / n(estimated.total) : 0,
  };
}

// ---- Activity Log ----

export const LOG_SORTS = { time: 'l.created_at', cost: 'l.cost_usd', tokens: 'coalesce(l.input_tokens, 0) + coalesce(l.output_tokens, 0)', latency: 'l.latency_ms' } as const;
export type LogSort = keyof typeof LOG_SORTS;

export type LogFilters = {
  from: string | null;
  to: string | null;
  user: string | null; // user ID, or part of a name or email address
  feature: string | null;
  language: string | null;
  model: string | null;
  provider: string | null;
  location: 'local' | 'cloud' | null;
  status: string | null;
  fallback: boolean | null;
  source: 'app' | 'adminTest' | null;
  requestId: string | null;
};

const clip = (v: string | null, max = 100) => (v && v.trim() ? v.trim().slice(0, max) : null);

export function parseLogFilters(params: URLSearchParams): LogFilters {
  const day = (v: string | null) => (v && DAY.test(v) ? v : null);
  const location = params.get('location');
  const fallback = params.get('fallback');
  const source = params.get('source');
  return {
    from: day(params.get('from')),
    to: day(params.get('to')),
    user: clip(params.get('user')),
    feature: clip(params.get('feature'), 40),
    language: clip(params.get('language'), 40),
    model: clip(params.get('model')),
    provider: clip(params.get('provider'), 40),
    location: location === 'local' || location === 'cloud' ? location : null,
    status: clip(params.get('status'), 20),
    fallback: fallback === 'yes' ? true : fallback === 'no' ? false : null,
    source: source === 'app' || source === 'adminTest' ? source : null,
    requestId: clip(params.get('requestId'), 36),
  };
}

function whereFor(f: LogFilters): { sql: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (clause: string, value: unknown) => {
    params.push(value);
    where.push(clause.replaceAll('$?', `$${params.length}`));
  };
  if (f.from) add('l.created_at >= $?::date', f.from);
  if (f.to) add('l.created_at < ($?::date + 1)', f.to);
  if (f.user) {
    if (/^\d+$/.test(f.user)) add('l.user_id = $?::int', Number(f.user));
    else add(`(u.user_name ILIKE $? OR u.email_address ILIKE $?)`, `%${f.user.replace(/[%_\\]/g, '\\$&')}%`);
  }
  if (f.feature) add('l.feature = $?', f.feature);
  if (f.language) add('$? = ANY (l.languages)', f.language);
  if (f.model) add('(l.actual_model = $? OR l.requested_model = $?)', f.model);
  if (f.provider) add('l.provider = $?', f.provider);
  if (f.location) add('l.location = $?', f.location);
  if (f.status) add('l.status = $?', f.status);
  if (f.fallback !== null) add('l.fallback = $?', f.fallback);
  if (f.source) add('l.source = $?', f.source);
  if (f.requestId && /^[0-9a-f-]{8,36}$/i.test(f.requestId)) add('l.request_id::text LIKE $?', `${f.requestId.toLowerCase()}%`);
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

export type LogRow = {
  requestId: string;
  createdAt: string;
  userId: number | null;
  userName: string | null;
  feature: string;
  languages: string[];
  source: string;
  routingMode: string;
  requestedModel: string | null;
  actualModel: string | null;
  provider: string | null;
  location: string | null;
  status: string;
  attempts: number;
  fallback: boolean;
  fallbackReason: string | null;
  errorCategory: string | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  usageEstimated: boolean;
  latencyMs: number | null;
  ttftMs: number | null;
  costUsd: number;
  avoidedUsd: number;
  streaming: boolean;
};

const LOG_COLUMNS = `l.*, u.user_name`;

function logRow(r: Record<string, unknown>): LogRow {
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    requestId: String(r.request_id),
    createdAt: new Date(r.created_at as string).toISOString(),
    userId: num(r.user_id),
    userName: (r.user_name as string | null) ?? null,
    feature: String(r.feature),
    languages: (r.languages as string[]) ?? [],
    source: String(r.source),
    routingMode: String(r.routing_mode),
    requestedModel: (r.requested_model as string | null) ?? null,
    actualModel: (r.actual_model as string | null) ?? null,
    provider: (r.provider as string | null) ?? null,
    location: (r.location as string | null) ?? null,
    status: String(r.status),
    attempts: Number(r.attempts),
    fallback: Boolean(r.fallback),
    fallbackReason: (r.fallback_reason as string | null) ?? null,
    errorCategory: (r.error_category as string | null) ?? null,
    inputTokens: num(r.input_tokens),
    cachedInputTokens: num(r.cached_input_tokens),
    outputTokens: num(r.output_tokens),
    usageEstimated: Boolean(r.usage_estimated),
    latencyMs: num(r.latency_ms),
    ttftMs: num(r.ttft_ms),
    costUsd: Number(r.cost_usd),
    avoidedUsd: Number(r.avoided_cost_usd),
    streaming: Boolean(r.streaming),
  };
}

export const LOG_PAGE_SIZE = 25;

export async function readLogs(filters: LogFilters, sort: LogSort, descending: boolean, page: number) {
  await ensureAiGatewaySchema();
  const { sql, params } = whereFor(filters);
  const from = `"AIRequestLogs" l LEFT JOIN "Users" u ON u.id = l.user_id`;
  const order = `${LOG_SORTS[sort]} ${descending ? 'DESC' : 'ASC'} NULLS LAST, l.created_at DESC`;
  const offset = Math.max(0, page - 1) * LOG_PAGE_SIZE;
  const [rows, [count]] = await Promise.all([
    query(`SELECT ${LOG_COLUMNS} FROM ${from} ${sql} ORDER BY ${order} LIMIT ${LOG_PAGE_SIZE} OFFSET ${offset}`, params),
    query(`SELECT count(*) AS total FROM ${from} ${sql}`, params),
  ]);
  return { rows: rows.map(logRow), total: Number(count.total), page, pageSize: LOG_PAGE_SIZE };
}

export type AttemptRow = {
  attempt: number;
  startedAt: string;
  provider: string;
  location: string;
  serverId: string | null;
  requestedModel: string;
  actualModel: string | null;
  status: string;
  routeReason: string;
  isFallback: boolean;
  errorCategory: string | null;
  errorMessage: string | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  usageEstimated: boolean;
  latencyMs: number;
  ttftMs: number | null;
  costUsd: number;
  avoidedUsd: number;
  pricing: unknown;
};

export async function readLogDetail(requestId: string): Promise<{ log: LogRow; decision: unknown; attempts: AttemptRow[] } | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) return null;
  await ensureAiGatewaySchema();
  const [log] = await query(`SELECT ${LOG_COLUMNS} FROM "AIRequestLogs" l LEFT JOIN "Users" u ON u.id = l.user_id WHERE l.request_id = $1`, [requestId]);
  if (!log) return null;
  const attempts = await query('SELECT * FROM "AIRequestAttempts" WHERE request_id = $1 ORDER BY attempt', [requestId]);
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    log: logRow(log),
    decision: log.decision,
    attempts: attempts.map((a) => ({
      attempt: Number(a.attempt),
      startedAt: new Date(a.started_at as string).toISOString(),
      provider: String(a.provider),
      location: String(a.location),
      serverId: (a.server_id as string | null) ?? null,
      requestedModel: String(a.requested_model),
      actualModel: (a.actual_model as string | null) ?? null,
      status: String(a.status),
      routeReason: String(a.route_reason),
      isFallback: Boolean(a.is_fallback),
      errorCategory: (a.error_category as string | null) ?? null,
      errorMessage: (a.error_message as string | null) ?? null,
      inputTokens: num(a.input_tokens),
      cachedInputTokens: num(a.cached_input_tokens),
      outputTokens: num(a.output_tokens),
      usageEstimated: Boolean(a.usage_estimated),
      latencyMs: Number(a.latency_ms),
      ttftMs: num(a.ttft_ms),
      costUsd: Number(a.cost_usd),
      avoidedUsd: Number(a.avoided_cost_usd),
      pricing: a.pricing,
    })),
  };
}

const csvCell = (value: unknown) => {
  const text = value === null || value === undefined ? '' : Array.isArray(value) ? value.join(' ') : String(value);
  // Quote everything, double inner quotes, and defuse spreadsheet formulas
  return `"${(/^[=+\-@\t\r]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;
};

export async function exportLogsCsv(filters: LogFilters, sort: LogSort, descending: boolean): Promise<string> {
  await ensureAiGatewaySchema();
  const { sql, params } = whereFor(filters);
  const rows = await query(
    `SELECT ${LOG_COLUMNS} FROM "AIRequestLogs" l LEFT JOIN "Users" u ON u.id = l.user_id ${sql}
     ORDER BY ${LOG_SORTS[sort]} ${descending ? 'DESC' : 'ASC'} NULLS LAST LIMIT 50000`,
    params
  );
  const headers = [
    'timestamp', 'request_id', 'user_id', 'user_name', 'feature', 'languages', 'source', 'routing_mode', 'requested_model', 'actual_model',
    'provider', 'location', 'status', 'attempts', 'fallback', 'fallback_reason', 'error_category', 'input_tokens', 'cached_input_tokens',
    'output_tokens', 'usage_estimated', 'latency_ms', 'ttft_ms', 'cost_usd', 'cost_avoided_usd_estimate',
  ];
  const lines = rows.map(logRow).map((r) =>
    [
      r.createdAt, r.requestId, r.userId, r.userName, r.feature, r.languages, r.source, r.routingMode, r.requestedModel, r.actualModel,
      r.provider, r.location, r.status, r.attempts, r.fallback, r.fallbackReason, r.errorCategory, r.inputTokens, r.cachedInputTokens,
      r.outputTokens, r.usageEstimated, r.latencyMs, r.ttftMs, r.costUsd.toFixed(8), r.avoidedUsd.toFixed(8),
    ].map(csvCell).join(',')
  );
  return [headers.join(','), ...lines].join('\r\n');
}
