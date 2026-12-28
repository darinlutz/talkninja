import { aiServicesOn, AiServicesStoppedError } from '../aiKillSwitch';
import { AI_FEATURES, SYSTEM_AI_MODEL_CATEGORY, type AiFeature } from '../aiModelList';
import { getAiModel } from '../aiModelSettings';
import { addTokensToCurrentAiUsage } from '../aiTokenUsage';
import { DEFAULT_FEATURE_SETTINGS, defaultBudget, defaultGlobalSettings, DEFAULT_LOCAL_MODELS } from './config';
import { defaultPriceCatalog } from './costs';
import { generate, stream, type EngineDeps } from './engine';
import { checkBudgetAlerts, DbRecorder, reserveBudget } from './logging';
import { cloudProvider } from './providers/cloud';
import { localProvider } from './providers/local';
import type { ServerSnapshot } from './routing';
import { acquireLocalSlot, configureLimits, liveServer, releaseLocalSlot, reportLocalResult } from './state';
import { listAiServers, loadGatewayConfig, type AiServerRow } from './store';
import type { GatewayRequest, GatewayResult, GatewaySnapshot, StreamChunk } from './types';

// The AI Gateway's live wiring (docs/ai-gateway.md): the engine (engine.ts) with the saved configuration, the
// servers' heartbeats, the Mac's gateway and the cloud providers, the request logs and the budget. Tests replace it
// with setGatewayDepsForTests.

const TEST_KEY = Symbol.for('talkninja.aiGateway.testDeps');
const testHolder = globalThis as unknown as { [TEST_KEY]?: EngineDeps };

// For `node --test`: run the gateway on fakes (null restores the real wiring)
export function setGatewayDepsForTests(deps: EngineDeps | null) {
  if (deps) testHolder[TEST_KEY] = deps;
  else delete testHolder[TEST_KEY];
}

export function serverSnapshots(servers: AiServerRow[]): ServerSnapshot[] {
  return servers.map((server) => {
    const live = liveServer(server.id);
    return { id: server.id, enabled: server.enabled, heartbeat: live.heartbeat, receivedAt: live.receivedAt, inFlight: live.inFlight, circuit: live.circuit };
  });
}

let serverUrls = new Map<string, string | null>();

async function snapshot(feature: AiFeature, category: string): Promise<GatewaySnapshot> {
  try {
    const [config, servers, aiModelControl] = await Promise.all([loadGatewayConfig(), listAiServers(), getAiModel(feature, category)]);
    configureLimits({
      maxConcurrent: config.global.maxConcurrentLocal,
      maxQueue: config.global.maxLocalQueue,
      circuitOpenMs: config.global.circuitOpenMs,
      circuitFailures: config.global.circuitFailures,
    });
    serverUrls = new Map(servers.map((s) => [s.id, s.gatewayUrl]));
    return {
      global: config.global,
      feature: config.features[feature],
      localModels: config.localModels,
      servers: serverSnapshots(servers),
      prices: config.prices,
      budget: config.budget,
      aiModelControl,
    };
  } catch (error) {
    // The settings can't be read: the feature's cloud model, as before AI Management existed
    console.error('AI gateway settings unavailable; using the cloud model:', error instanceof Error ? error.message : error);
    return {
      global: { ...defaultGlobalSettings(), routingMode: 'cloudOnly' },
      feature: DEFAULT_FEATURE_SETTINGS[feature],
      localModels: DEFAULT_LOCAL_MODELS,
      servers: [],
      prices: new Map(defaultPriceCatalog().map((p) => [p.model, p])),
      budget: defaultBudget(),
      aiModelControl: await getAiModel(feature, category).catch(() => AI_FEATURES[feature]),
    };
  }
}

const realDeps: EngineDeps = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  assertOn: async () => {
    if (!(await aiServicesOn())) throw new AiServicesStoppedError();
  },
  snapshot,
  localProvider: (serverId) => localProvider(serverUrls.get(serverId) ?? ''),
  cloudProvider: (model) => cloudProvider(model),
  acquire: (serverId) => acquireLocalSlot(serverId),
  release: (serverId) => releaseLocalSlot(serverId),
  reportLocal: (serverId, ok, error) => reportLocalResult(serverId, ok, Date.now(), error),
  recorder: () => new DbRecorder(),
  reserveBudget,
  afterCloudSpend: checkBudgetAlerts,
  addUsage: (usage, model) => addTokensToCurrentAiUsage(usage, model),
};

export const gatewayDeps = (): EngineDeps => testHolder[TEST_KEY] ?? realDeps;

export function runGateway<T = unknown>(request: GatewayRequest): Promise<GatewayResult<T>> {
  return generate<T>(request, gatewayDeps());
}

export function streamGateway(request: GatewayRequest): AsyncGenerator<StreamChunk, GatewayResult<string>, void> {
  return stream(request, gatewayDeps());
}

export const systemCategory = SYSTEM_AI_MODEL_CATEGORY;
