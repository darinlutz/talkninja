'use client';

import { useMemo, useState, type ReactNode } from 'react';
import { aiModelProvider } from '@/lib/aiModelList';
import type { GatewayStatus } from '@/lib/aiGateway/admin';
import {
  CAPABILITIES,
  CAPABILITY_LABELS,
  CLOUD_PROVIDERS,
  LANGUAGE_NAMES,
  ROUTING_MODE_LABELS,
  ROUTING_MODES,
  SETTING_LIMITS,
  type GlobalAiSettings,
  type LocalModelInfo,
} from '@/lib/aiGateway/config';
import type { RouteReason } from '@/lib/aiGateway/routing';
import type { ConfigSnapshot } from './AiManagement';
import { Card, inputClass, LocationBadge, Message, ms, primaryButton, secondaryButton, sendJson, usd } from './aiUi';

// AI Management > Model Configuration: the global routing settings, the local model allowlist (what each model can
// do and in which languages), and the connection and inference tests.

type Props = { config: ConfigSnapshot; onSaved: (c: ConfigSnapshot) => void; status: GatewayStatus | null; reloadStatus: () => void };

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block">
      <span className="block text-sm font-medium text-dark-blue mb-1">{label}</span>
      {children}
      {hint && <span className="block text-xs text-slate-500 mt-1">{hint}</span>}
    </label>
  );
}

function NumberInput({ value, onChange, min, max, step = 1, suffix, scale = 1, allowEmpty }: { value: number | null; onChange: (v: number | null) => void; min: number; max: number; step?: number; suffix?: string; scale?: number; allowEmpty?: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <input
        type="number"
        className={`${inputClass} w-28`}
        value={value === null ? '' : value / scale}
        min={min / scale}
        max={max / scale}
        step={step}
        placeholder={allowEmpty ? 'Default' : undefined}
        onChange={(e) => {
          if (e.target.value === '') return onChange(allowEmpty ? null : value);
          onChange(Math.round(Number(e.target.value) * scale * 1000) / 1000);
        }}
      />
      {suffix && <span className="text-sm text-slate-500">{suffix}</span>}
    </div>
  );
}

type TestResult = {
  title: string;
  ok: boolean;
  message: string;
  paid?: boolean;
  details?: [string, ReactNode][];
  text?: string;
};

export default function AiModelConfiguration({ config, onSaved, status, reloadStatus }: Props) {
  const [g, setG] = useState<GlobalAiSettings>(config.global);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const [result, setResult] = useState<TestResult | null>(null);
  const [discovered, setDiscovered] = useState<string[] | null>(null);
  const servers = useMemo(() => status?.servers ?? [], [status]);
  const [serverId, setServerId] = useState<string>(servers[0]?.id ?? '');
  const [prompt, setPrompt] = useState('Say “good morning” in Vietnamese and Spanish.');
  const [cloudTestModel, setCloudTestModel] = useState<string>('');
  const changed = JSON.stringify(g) !== JSON.stringify(config.global);
  const set = <K extends keyof GlobalAiSettings>(key: K, value: GlobalAiSettings[K]) => {
    setG((current) => ({ ...current, [key]: value }));
    setMessage(null);
  };
  const L = SETTING_LIMITS;
  const activeServer = serverId || servers[0]?.id || '';
  const enabledLocal = config.localModels.filter((m) => m.enabled);
  const cloudOptions = config.availableCloudModels.filter((m) => !g.primaryCloudProvider || aiModelProvider(m) === g.primaryCloudProvider);
  const installedOnServer = useMemo(() => new Set(servers.find((s) => s.id === activeServer)?.heartbeat?.installedModels ?? []), [servers, activeServer]);

  const save = async () => {
    setSaving(true);
    const { ok, data } = await sendJson<ConfigSnapshot>('/api/admin/ai-gateway/config', 'PUT', { kind: 'global', settings: g });
    setSaving(false);
    if (!ok) return setMessage({ ok: false, text: data.error ?? 'Failed to save' });
    onSaved(data);
    setG(data.global);
    setMessage({ ok: true, text: 'Configuration saved. It applies to new requests within 5 seconds.' });
  };

  const run = async (action: string, title: string) => {
    if (action === 'cloudInference' && !window.confirm('Test Cloud Inference makes a real, paid request to the cloud provider (usually well under one cent). Continue?')) return;
    setTesting(action);
    setResult(null);
    const { ok, data } = await sendJson<Record<string, unknown>>('/api/admin/ai-gateway/test', 'POST', {
      action,
      serverId: activeServer || null,
      prompt,
      model: action === 'localInference' ? g.preferredLocalModel : action === 'cloudInference' ? cloudTestModel || null : null,
    });
    setTesting(null);
    if (!ok) return setResult({ title, ok: false, message: String(data.error ?? 'Failed') });
    if (action === 'connection' || action === 'refreshModels') {
      const installed = (data.installedModels as string[]) ?? [];
      if (action === 'refreshModels') setDiscovered(installed);
      setResult({
        title,
        ok: Boolean(data.ok),
        message: String(data.message),
        details: [
          ['HTTP status', String(data.status || '—')],
          ['Round trip', ms(data.latencyMs as number)],
          ['Ollama version', String(data.ollamaVersion ?? '—')],
          ['Installed models', installed.join(', ') || '—'],
          ['Served by the gateway', ((data.allowedModels as string[]) ?? []).join(', ') || '—'],
          ['Loaded in memory', ((data.loadedModels as string[]) ?? []).join(', ') || '—'],
        ],
      });
      reloadStatus();
      return;
    }
    if (action === 'resetCircuit') {
      reloadStatus();
      return setResult({ title, ok: true, message: String(data.message) });
    }
    const attempts = (data.attempts as { attempt: number; location: string; requestedModel: string; status: string; routeReason: RouteReason; errorCategory: string | null; latencyMs: number }[]) ?? [];
    setResult({
      title,
      ok: Boolean(data.ok),
      paid: action === 'cloudInference',
      message: String(data.message),
      text: String(data.text ?? ''),
      details: [
        ['Ran on', <LocationBadge key="l" location={(data.location as string) ?? null} />],
        ['Model used', String(data.model ?? '—')],
        ['Provider', String(data.provider ?? '—')],
        ['Response time', ms(data.latencyMs as number)],
        ['Tokens', data.usage ? `${(data.usage as { input: number }).input} in / ${(data.usage as { output: number }).output} out${data.usageEstimated ? ' (estimated)' : ''}` : '—'],
        ['API cost', `${usd(data.costUsd as number, 6)}${action === 'cloudInference' ? ' (paid)' : ''}`],
        ['Cloud cost avoided (est.)', usd(data.avoidedUsd as number, 6)],
        ['Attempts', attempts.map((a) => `${a.attempt}. ${a.location} ${a.requestedModel}: ${a.status}${a.errorCategory ? ` (${a.errorCategory})` : ''}`).join(' → ') || '—'],
        ['Request ID', String(data.requestId ?? '—')],
      ],
    });
  };

  return (
    <div className="space-y-5">
      <Card title="Routing" subtitle="Where AI requests go. Features can override these on Feature Routing.">
        <div className="grid md:grid-cols-3 gap-3 mb-5">
          {ROUTING_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => set('routingMode', mode)}
              aria-pressed={g.routingMode === mode}
              className={`text-left rounded-xl border p-4 transition-colors ${g.routingMode === mode ? 'border-powder-600 ring-2 ring-powder-200 bg-powder-50' : 'border-slate-200 hover:border-powder-400'}`}
            >
              <div className="font-semibold text-dark-blue">{ROUTING_MODE_LABELS[mode]}</div>
              <div className="text-xs text-slate-600 mt-1">
                {mode === 'auto' && 'Use the local model when it’s available and suited to the request; otherwise the cloud model. Recommended.'}
                {mode === 'localOnly' && 'Only the local model. Never a paid cloud call; learners see a “try again later” message when the Mac can’t answer.'}
                {mode === 'cloudOnly' && 'Always the cloud model. The local server is never used.'}
              </div>
            </button>
          ))}
        </div>
        <div className="grid md:grid-cols-2 xl:grid-cols-3 gap-5">
          <Field label="Local inference" hint="Off: Auto behaves like Cloud only. Admin tests can still use the local server.">
            <label className="inline-flex items-center gap-2 text-sm">
              <input type="checkbox" checked={g.localEnabled} onChange={(e) => set('localEnabled', e.target.checked)} className="w-4 h-4 accent-powder-600" />
              Enabled
            </label>
          </Field>
          <Field label="Preferred local model" hint="Only allowlisted models below are offered.">
            <select className={`${inputClass} w-full`} value={g.preferredLocalModel ?? ''} onChange={(e) => set('preferredLocalModel', e.target.value || null)}>
              <option value="">None</option>
              {enabledLocal.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label} ({m.id}){installedOnServer.size && !installedOnServer.has(m.id) ? ' — not installed' : ''}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Primary cloud provider" hint="Narrows the cloud model lists.">
            <select
              className={`${inputClass} w-full`}
              value={g.primaryCloudProvider ?? ''}
              onChange={(e) => {
                const provider = (e.target.value || null) as GlobalAiSettings['primaryCloudProvider'];
                setG((c) => ({ ...c, primaryCloudProvider: provider, primaryCloudModel: c.primaryCloudModel && provider && aiModelProvider(c.primaryCloudModel) !== provider ? null : c.primaryCloudModel }));
              }}
            >
              <option value="">Any</option>
              {CLOUD_PROVIDERS.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Primary cloud model" hint="Default: each feature’s choice in AI Model Control (Site settings tab).">
            <select className={`${inputClass} w-full`} value={g.primaryCloudModel ?? ''} onChange={(e) => set('primaryCloudModel', e.target.value || null)}>
              <option value="">Per feature (AI Model Control)</option>
              {cloudOptions.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Cloud fallback model" hint="Tried when the primary cloud model fails.">
            <select className={`${inputClass} w-full`} value={g.cloudFallbackModel ?? ''} onChange={(e) => set('cloudFallbackModel', e.target.value || null)}>
              <option value="">None</option>
              {config.availableCloudModels.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </Card>

      <Card title="Capacity, timeouts and reliability">
        <div className="grid sm:grid-cols-2 xl:grid-cols-4 gap-5">
          <Field label="Max concurrent local requests" hint="Never above the Mac’s LOCAL_AI_MAX_CONCURRENCY.">
            <NumberInput value={g.maxConcurrentLocal} onChange={(v) => set('maxConcurrentLocal', v ?? 1)} {...L.maxConcurrentLocal} />
          </Field>
          <Field label="Max local queue" hint="Requests that may wait for a slot; beyond it, the cloud.">
            <NumberInput value={g.maxLocalQueue} onChange={(v) => set('maxLocalQueue', v ?? 0)} {...L.maxLocalQueue} />
          </Field>
          <Field label="Local request timeout">
            <NumberInput value={g.localTimeoutMs} onChange={(v) => set('localTimeoutMs', v ?? 60_000)} {...L.localTimeoutMs} scale={1000} suffix="seconds" />
          </Field>
          <Field label="Cloud request timeout">
            <NumberInput value={g.cloudTimeoutMs} onChange={(v) => set('cloudTimeoutMs', v ?? 120_000)} {...L.cloudTimeoutMs} scale={1000} suffix="seconds" />
          </Field>
          <Field label="Heartbeat interval" hint="Sent to the Mac with each heartbeat answer.">
            <NumberInput value={g.heartbeatIntervalMs} onChange={(v) => set('heartbeatIntervalMs', v ?? 10_000)} {...L.heartbeatIntervalMs} scale={1000} suffix="seconds" />
          </Field>
          <Field label="Offline after" hint="No heartbeat for this long: offline.">
            <NumberInput value={g.offlineThresholdMs} onChange={(v) => set('offlineThresholdMs', v ?? 30_000)} {...L.offlineThresholdMs} scale={1000} suffix="seconds" />
          </Field>
          <Field label="Local retries" hint="Before falling back.">
            <NumberInput value={g.localRetries} onChange={(v) => set('localRetries', v ?? 0)} {...L.localRetries} />
          </Field>
          <Field label="Cloud retries" hint="Connection errors, 429 and 5xx only.">
            <NumberInput value={g.cloudRetries} onChange={(v) => set('cloudRetries', v ?? 1)} {...L.cloudRetries} />
          </Field>
          <Field label="Retry backoff" hint="Doubles each retry.">
            <NumberInput value={g.retryBackoffMs} onChange={(v) => set('retryBackoffMs', v ?? 500)} {...L.retryBackoffMs} suffix="ms" />
          </Field>
          <Field label="Circuit breaker: failures" hint="Consecutive local failures that pause local use.">
            <NumberInput value={g.circuitFailures} onChange={(v) => set('circuitFailures', v ?? 3)} {...L.circuitFailures} />
          </Field>
          <Field label="Circuit breaker: pause" hint="Then one trial request tests recovery.">
            <NumberInput value={g.circuitOpenMs} onChange={(v) => set('circuitOpenMs', v ?? 60_000)} {...L.circuitOpenMs} scale={1000} suffix="seconds" />
          </Field>
          <Field label="Local context share" hint="Bigger requests go to the cloud.">
            <NumberInput value={g.contextShare} onChange={(v) => set('contextShare', v ?? 0.75)} {...L.contextShare} step={0.05} />
          </Field>
        </div>
      </Card>

      <Card title="Default generation parameters" subtitle="Blank: each feature’s own setting from its code.">
        <div className="grid sm:grid-cols-2 xl:grid-cols-4 gap-5">
          <Field label="Temperature">
            <NumberInput value={g.defaultTemperature} onChange={(v) => set('defaultTemperature', v)} {...L.temperature} step={0.1} allowEmpty />
          </Field>
          <Field label="Max output tokens">
            <NumberInput value={g.defaultMaxOutputTokens} onChange={(v) => set('defaultMaxOutputTokens', v)} {...L.maxOutputTokens} allowEmpty />
          </Field>
          <Field label="Repair local JSON" hint="Remove code fences and thinking text; never changes values.">
            <label className="inline-flex items-center gap-2 text-sm">
              <input type="checkbox" checked={g.repairStructuredOutput} onChange={(e) => set('repairStructuredOutput', e.target.checked)} className="w-4 h-4 accent-powder-600" />
              Enabled
            </label>
          </Field>
          <Field label="Local operating cost (optional)" hint="Your estimate per million tokens; shown separately, never billed.">
            <NumberInput value={g.localCostPerMillionTokens} onChange={(v) => set('localCostPerMillionTokens', v ?? 0)} {...L.localCostPerMillionTokens} step={0.01} suffix="$ / M tokens" />
          </Field>
        </div>
      </Card>

      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className={primaryButton} disabled={!changed || saving} onClick={save}>
          {saving ? 'Saving…' : 'Save Configuration'}
        </button>
        {changed && (
          <button type="button" className={secondaryButton} onClick={() => setG(config.global)}>
            Discard changes
          </button>
        )}
        {changed && <span className="text-sm text-amber-700">Unsaved changes</span>}
        {config.updatedAt && <span className="text-xs text-slate-500">Version {config.version}, saved {new Date(config.updatedAt).toLocaleString()}</span>}
      </div>
      <Message message={message} />

      <Card title="Tests" subtitle="Run against the live gateway. Each inference test is logged in the Activity Log as an Admin test.">
        <div className="grid md:grid-cols-3 gap-4 mb-4">
          <Field label="Server">
            <select className={`${inputClass} w-full`} value={activeServer} onChange={(e) => setServerId(e.target.value)}>
              {servers.length === 0 && <option value="">No server registered yet</option>}
              {servers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.id}) — {s.status}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Test prompt" hint="At most 500 characters.">
            <input className={`${inputClass} w-full`} value={prompt} maxLength={500} onChange={(e) => setPrompt(e.target.value)} />
          </Field>
          <Field label="Cloud test model">
            <select className={`${inputClass} w-full`} value={cloudTestModel} onChange={(e) => setCloudTestModel(e.target.value)}>
              <option value="">Translator’s cloud model</option>
              {config.availableCloudModels.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={secondaryButton} disabled={!!testing || !activeServer} onClick={() => run('refreshModels', 'Available models')}>
            {testing === 'refreshModels' ? 'Refreshing…' : 'Refresh Available Models'}
          </button>
          <button type="button" className={secondaryButton} disabled={!!testing || !activeServer} onClick={() => run('connection', 'Local connection')}>
            {testing === 'connection' ? 'Testing…' : 'Test Local Connection'}
          </button>
          <button type="button" className={secondaryButton} disabled={!!testing || !activeServer || !g.preferredLocalModel} onClick={() => run('localInference', 'Local inference')}>
            {testing === 'localInference' ? 'Running…' : 'Test Local Inference'}
          </button>
          <button type="button" className={`${secondaryButton} !border-amber-300`} disabled={!!testing} onClick={() => run('cloudInference', 'Cloud inference')}>
            {testing === 'cloudInference' ? 'Running…' : 'Test Cloud Inference'}
            <span className="ml-2 text-[10px] font-semibold uppercase tracking-wide text-amber-800 bg-amber-100 rounded px-1.5 py-0.5">Paid</span>
          </button>
          <button type="button" className={secondaryButton} disabled={!!testing} onClick={() => run('resetCircuit', 'Circuit breaker')}>
            Reset Circuit Breaker
          </button>
        </div>
        {!g.preferredLocalModel && <p className="text-xs text-slate-500 mt-2">Choose a preferred local model to test local inference (it tests that model).</p>}
        {result && (
          <div className={`mt-4 rounded-lg border p-4 ${result.ok ? 'border-green-200 bg-green-50/50' : 'border-red-200 bg-red-50/50'}`}>
            <div className="flex items-center justify-between gap-2">
              <div className={`font-semibold ${result.ok ? 'text-green-800' : 'text-red-800'}`}>
                {result.title}: {result.ok ? 'OK' : 'Failed'}
              </div>
              {result.paid && <span className="text-xs text-amber-800 bg-amber-100 rounded px-2 py-0.5">Paid cloud call</span>}
            </div>
            <p className="text-sm text-slate-700 mt-1">{result.message}</p>
            {result.text && <blockquote className="mt-2 border-l-4 border-powder-300 pl-3 text-sm text-dark-blue">{result.text}</blockquote>}
            {result.details && (
              <dl className="mt-3 grid sm:grid-cols-2 gap-x-6 gap-y-1 text-sm">
                {result.details.map(([k, v]) => (
                  <div key={k} className="flex gap-2">
                    <dt className="text-slate-500 min-w-[9rem]">{k}</dt>
                    <dd className="text-dark-blue break-all">{v}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        )}
      </Card>

      <LocalModels config={config} onSaved={onSaved} discovered={discovered ?? [...installedOnServer]} />

      <Card title="Configuration history" subtitle="Every change made here, newest first.">
        <div className="max-h-72 overflow-y-auto text-sm divide-y divide-slate-100">
          {config.audit.length === 0 && <p className="text-slate-500">No changes yet.</p>}
          {config.audit.map((a) => (
            <div key={a.id} className="py-1.5 flex flex-wrap gap-x-3">
              <span className="text-slate-500 tabular-nums">{new Date(a.createdAt).toLocaleString()}</span>
              <span className="font-medium text-dark-blue">{a.action}</span>
              {a.target && <span className="font-mono text-xs text-slate-600 self-center">{a.target}</span>}
              <span className="text-slate-500">{a.user ?? (a.action === 'server.autoRegister' ? 'the Mac (signed heartbeat)' : 'system')}</span>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}

// The local model allowlist: only enabled models are ever sent requests, and only for the capabilities and
// languages ticked here
function LocalModels({ config, onSaved, discovered }: { config: ConfigSnapshot; onSaved: (c: ConfigSnapshot) => void; discovered: string[] }) {
  const [editing, setEditing] = useState<LocalModelInfo | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const known = new Set(config.localModels.map((m) => m.id));
  const newOnes = discovered.filter((id) => !known.has(id));

  const save = async (model: LocalModelInfo) => {
    const { ok, data } = await sendJson<ConfigSnapshot>('/api/admin/ai-gateway/config', 'PUT', { kind: 'localModel', model });
    if (!ok) return setMessage({ ok: false, text: data.error ?? 'Failed to save' });
    onSaved(data);
    setEditing(null);
    setMessage({ ok: true, text: `Saved ${model.id}.` });
  };
  const remove = async (id: string) => {
    if (!window.confirm(`Remove ${id} from the list? Features using it go to the cloud.`)) return;
    const { ok, data } = await sendJson<ConfigSnapshot>('/api/admin/ai-gateway/config', 'PUT', { kind: 'deleteLocalModel', id });
    if (ok) onSaved(data);
    else setMessage({ ok: false, text: data.error ?? 'Failed' });
  };

  return (
    <Card
      title="Local models"
      subtitle="The allowlist. A request only goes to a local model that has every capability it needs and is trusted with its languages."
    >
      <div className="overflow-x-auto rounded-lg border border-slate-200">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-left text-xs font-medium text-slate-500">
            <tr>
              <th className="px-3 py-2">Model</th>
              <th className="px-3 py-2">Allowed</th>
              <th className="px-3 py-2">Context</th>
              <th className="px-3 py-2">Capabilities</th>
              <th className="px-3 py-2">Languages</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {config.localModels.map((m) => (
              <tr key={m.id} className="border-t border-slate-100 align-top">
                <td className="px-3 py-2">
                  <div className="font-medium text-dark-blue">{m.label}</div>
                  <div className="font-mono text-xs text-slate-500">{m.id}</div>
                  {m.notes && <div className="text-xs text-slate-500">{m.notes}</div>}
                </td>
                <td className="px-3 py-2">{m.enabled ? <span className="text-green-700">Yes</span> : <span className="text-slate-500">No</span>}</td>
                <td className="px-3 py-2 tabular-nums">{m.contextTokens.toLocaleString()}</td>
                <td className="px-3 py-2 text-xs">{m.capabilities.map((c) => CAPABILITY_LABELS[c]).join(', ') || '—'}</td>
                <td className="px-3 py-2 text-xs max-w-xs">{m.languages.length ? m.languages.join(', ') : 'English only'}</td>
                <td className="px-3 py-2 whitespace-nowrap text-right">
                  <button type="button" className="text-powder-700 hover:underline text-xs mr-3" onClick={() => setEditing({ ...m })}>
                    Edit
                  </button>
                  <button type="button" className="text-red-700 hover:underline text-xs" onClick={() => remove(m.id)}>
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {newOnes.length > 0 && (
        <div className="mt-3 text-sm text-slate-700">
          Installed on the Mac but not listed:{' '}
          {newOnes.map((id) => (
            <button
              key={id}
              type="button"
              className="mr-2 font-mono text-xs px-2 py-0.5 rounded border border-slate-300 hover:border-powder-500"
              onClick={() => setEditing({ id, label: id, enabled: false, contextTokens: 8192, capabilities: [], languages: [], requestExtras: {}, notes: '' })}
            >
              + {id}
            </button>
          ))}
        </div>
      )}
      {editing && (
        <div className="mt-4 rounded-lg border border-powder-200 bg-powder-50/40 p-4 space-y-3">
          <div className="grid md:grid-cols-4 gap-3">
            <Field label="Ollama tag">
              <input className={`${inputClass} w-full font-mono`} value={editing.id} disabled={known.has(editing.id)} onChange={(e) => setEditing({ ...editing, id: e.target.value.trim() })} />
            </Field>
            <Field label="Label">
              <input className={`${inputClass} w-full`} value={editing.label} onChange={(e) => setEditing({ ...editing, label: e.target.value })} />
            </Field>
            <Field label="Served context (tokens)" hint="OLLAMA_CONTEXT_LENGTH">
              <input type="number" className={`${inputClass} w-full`} value={editing.contextTokens} onChange={(e) => setEditing({ ...editing, contextTokens: Number(e.target.value) })} />
            </Field>
            <Field label="Allowed">
              <label className="inline-flex items-center gap-2 text-sm">
                <input type="checkbox" className="w-4 h-4 accent-powder-600" checked={editing.enabled} onChange={(e) => setEditing({ ...editing, enabled: e.target.checked })} />
                Send requests to this model
              </label>
            </Field>
          </div>
          <div>
            <span className="block text-sm font-medium text-dark-blue mb-1">Capabilities</span>
            <div className="flex flex-wrap gap-3">
              {CAPABILITIES.map((c) => (
                <label key={c} className="inline-flex items-center gap-1.5 text-sm">
                  <input
                    type="checkbox"
                    className="w-4 h-4 accent-powder-600"
                    checked={editing.capabilities.includes(c)}
                    onChange={(e) => setEditing({ ...editing, capabilities: e.target.checked ? [...editing.capabilities, c] : editing.capabilities.filter((x) => x !== c) })}
                  />
                  {CAPABILITY_LABELS[c]}
                </label>
              ))}
            </div>
          </div>
          <div>
            <span className="block text-sm font-medium text-dark-blue mb-1">Trusted languages (needs Multilingual for anything but English)</span>
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-1">
              {LANGUAGE_NAMES.map((l) => (
                <label key={l} className="inline-flex items-center gap-1.5 text-xs">
                  <input
                    type="checkbox"
                    className="w-3.5 h-3.5 accent-powder-600"
                    checked={editing.languages.includes(l)}
                    onChange={(e) => setEditing({ ...editing, languages: e.target.checked ? [...editing.languages, l] : editing.languages.filter((x) => x !== l) })}
                  />
                  {l}
                </label>
              ))}
            </div>
          </div>
          <div className="flex gap-2">
            <button type="button" className={primaryButton} onClick={() => save(editing)}>
              Save model
            </button>
            <button type="button" className={secondaryButton} onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      <Message message={message} />
    </Card>
  );
}
