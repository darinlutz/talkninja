import { AI_FEATURE_VALUES, isAiFeature, type AiFeature } from '../aiModelList';
import { query, transaction } from '../db';
import {
  parseBudget,
  parseFeatureSettings,
  parseGlobalSettings,
  parseLocalModel,
  type BudgetSettings,
  type FeatureSettings,
  type GlobalAiSettings,
  type LocalModelInfo,
} from './config';
import type { ModelPrice } from './costs';
import type { Heartbeat } from './routing';
import { ensureAiGatewaySchema } from './schema';

// The AI Gateway's saved configuration (docs/ai-gateway.md): read through a 5-second cache, so a change on the Admin
// page applies to every request within 5 s without a restart (and at once on the server that saved it). Every
// change is written to "AIConfigurationAuditLog" with what it was before.

export type GatewayConfig = {
  global: GlobalAiSettings;
  version: number;
  updatedAt: string | null;
  features: Record<AiFeature, FeatureSettings>;
  featureUpdatedAt: Partial<Record<AiFeature, string>>;
  localModels: LocalModelInfo[];
  prices: Map<string, ModelPrice>;
  budget: BudgetSettings;
};

const CACHE_MS = 5_000;
let cached: { at: number; config: GatewayConfig } | null = null;

export function invalidateGatewayConfig() {
  cached = null;
}

const num = (value: unknown) => (value === null || value === undefined ? null : Number(value));
const isoDate = (value: unknown) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));

function priceRow(r: Record<string, unknown>): ModelPrice {
  return {
    provider: String(r.provider),
    model: String(r.model),
    inputPerMillion: Number(r.input_per_million),
    cachedInputPerMillion: Number(r.cached_input_per_million),
    outputPerMillion: Number(r.output_per_million),
    reasoningPerMillion: num(r.reasoning_per_million),
    currency: 'USD',
    effectiveDate: isoDate(r.effective_date),
    updatedAt: new Date(r.updated_at as string).toISOString(),
  };
}

export async function loadGatewayConfig(fresh = false): Promise<GatewayConfig> {
  if (!fresh && cached && Date.now() - cached.at < CACHE_MS) return cached.config;
  await ensureAiGatewaySchema();
  const [globalRows, featureRows, modelRows, priceRows, budgetRows] = await Promise.all([
    query<{ settings: unknown; version: number; updated_at: Date }>('SELECT settings, version, updated_at FROM "AIConfiguration" WHERE id = 1'),
    query<{ feature: string; settings: unknown; updated_at: Date }>('SELECT feature, settings, updated_at FROM "AIFeatureConfiguration"'),
    query<Record<string, unknown>>('SELECT * FROM "AIModels" ORDER BY id'),
    // The price in force for each model: its latest effective date that has started
    query<Record<string, unknown>>(
      `SELECT DISTINCT ON (model) * FROM "AIModelPricing" WHERE effective_date <= (now() AT TIME ZONE 'UTC')::date
       ORDER BY model, effective_date DESC`
    ),
    query<Record<string, unknown>>('SELECT daily_usd, monthly_usd, thresholds, action FROM "AIBudgetConfiguration" WHERE id = 1'),
  ]);
  const saved = new Map(featureRows.filter((r) => isAiFeature(r.feature)).map((r) => [r.feature as AiFeature, r]));
  const config: GatewayConfig = {
    global: parseGlobalSettings(globalRows[0]?.settings),
    version: globalRows[0]?.version ?? 1,
    updatedAt: globalRows[0]?.updated_at ? new Date(globalRows[0].updated_at).toISOString() : null,
    features: Object.fromEntries(AI_FEATURE_VALUES.map((f) => [f, parseFeatureSettings(f, saved.get(f)?.settings)])) as Record<AiFeature, FeatureSettings>,
    featureUpdatedAt: Object.fromEntries([...saved].map(([f, r]) => [f, new Date(r.updated_at).toISOString()])),
    localModels: modelRows
      .map((r) =>
        parseLocalModel({
          id: r.id,
          label: r.label,
          enabled: r.enabled,
          contextTokens: r.context_tokens,
          capabilities: r.capabilities,
          languages: r.languages,
          requestExtras: r.request_extras,
          notes: r.notes,
        })
      )
      .filter((m): m is LocalModelInfo => m !== null),
    prices: new Map(priceRows.map((r) => [String(r.model), priceRow(r)])),
    budget: parseBudget({
      dailyUsd: num(budgetRows[0]?.daily_usd),
      monthlyUsd: num(budgetRows[0]?.monthly_usd),
      thresholds: budgetRows[0]?.thresholds,
      action: budgetRows[0]?.action,
    }),
  };
  cached = { at: Date.now(), config };
  return config;
}

export async function audit(userId: number | null, action: string, target: string | null, before: unknown, after: unknown) {
  await query(`INSERT INTO "AIConfigurationAuditLog" (user_id, action, target, before, after) VALUES ($1, $2, $3, $4, $5)`, [
    userId,
    action,
    target,
    before === undefined ? null : JSON.stringify(before),
    after === undefined ? null : JSON.stringify(after),
  ]);
}

export async function saveGlobalSettings(settings: GlobalAiSettings, userId: number): Promise<void> {
  const before = (await loadGatewayConfig(true)).global;
  await query(`UPDATE "AIConfiguration" SET settings = $1, version = version + 1, updated_at = now(), updated_by = $2 WHERE id = 1`, [
    JSON.stringify(settings),
    userId,
  ]);
  await audit(userId, 'global.update', 'global', before, settings);
  invalidateGatewayConfig();
}

export async function saveFeatureSettings(feature: AiFeature, settings: FeatureSettings | null, userId: number): Promise<void> {
  const before = (await loadGatewayConfig(true)).features[feature];
  if (settings === null) await query('DELETE FROM "AIFeatureConfiguration" WHERE feature = $1', [feature]);
  else {
    await query(
      `INSERT INTO "AIFeatureConfiguration" (feature, settings, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (feature) DO UPDATE SET settings = EXCLUDED.settings, updated_at = now(), updated_by = EXCLUDED.updated_by`,
      [feature, JSON.stringify(settings), userId]
    );
  }
  await audit(userId, settings === null ? 'feature.reset' : 'feature.update', feature, before, settings);
  invalidateGatewayConfig();
}

export async function saveLocalModel(model: LocalModelInfo, userId: number): Promise<void> {
  const before = (await loadGatewayConfig(true)).localModels.find((m) => m.id === model.id) ?? null;
  await query(
    `INSERT INTO "AIModels" (id, label, enabled, context_tokens, capabilities, languages, request_extras, notes, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (id) DO UPDATE SET label = EXCLUDED.label, enabled = EXCLUDED.enabled, context_tokens = EXCLUDED.context_tokens,
       capabilities = EXCLUDED.capabilities, languages = EXCLUDED.languages, request_extras = EXCLUDED.request_extras,
       notes = EXCLUDED.notes, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [model.id, model.label, model.enabled, model.contextTokens, JSON.stringify(model.capabilities), JSON.stringify(model.languages), JSON.stringify(model.requestExtras), model.notes, userId]
  );
  await audit(userId, before ? 'model.update' : 'model.add', model.id, before, model);
  invalidateGatewayConfig();
}

export async function deleteLocalModel(id: string, userId: number): Promise<boolean> {
  const rows = await query<{ id: string }>('DELETE FROM "AIModels" WHERE id = $1 RETURNING id', [id]);
  if (rows.length) await audit(userId, 'model.delete', id, null, null);
  invalidateGatewayConfig();
  return rows.length > 0;
}

export async function savePrice(price: Omit<ModelPrice, 'updatedAt' | 'currency'>, userId: number): Promise<void> {
  const before = (await loadGatewayConfig(true)).prices.get(price.model) ?? null;
  await query(
    `INSERT INTO "AIModelPricing" (provider, model, input_per_million, cached_input_per_million, output_per_million, reasoning_per_million, effective_date, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (model, effective_date) DO UPDATE SET input_per_million = EXCLUDED.input_per_million,
       cached_input_per_million = EXCLUDED.cached_input_per_million, output_per_million = EXCLUDED.output_per_million,
       reasoning_per_million = EXCLUDED.reasoning_per_million, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [price.provider, price.model, price.inputPerMillion, price.cachedInputPerMillion, price.outputPerMillion, price.reasoningPerMillion, price.effectiveDate, userId]
  );
  await audit(userId, 'pricing.update', price.model, before, price);
  invalidateGatewayConfig();
}

export async function listPriceHistory(): Promise<ModelPrice[]> {
  await ensureAiGatewaySchema();
  const rows = await query<Record<string, unknown>>('SELECT * FROM "AIModelPricing" ORDER BY model, effective_date DESC');
  return rows.map(priceRow);
}

export async function saveBudget(budget: BudgetSettings, userId: number): Promise<void> {
  const before = (await loadGatewayConfig(true)).budget;
  await query(
    `UPDATE "AIBudgetConfiguration" SET daily_usd = $1, monthly_usd = $2, thresholds = $3, action = $4, updated_at = now(), updated_by = $5 WHERE id = 1`,
    [budget.dailyUsd, budget.monthlyUsd, budget.thresholds, budget.action, userId]
  );
  await audit(userId, 'budget.update', 'budget', before, budget);
  invalidateGatewayConfig();
}

// ---- Servers ----

export type AiServerRow = {
  id: string;
  name: string;
  gatewayUrl: string | null;
  enabled: boolean;
  registeredVia: 'admin' | 'heartbeat';
  lastHeartbeatAt: string | null;
  lastHeartbeat: Heartbeat | null;
};

let serversCache: { at: number; rows: AiServerRow[] } | null = null;

export async function listAiServers(fresh = false): Promise<AiServerRow[]> {
  if (!fresh && serversCache && Date.now() - serversCache.at < CACHE_MS) return serversCache.rows;
  await ensureAiGatewaySchema();
  const rows = await query<Record<string, unknown>>('SELECT * FROM "AIServers" ORDER BY id');
  const servers = rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    gatewayUrl: (r.gateway_url as string | null) ?? null,
    enabled: Boolean(r.enabled),
    registeredVia: r.registered_via as 'admin' | 'heartbeat',
    lastHeartbeatAt: r.last_heartbeat_at ? new Date(r.last_heartbeat_at as string).toISOString() : null,
    lastHeartbeat: (r.last_heartbeat as Heartbeat | null) ?? null,
  }));
  serversCache = { at: Date.now(), rows: servers };
  return servers;
}

export async function saveAiServer(server: { id: string; name: string; gatewayUrl: string | null; enabled: boolean }, userId: number) {
  const before = (await listAiServers(true)).find((s) => s.id === server.id) ?? null;
  await query(
    `INSERT INTO "AIServers" (id, name, gateway_url, enabled, registered_via) VALUES ($1, $2, $3, $4, 'admin')
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, gateway_url = EXCLUDED.gateway_url, enabled = EXCLUDED.enabled, updated_at = now()`,
    [server.id, server.name, server.gatewayUrl, server.enabled]
  );
  await audit(userId, before ? 'server.update' : 'server.add', server.id, before && { ...before, lastHeartbeat: undefined }, server);
  serversCache = null;
}

export async function deleteAiServer(id: string, userId: number): Promise<boolean> {
  const rows = await query<{ id: string }>('DELETE FROM "AIServers" WHERE id = $1 RETURNING id', [id]);
  if (rows.length) await audit(userId, 'server.delete', id, null, null);
  serversCache = null;
  return rows.length > 0;
}

// A server's first signed heartbeat registers it (the signature proves it holds TalkNinja's secret). An Admin can
// disable it, and a disabled server's heartbeats are refused; its name and URL follow the Mac's settings until an
// Admin edits them.
export async function registerFromHeartbeat(hb: Heartbeat, gatewayUrl: string | null): Promise<AiServerRow> {
  await ensureAiGatewaySchema();
  return transaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO "AIServers" (id, name, gateway_url, enabled, registered_via) VALUES ($1, $2, $3, true, 'heartbeat')
       ON CONFLICT (id) DO UPDATE SET
         name = CASE WHEN "AIServers".registered_via = 'heartbeat' THEN EXCLUDED.name ELSE "AIServers".name END,
         gateway_url = CASE WHEN "AIServers".registered_via = 'heartbeat' OR "AIServers".gateway_url IS NULL THEN EXCLUDED.gateway_url ELSE "AIServers".gateway_url END
       RETURNING *, (xmax = 0) AS inserted`,
      [hb.serverId, hb.serverName, gatewayUrl]
    );
    const r = rows[0];
    if (r.inserted) {
      await client.query(`INSERT INTO "AIConfigurationAuditLog" (action, target, after) VALUES ('server.autoRegister', $1, $2)`, [
        hb.serverId,
        JSON.stringify({ name: hb.serverName, gatewayUrl }),
      ]);
    }
    serversCache = null;
    return {
      id: r.id,
      name: r.name,
      gatewayUrl: r.gateway_url,
      enabled: r.enabled,
      registeredVia: r.registered_via,
      lastHeartbeatAt: r.last_heartbeat_at ? new Date(r.last_heartbeat_at).toISOString() : null,
      lastHeartbeat: r.last_heartbeat,
    };
  });
}

const persisted = new Map<string, number>();
export async function persistHeartbeat(hb: Heartbeat): Promise<void> {
  const last = persisted.get(hb.serverId) ?? 0;
  if (Date.now() - last < 60_000) return;
  persisted.set(hb.serverId, Date.now());
  try {
    await query(`UPDATE "AIServers" SET last_heartbeat_at = now(), last_heartbeat = $2 WHERE id = $1`, [hb.serverId, JSON.stringify(hb)]);
  } catch (error) {
    console.error('Failed to save a local AI heartbeat:', error);
  }
}

export type AuditRow = { id: number; createdAt: string; user: string | null; action: string; target: string | null; before: unknown; after: unknown };

export async function listAudit(limit = 50): Promise<AuditRow[]> {
  await ensureAiGatewaySchema();
  const rows = await query<Record<string, unknown>>(
    `SELECT a.*, u.user_name FROM "AIConfigurationAuditLog" a LEFT JOIN "Users" u ON u.id = a.user_id ORDER BY a.created_at DESC LIMIT $1`,
    [limit]
  );
  return rows.map((r) => ({
    id: Number(r.id),
    createdAt: new Date(r.created_at as string).toISOString(),
    user: (r.user_name as string | null) ?? null,
    action: String(r.action),
    target: (r.target as string | null) ?? null,
    before: r.before,
    after: r.after,
  }));
}
