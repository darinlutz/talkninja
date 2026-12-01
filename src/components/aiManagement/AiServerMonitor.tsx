'use client';

import { useEffect, useState } from 'react';
import type { GatewayStatus, ServerView } from '@/lib/aiGateway/admin';
import type { ConfigSnapshot } from './AiManagement';
import { ago, bytes, Card, duration, inputClass, Message, ms, num, primaryButton, secondaryButton, sendJson, StatusBadge } from './aiUi';

// AI Management > Local AI Server: each registered Mac's live state from its heartbeats (refreshed every 5 seconds
// without reloading), the circuit breaker, and the connection settings (whether set, never their values).

type Props = { status: GatewayStatus | null; error: string | null; reload: () => void; config: ConfigSnapshot | null };

function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className="rounded-lg bg-slate-50 px-3 py-2">
      <div className="text-xs text-slate-500">{label}</div>
      <div className="font-semibold text-dark-blue tabular-nums">{value}</div>
      {hint && <div className="text-[11px] text-slate-500">{hint}</div>}
    </div>
  );
}

function Meter({ used, total, label }: { used: number; total: number; label: string }) {
  const share = total > 0 ? Math.min(1, used / total) : 0;
  return (
    <div>
      <div className="flex justify-between text-xs text-slate-600 mb-1">
        <span>{label}</span>
        <span className="tabular-nums">
          {used} / {total}
        </span>
      </div>
      <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
        <div className={`h-full rounded-full ${share >= 1 ? 'bg-amber-500' : 'bg-powder-500'}`} style={{ width: `${share * 100}%` }} />
      </div>
    </div>
  );
}

function ServerCard({ server, onChanged }: { server: ServerView; onChanged: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const hb = server.heartbeat;
  const usedMemory = hb?.totalMemoryBytes && hb.freeMemoryBytes !== null ? hb.totalMemoryBytes - hb.freeMemoryBytes : null;

  const toggle = async () => {
    const { ok, data } = await sendJson('/api/admin/ai-gateway/servers', 'POST', { id: server.id, name: server.name, gatewayUrl: server.gatewayUrl, enabled: !server.enabled });
    setMessage(ok ? null : { ok: false, text: data.error ?? 'Failed' });
    onChanged();
  };
  const resetCircuit = async () => {
    const { ok, data } = await sendJson('/api/admin/ai-gateway/test', 'POST', { action: 'resetCircuit', serverId: server.id });
    setMessage({ ok, text: String(data.message ?? data.error ?? '') });
    onChanged();
  };
  const remove = async () => {
    if (!window.confirm(`Remove ${server.name}? If the Mac keeps sending heartbeats it registers itself again.`)) return;
    await sendJson(`/api/admin/ai-gateway/servers?id=${encodeURIComponent(server.id)}`, 'DELETE');
    onChanged();
  };

  return (
    <Card
      title={server.name}
      subtitle={
        <span className="font-mono text-xs">
          {server.id} · {server.gatewayUrl ?? 'no gateway URL'}
          {server.gatewayUrl && !server.gatewayUrlValid && <span className="text-red-700 font-sans"> (not allowed here)</span>}
        </span>
      }
      actions={
        <>
          <StatusBadge status={server.status} />
          <StatusBadge status={server.circuit.status} label={`Circuit ${server.circuit.status === 'halfOpen' ? 'testing' : server.circuit.status}`} />
        </>
      }
    >
      <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-6 gap-2">
        <Stat label="Last heartbeat" value={ago(server.lastHeartbeatAt, now)} hint={server.lastHeartbeatAt ? new Date(server.lastHeartbeatAt).toLocaleTimeString() : undefined} />
        <Stat label="Uptime" value={hb ? duration(Math.max(0, hb.sentAt - hb.startedAt)) : '—'} hint={hb ? `agent ${hb.agentVersion}` : undefined} />
        <Stat label="Ollama" value={hb ? (hb.runtime === 'ok' ? hb.ollamaVersion ?? 'running' : 'down') : '—'} />
        <Stat label="Avg response" value={ms(hb?.avgLatencyMs)} hint="last 50 on the Mac" />
        <Stat label="Last success" value={hb?.lastSuccessAt ? ago(new Date(hb.lastSuccessAt).toISOString(), now) : '—'} hint={hb ? `${num(hb.completed)} ok · ${num(hb.failed)} failed` : undefined} />
        <Stat label="Available capacity" value={`${server.availableSlots} of ${server.capacity.slots}`} hint="free generation slots" />
        <Stat label="Memory" value={usedMemory !== null ? `${bytes(usedMemory)} / ${bytes(hb?.totalMemoryBytes)}` : '—'} hint={hb?.freeMemoryBytes ? `${bytes(hb.freeMemoryBytes)} available` : undefined} />
        <Stat label="CPU load" value={hb?.cpuLoad !== null && hb?.cpuLoad !== undefined ? `${Math.round(hb.cpuLoad * 100)}%` : '—'} hint="1-min average per core" />
        <Stat label="GPU" value={hb?.gpuUtilization !== null && hb?.gpuUtilization !== undefined ? `${hb.gpuUtilization}%` : '—'} />
        <Stat label="RacingCoach on this Mac" value={hb?.sharedActive !== null && hb?.sharedActive !== undefined ? `${hb.sharedActive} running` : hb?.sharedMaxConcurrency ? 'not visible' : 'not shared'} hint={hb?.sharedMaxConcurrency ? `shared ceiling ${hb.sharedMaxConcurrency}` : undefined} />
        <Stat label="This site’s requests" value={server.inFlight} hint="running or waiting now" />
        <Stat label="Accepting" value={hb ? (hb.accepting && !hb.developmentMode ? 'Yes' : hb.developmentMode ? 'Dev switch on' : 'No') : '—'} />
      </div>

      <div className="grid md:grid-cols-2 gap-4 mt-4">
        <Meter label="Active requests on the Mac" used={hb?.activeRequests ?? 0} total={hb?.maxConcurrency ?? server.capacity.slots} />
        <Meter label="Queued on the Mac" used={hb?.queueDepth ?? 0} total={hb?.maxQueue ?? server.capacity.queue} />
      </div>

      <div className="grid md:grid-cols-2 gap-4 mt-4 text-sm">
        <div>
          <div className="text-xs font-medium text-slate-500 mb-1">Models installed (Ollama)</div>
          <div className="flex flex-wrap gap-1">
            {(hb?.installedModels ?? []).map((m) => (
              <span key={m} className={`font-mono text-xs px-2 py-0.5 rounded border ${hb?.loadedModels.includes(m) ? 'border-powder-400 bg-powder-50 text-powder-800' : 'border-slate-200 text-slate-600'}`}>
                {m}
                {hb?.loadedModels.includes(m) && ' · loaded'}
              </span>
            ))}
            {!hb?.installedModels.length && <span className="text-slate-500">—</span>}
          </div>
        </div>
        <div>
          <div className="text-xs font-medium text-slate-500 mb-1">Last connection error</div>
          {server.lastError ? (
            <p className="text-red-700">
              {server.lastError.message} <span className="text-slate-500">({ago(server.lastError.at, now)})</span>
            </p>
          ) : (
            <p className="text-slate-500">None</p>
          )}
          {server.circuit.status !== 'closed' && (
            <p className="text-amber-800 mt-1">
              Circuit {server.circuit.status} after {server.circuit.failures} failures{server.circuit.reopensAt ? `; tests recovery ${ago(server.circuit.reopensAt, now).replace(' ago', '')} from now` : ''}.
            </p>
          )}
        </div>
      </div>

      <div className="flex flex-wrap gap-2 mt-4">
        <button type="button" className={secondaryButton} onClick={resetCircuit}>
          Reset Circuit Breaker
        </button>
        <button type="button" className={secondaryButton} onClick={toggle}>
          {server.enabled ? 'Disable server' : 'Enable server'}
        </button>
        <button type="button" className={`${secondaryButton} !text-red-700`} onClick={remove}>
          Remove
        </button>
      </div>
      <Message message={message} />
    </Card>
  );
}

export default function AiServerMonitor({ status, error, reload, config }: Props) {
  const [form, setForm] = useState({ id: '', name: '', gatewayUrl: '' });
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const add = async () => {
    const { ok, data } = await sendJson('/api/admin/ai-gateway/servers', 'POST', { ...form, enabled: true });
    setMessage(ok ? { ok: true, text: 'Server saved.' } : { ok: false, text: data.error ?? 'Failed' });
    if (ok) {
      setForm({ id: '', name: '', gatewayUrl: '' });
      reload();
    }
  };
  const c = status?.configuration;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-slate-600">
          Live from the Mac’s heartbeats (every {config ? config.global.heartbeatIntervalMs / 1000 : 10} s); offline after {config ? config.global.offlineThresholdMs / 1000 : 30} s
          without one. This view refreshes every 5 seconds.
        </p>
        <button type="button" className={secondaryButton} onClick={reload}>
          Refresh now
        </button>
      </div>
      {error && <p className="text-sm text-red-700">{error}</p>}

      {status && status.servers.length === 0 && (
        <Card title="No local AI server yet">
          <p className="text-sm text-slate-600">
            Start the TalkNinja local AI service on the Mac (<code>npm run local-ai</code>, see docs/ai-gateway.md). Its first signed heartbeat registers it here. Until then, every request uses the cloud.
          </p>
        </Card>
      )}
      {status?.servers.map((server) => <ServerCard key={server.id} server={server} onChanged={reload} />)}

      {c && (
        <Card title="Connection settings" subtitle="Set on Render. Only whether they’re set is shown.">
          <ul className="grid sm:grid-cols-2 gap-2 text-sm">
            {[
              ['LOCAL_AI_SHARED_SECRET', c.secretSet, 'Signs heartbeats and inference requests'],
              ['LOCAL_AI_CF_ACCESS_CLIENT_ID / _SECRET', c.cloudflareAccessSet, 'Cloudflare Access service token'],
              ['LOCAL_AI_SHARED_SECRET_PREVIOUS', c.previousSecretSet, 'Only during a secret rotation'],
              ['OPENAI_API_KEY', status!.cloudProviders.openAi, 'Cloud models (OpenAI)'],
              ['ANTHROPIC_API_KEY', status!.cloudProviders.anthropic, 'Cloud models (Anthropic, optional)'],
            ].map(([name, set, what]) => (
              <li key={String(name)} className="flex items-start gap-2">
                <span className={`mt-1 w-2 h-2 rounded-full ${set ? 'bg-green-500' : 'bg-slate-300'}`} aria-hidden />
                <span>
                  <span className="font-mono text-xs">{String(name)}</span> — {set ? 'set' : 'not set'}
                  <span className="block text-xs text-slate-500">{String(what)}</span>
                </span>
              </li>
            ))}
            <li className="flex items-start gap-2">
              <span className="mt-1 w-2 h-2 rounded-full bg-slate-300" aria-hidden />
              <span>
                <span className="font-mono text-xs">LOCAL_AI_ALLOWED_HOSTS</span> — {c.allowedHosts ?? 'not set (any public https host)'}
              </span>
            </li>
          </ul>
        </Card>
      )}

      <Card title="Add or edit a server" subtitle="Optional: a Mac registers itself with its first signed heartbeat.">
        <div className="grid md:grid-cols-4 gap-3 items-end">
          <input className={inputClass} placeholder="Server ID (macbook-pro)" value={form.id} onChange={(e) => setForm({ ...form, id: e.target.value.trim() })} />
          <input className={inputClass} placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <input className={inputClass} placeholder="https://ai.talkninja.app" value={form.gatewayUrl} onChange={(e) => setForm({ ...form, gatewayUrl: e.target.value })} />
          <button type="button" className={primaryButton} disabled={!form.id} onClick={add}>
            Save server
          </button>
        </div>
        <Message message={message} />
      </Card>
    </div>
  );
}
