import { NextResponse } from 'next/server';
import { adminNotFound, checkAdminAccess } from '@/lib/adminAccess';
import { availableAiModels } from '@/lib/aiModelSettings';
import { aiModelProvider, isAiFeature } from '@/lib/aiModelList';
import {
  CLOUD_MODELS,
  LOCAL_MODEL_ID_PATTERN,
  parseBudget,
  parseFeatureSettings,
  parseGlobalSettings,
  parseLocalModel,
  settingsProblem,
} from '@/lib/aiGateway/config';
import {
  deleteLocalModel,
  listAudit,
  listPriceHistory,
  loadGatewayConfig,
  saveBudget,
  saveFeatureSettings,
  saveGlobalSettings,
  saveLocalModel,
  savePrice,
} from '@/lib/aiGateway/store';
import { retentionDays } from '@/lib/retentionRules';

// AI Management's configuration (docs/ai-gateway.md): GET everything the Model Configuration, Feature Routing and
// Cost Analysis sections edit, with the audit log; PUT { kind, ... } saves one part (global | feature | localModel |
// deleteLocalModel | price | budget). Values are parsed defensively and cloud models must be offered (their
// provider has a key). Each change is audited and applies within 5 s, without a restart. Admin role only; anyone
// else gets a 404.

async function snapshot() {
  const [config, priceHistory, audit] = await Promise.all([loadGatewayConfig(true), listPriceHistory(), listAudit(40)]);
  return {
    global: config.global,
    version: config.version,
    updatedAt: config.updatedAt,
    features: config.features,
    featureUpdatedAt: config.featureUpdatedAt,
    localModels: config.localModels,
    prices: [...config.prices.values()],
    priceHistory,
    budget: config.budget,
    availableCloudModels: availableAiModels(),
    audit,
    logRetentionDays: retentionDays('aiRequestLogs', process.env),
  };
}

export async function GET() {
  const access = await checkAdminAccess();
  if (access.denied) return access.denied;
  try {
    return NextResponse.json(await snapshot());
  } catch (error) {
    console.error('AI gateway config read error:', error);
    return NextResponse.json({ error: 'Couldn’t load the AI configuration' }, { status: 500 });
  }
}

const offered = (model: string | null) => model === null || (availableAiModels() as string[]).includes(model);
const money = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000;

export async function PUT(request: Request) {
  const access = await checkAdminAccess();
  if (access.denied) return access.denied;
  try {
    const body = await request.json().catch(() => ({}));
    const userId = access.user.id;
    switch (body.kind) {
      case 'global': {
        const settings = parseGlobalSettings(body.settings);
        const problem = settingsProblem(settings);
        if (problem) return NextResponse.json({ error: problem }, { status: 400 });
        if (!offered(settings.primaryCloudModel) || !offered(settings.cloudFallbackModel)) {
          return NextResponse.json({ error: 'Choose cloud models whose provider has an API key set' }, { status: 400 });
        }
        await saveGlobalSettings(settings, userId);
        break;
      }
      case 'feature': {
        if (!isAiFeature(body.feature)) return NextResponse.json({ error: 'Unknown feature' }, { status: 400 });
        const settings = body.settings === null ? null : parseFeatureSettings(body.feature, body.settings);
        if (settings && !offered(settings.cloudModel)) return NextResponse.json({ error: 'Choose an offered cloud model' }, { status: 400 });
        await saveFeatureSettings(body.feature, settings, userId);
        break;
      }
      case 'localModel': {
        const model = parseLocalModel(body.model);
        if (!model) return NextResponse.json({ error: 'A local model needs an Ollama tag such as qwen3:8b' }, { status: 400 });
        await saveLocalModel(model, userId);
        break;
      }
      case 'deleteLocalModel': {
        if (typeof body.id !== 'string' || !LOCAL_MODEL_ID_PATTERN.test(body.id)) return NextResponse.json({ error: 'Unknown model' }, { status: 400 });
        await deleteLocalModel(body.id, userId);
        break;
      }
      case 'price': {
        const p = body.price ?? {};
        const valid =
          CLOUD_MODELS.includes(p.model) &&
          money(p.inputPerMillion) &&
          money(p.cachedInputPerMillion) &&
          money(p.outputPerMillion) &&
          (p.reasoningPerMillion === null || money(p.reasoningPerMillion)) &&
          typeof p.effectiveDate === 'string' &&
          /^\d{4}-\d{2}-\d{2}$/.test(p.effectiveDate);
        if (!valid) {
          return NextResponse.json({ error: 'A price needs a known cloud model, amounts from 0 to 1,000 per million tokens and an effective date' }, { status: 400 });
        }
        await savePrice(
          {
            provider: aiModelProvider(p.model),
            model: p.model,
            inputPerMillion: p.inputPerMillion,
            cachedInputPerMillion: p.cachedInputPerMillion,
            outputPerMillion: p.outputPerMillion,
            reasoningPerMillion: p.reasoningPerMillion,
            effectiveDate: p.effectiveDate,
          },
          userId
        );
        break;
      }
      case 'budget':
        await saveBudget(parseBudget(body.budget), userId);
        break;
      default:
        return NextResponse.json({ error: 'Unknown change' }, { status: 400 });
    }
    console.log(`AI gateway configuration (${body.kind}) changed by user ${userId}`);
    return NextResponse.json(await snapshot());
  } catch (error) {
    console.error('AI gateway config save error:', error);
    return NextResponse.json({ error: 'Failed to save the AI configuration' }, { status: 500 });
  }
}

export { adminNotFound as POST, adminNotFound as PATCH, adminNotFound as DELETE };
