'use client';

import { useState } from 'react';
import type { AiFeature } from '@/lib/aiModelList';
import type { GatewayStatus } from '@/lib/aiGateway/admin';
import type { BudgetSettings, FeatureSettings, GlobalAiSettings, LocalModelInfo } from '@/lib/aiGateway/config';
import type { ModelPrice } from '@/lib/aiGateway/costs';
import type { AuditRow } from '@/lib/aiGateway/store';
import AiActivityLog from './AiActivityLog';
import AiCostAnalysis from './AiCostAnalysis';
import AiFeatureRouting from './AiFeatureRouting';
import AiModelConfiguration from './AiModelConfiguration';
import AiOverview from './AiOverview';
import AiServerMonitor from './AiServerMonitor';
import LiveCharacters, { type LiveCharactersData } from './LiveCharacters';
import { usd, useJson } from './aiUi';

// The Admin page's AI Management tab (docs/ai-gateway.md): every LLM call in TalkNinja goes through the AI Gateway,
// and this is where it's run from. The configuration is loaded once and shared; the server status is polled every
// 5 seconds while the page is visible. All data comes from /api/admin/ai-gateway/* (Admins only).

export type ConfigSnapshot = {
  global: GlobalAiSettings;
  version: number;
  updatedAt: string | null;
  features: Record<AiFeature, FeatureSettings>;
  featureUpdatedAt: Partial<Record<AiFeature, string>>;
  localModels: LocalModelInfo[];
  prices: ModelPrice[];
  priceHistory: ModelPrice[];
  budget: BudgetSettings;
  availableCloudModels: string[];
  audit: AuditRow[];
  logRetentionDays: number;
};

const SECTIONS = [
  ['overview', 'Overview'],
  ['config', 'Model Configuration'],
  ['monitor', 'Local AI Server'],
  ['features', 'Feature Routing'],
  ['characters', 'Live Characters'],
  ['log', 'Activity Log'],
  ['costs', 'Cost Analysis'],
] as const;
type Section = (typeof SECTIONS)[number][0];

export default function AiManagement() {
  const [section, setSection] = useState<Section>('overview');
  const config = useJson<ConfigSnapshot>('/api/admin/ai-gateway/config');
  const status = useJson<GatewayStatus>('/api/admin/ai-gateway/status', 5_000);
  const characters = useJson<LiveCharactersData>('/api/admin/avatars?range=today', 60_000);
  const spend = characters.data?.spend;

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-2xl font-bold text-dark-blue">AI Management</h2>
        <p className="text-slate-600 mt-1">
          Route TalkNinja’s AI features between the local AI server and cloud models, watch the server, and keep cloud
          costs in check. Changes apply within 5 seconds, without a deployment.
        </p>
      </div>

      <nav className="flex gap-1 overflow-x-auto border-b border-slate-200" aria-label="AI Management sections">
        {SECTIONS.map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setSection(key)}
            aria-current={section === key ? 'page' : undefined}
            className={`px-4 py-2.5 text-sm font-medium whitespace-nowrap border-b-2 -mb-px transition-colors ${
              section === key ? 'border-powder-600 text-powder-700' : 'border-transparent text-slate-500 hover:text-dark-blue'
            }`}
          >
            {label}
            {key === 'monitor' && status.data && (
              <span
                className={`ml-2 inline-block w-2 h-2 rounded-full align-middle ${
                  status.data.servers.some((s) => s.status === 'online' || s.status === 'busy') ? 'bg-green-500' : status.data.servers.length ? 'bg-red-500' : 'bg-slate-300'
                }`}
                aria-hidden
              />
            )}
          </button>
        ))}
      </nav>

      {config.error && <p className="text-sm text-red-700">{config.error}</p>}

      {spend && spend.totalUsd >= spend.limits.alertUsd && (
        <p role="alert" className="p-3 rounded-lg text-sm bg-amber-50 border border-amber-200 text-amber-900">
          {spend.totalUsd >= spend.limits.ceilingUsd
            ? `Paid AI reached the daily ceiling (${usd(spend.totalUsd)} of ${usd(spend.limits.ceilingUsd)}). Live characters are off until midnight UTC; conversations carry on by voice.`
            : `Paid AI passed today's alert: ${usd(spend.totalUsd)} spent (alert ${usd(spend.limits.alertUsd)}). Live characters stop at ${usd(spend.limits.ceilingUsd)}.`}
        </p>
      )}

      {section === 'overview' && <AiOverview />}
      {section === 'config' && config.data && (
        <AiModelConfiguration config={config.data} onSaved={config.setData} status={status.data} reloadStatus={status.reload} />
      )}
      {section === 'monitor' && <AiServerMonitor status={status.data} error={status.error} reload={status.reload} config={config.data} />}
      {section === 'features' && config.data && <AiFeatureRouting config={config.data} onSaved={config.setData} />}
      {section === 'characters' && <LiveCharacters />}
      {section === 'log' && <AiActivityLog spendEvents={characters.data?.report.spendEvents ?? []} />}
      {section === 'costs' && config.data && <AiCostAnalysis config={config.data} onSaved={config.setData} />}
      {!config.data && !config.error && section !== 'overview' && section !== 'characters' && section !== 'log' && section !== 'monitor' && <p className="text-sm text-slate-500">Loading…</p>}
    </div>
  );
}
