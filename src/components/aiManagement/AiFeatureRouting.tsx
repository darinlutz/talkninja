'use client';

import { useState } from 'react';
import { AI_FEATURE_LABELS, AI_FEATURE_VALUES, type AiFeature } from '@/lib/aiModelList';
import {
  CAPABILITIES,
  CAPABILITY_LABELS,
  DEFAULT_FEATURE_SETTINGS,
  FEATURE_DESCRIPTIONS,
  FEATURE_ROUTING,
  ROUTING_MODE_LABELS,
  SETTING_LIMITS,
  type FeatureRouting,
  type FeatureSettings,
} from '@/lib/aiGateway/config';
import type { FeatureToday } from '@/lib/aiGateway/reports';
import type { ConfigSnapshot } from './AiManagement';
import { Card, inputClass, Message, ms, num, primaryButton, secondaryButton, sendJson, usd, useJson } from './aiUi';

// AI Management > Feature Routing: every AI feature in TalkNinja (AI_FEATURES) with its routing, models, limits and
// today's numbers; Edit overrides the global configuration for one feature.

const routingLabel = (r: FeatureRouting, globalMode: string) => (r === 'inherit' ? `Inherit (${ROUTING_MODE_LABELS[globalMode as keyof typeof ROUTING_MODE_LABELS]})` : ROUTING_MODE_LABELS[r]);

export default function AiFeatureRouting({ config, onSaved }: { config: ConfigSnapshot; onSaved: (c: ConfigSnapshot) => void }) {
  const stats = useJson<FeatureToday>('/api/admin/ai-gateway/reports?report=features', 60_000);
  const [editing, setEditing] = useState<{ feature: AiFeature; settings: FeatureSettings } | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const g = config.global;

  const save = async (feature: AiFeature, settings: FeatureSettings | null) => {
    const { ok, data } = await sendJson<ConfigSnapshot>('/api/admin/ai-gateway/config', 'PUT', { kind: 'feature', feature, settings });
    if (!ok) return setMessage({ ok: false, text: data.error ?? 'Failed to save' });
    onSaved(data);
    setEditing(null);
    setMessage({ ok: true, text: `${AI_FEATURE_LABELS[feature]}: ${settings ? 'saved' : 'reset to defaults'}.` });
  };

  return (
    <div className="space-y-5">
      <Card title="AI features" subtitle="Each place TalkNinja calls a language model. Today’s numbers refresh every minute.">
        <div className="overflow-x-auto rounded-lg border border-slate-200">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs font-medium text-slate-500">
              <tr>
                <th className="px-3 py-2">Feature</th>
                <th className="px-3 py-2">Routing</th>
                <th className="px-3 py-2">Local model</th>
                <th className="px-3 py-2">Cloud model</th>
                <th className="px-3 py-2 text-right">Timeout</th>
                <th className="px-3 py-2 text-right">Max tokens</th>
                <th className="px-3 py-2 text-right">Requests today</th>
                <th className="px-3 py-2 text-right">Avg latency</th>
                <th className="px-3 py-2 text-right">Cost today</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {AI_FEATURE_VALUES.map((feature) => {
                const s = config.features[feature];
                const today = stats.data?.[feature];
                const overridden = JSON.stringify(s) !== JSON.stringify(DEFAULT_FEATURE_SETTINGS[feature]);
                return (
                  <tr key={feature} className="border-t border-slate-100 align-top">
                    <td className="px-3 py-2">
                      <div className="font-medium text-dark-blue">{AI_FEATURE_LABELS[feature]}</div>
                      <div className="text-xs text-slate-500">{FEATURE_DESCRIPTIONS[feature]}</div>
                      {overridden && <span className="text-[10px] uppercase tracking-wide text-powder-700 font-semibold">Customized</span>}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">{routingLabel(s.routing, g.routingMode)}</td>
                    <td className="px-3 py-2 font-mono text-xs">{s.localModel ?? <span className="font-sans text-slate-500">Global ({g.preferredLocalModel ?? 'none'})</span>}</td>
                    <td className="px-3 py-2 font-mono text-xs">{s.cloudModel ?? <span className="font-sans text-slate-500">{g.primaryCloudModel ? `Global (${g.primaryCloudModel})` : 'AI Model Control'}</span>}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{s.timeoutMs ? `${s.timeoutMs / 1000} s` : 'Default'}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{s.maxOutputTokens ?? g.defaultMaxOutputTokens ?? 'Default'}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{num(today?.requests ?? 0)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{ms(today?.avgLatencyMs)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{usd(today?.costUsd ?? 0)}</td>
                    <td className="px-3 py-2 text-right">
                      <button type="button" className="text-powder-700 hover:underline text-xs" onClick={() => setEditing({ feature, settings: { ...s, capabilities: [...s.capabilities] } })}>
                        Edit
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <Message message={message} />
      </Card>

      {editing && (
        <Card title={`Edit: ${AI_FEATURE_LABELS[editing.feature]}`} subtitle="Blank fields use the global configuration.">
          <FeatureEditor
            value={editing.settings}
            config={config}
            onChange={(settings) => setEditing({ ...editing, settings })}
          />
          <div className="flex flex-wrap gap-2 mt-4">
            <button type="button" className={primaryButton} onClick={() => save(editing.feature, editing.settings)}>
              Save feature
            </button>
            <button type="button" className={secondaryButton} onClick={() => save(editing.feature, null)}>
              Reset to defaults
            </button>
            <button type="button" className={secondaryButton} onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </Card>
      )}
    </div>
  );
}

function FeatureEditor({ value, config, onChange }: { value: FeatureSettings; config: ConfigSnapshot; onChange: (v: FeatureSettings) => void }) {
  const set = <K extends keyof FeatureSettings>(key: K, v: FeatureSettings[K]) => onChange({ ...value, [key]: v });
  const numberOrNull = (raw: string, scale = 1) => (raw === '' ? null : Number(raw) * scale);
  const L = SETTING_LIMITS;
  return (
    <div className="space-y-4">
      <div className="grid md:grid-cols-3 gap-4">
        <label className="block">
          <span className="block text-sm font-medium text-dark-blue mb-1">Routing mode</span>
          <select className={`${inputClass} w-full`} value={value.routing} onChange={(e) => set('routing', e.target.value as FeatureRouting)}>
            {FEATURE_ROUTING.map((r) => (
              <option key={r} value={r}>
                {routingLabel(r, config.global.routingMode)}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="block text-sm font-medium text-dark-blue mb-1">Local model</span>
          <select className={`${inputClass} w-full`} value={value.localModel ?? ''} onChange={(e) => set('localModel', e.target.value || null)}>
            <option value="">Global preferred ({config.global.preferredLocalModel ?? 'none'})</option>
            {config.localModels
              .filter((m) => m.enabled)
              .map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label} ({m.id})
                </option>
              ))}
          </select>
        </label>
        <label className="block">
          <span className="block text-sm font-medium text-dark-blue mb-1">Cloud model</span>
          <select className={`${inputClass} w-full`} value={value.cloudModel ?? ''} onChange={(e) => set('cloudModel', e.target.value || null)}>
            <option value="">{config.global.primaryCloudModel ? `Global (${config.global.primaryCloudModel})` : 'AI Model Control’s choice'}</option>
            {config.availableCloudModels.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="block text-sm font-medium text-dark-blue mb-1">Temperature</span>
          <input type="number" step={0.1} min={L.temperature.min} max={L.temperature.max} placeholder="Feature’s own" className={`${inputClass} w-full`} value={value.temperature ?? ''} onChange={(e) => set('temperature', numberOrNull(e.target.value))} />
          <span className="text-xs text-slate-500">Claude, gpt-5 and gpt-6 models ignore it.</span>
        </label>
        <label className="block">
          <span className="block text-sm font-medium text-dark-blue mb-1">Max output tokens</span>
          <input type="number" min={L.maxOutputTokens.min} max={L.maxOutputTokens.max} placeholder="Default" className={`${inputClass} w-full`} value={value.maxOutputTokens ?? ''} onChange={(e) => set('maxOutputTokens', numberOrNull(e.target.value))} />
        </label>
        <label className="block">
          <span className="block text-sm font-medium text-dark-blue mb-1">Response timeout (seconds)</span>
          <input type="number" min={5} max={600} placeholder="Default" className={`${inputClass} w-full`} value={value.timeoutMs === null ? '' : value.timeoutMs / 1000} onChange={(e) => set('timeoutMs', numberOrNull(e.target.value, 1000))} />
          <span className="text-xs text-slate-500">The whole request, fallback included.</span>
        </label>
      </div>
      <div>
        <span className="block text-sm font-medium text-dark-blue mb-1">Required model capabilities</span>
        <div className="flex flex-wrap gap-3">
          {CAPABILITIES.map((c) => (
            <label key={c} className="inline-flex items-center gap-1.5 text-sm">
              <input
                type="checkbox"
                className="w-4 h-4 accent-powder-600"
                checked={value.capabilities.includes(c)}
                onChange={(e) => set('capabilities', e.target.checked ? [...value.capabilities, c] : value.capabilities.filter((x) => x !== c))}
              />
              {CAPABILITY_LABELS[c]}
            </label>
          ))}
        </div>
        <p className="text-xs text-slate-500 mt-1">
          A local model without one of these, or not trusted with the request’s languages, is skipped (Auto goes to the cloud; Local only refuses).
        </p>
      </div>
    </div>
  );
}
