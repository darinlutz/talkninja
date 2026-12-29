'use client';

import { useMemo, useState } from 'react';
import { AI_FEATURE_LABELS, AI_FEATURE_VALUES, AI_MODELS, isAiFeature } from '@/lib/aiModelList';
import { LANGUAGE_NAMES } from '@/lib/aiGateway/config';
import type { AttemptRow, LogRow } from '@/lib/aiGateway/reports';
import type { AvatarReport } from '@/lib/avatars/reports';
import { ROUTE_REASON_LABELS, type RouteReason } from '@/lib/aiGateway/routing';
import { Card, inputClass, LocationBadge, ms, num, secondaryButton, StatusBadge, usd, useJson } from './aiUi';

// AI Management > Activity Log: recent AI requests (90 days), searchable and sortable, with a detail panel showing
// the routing decision and every provider attempt. No prompt or answer is stored, so none is shown. CSV export
// downloads the filtered records.

type LogPage = { rows: LogRow[]; total: number; page: number; pageSize: number };
type Detail = { log: LogRow; decision: Record<string, unknown>; attempts: AttemptRow[] };

const reason = (r: string | null) => (r ? (ROUTE_REASON_LABELS[r as RouteReason] ?? r) : '—');
const featureName = (f: string) => (isAiFeature(f) ? AI_FEATURE_LABELS[f] : f);
const EMPTY = { from: '', to: '', user: '', feature: '', language: '', model: '', provider: '', location: '', status: '', fallback: '', source: '', requestId: '' };

export default function AiActivityLog({ spendEvents }: { spendEvents: AvatarReport['spendEvents'] }) {
  const [filters, setFilters] = useState(EMPTY);
  const [applied, setApplied] = useState(EMPTY);
  const [sort, setSort] = useState<{ key: 'time' | 'cost' | 'tokens' | 'latency'; desc: boolean }>({ key: 'time', desc: true });
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(null);

  const query = useMemo(() => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(applied)) if (v) p.set(k, v);
    p.set('sort', sort.key);
    p.set('dir', sort.desc ? 'desc' : 'asc');
    return p;
  }, [applied, sort]);
  const list = useJson<LogPage>(`/api/admin/ai-gateway/logs?${query.toString()}&page=${page}`, 15_000);
  const detail = useJson<Detail>(openId ? `/api/admin/ai-gateway/logs/${openId}` : null);
  const pages = list.data ? Math.max(1, Math.ceil(list.data.total / list.data.pageSize)) : 1;

  const sortBy = (key: typeof sort.key) => {
    setSort((s) => ({ key, desc: s.key === key ? !s.desc : true }));
    setPage(1);
  };
  const header = (key: typeof sort.key, label: string) => (
    <button type="button" className="inline-flex items-center gap-1 hover:text-dark-blue" onClick={() => sortBy(key)} aria-label={`Sort by ${label}`}>
      {label}
      {sort.key === key && <span aria-hidden>{sort.desc ? '▾' : '▴'}</span>}
    </button>
  );
  const f = (key: keyof typeof EMPTY) => ({ value: filters[key], onChange: (e: { target: { value: string } }) => setFilters({ ...filters, [key]: e.target.value }) });

  return (
    <div className="space-y-5">
      {spendEvents.length > 0 && (
        <Card title="Spending limits reached" subtitle="Paid AI by UTC day (Live Characters has the settings)">
          <ul className="text-sm text-slate-700 space-y-1">
            {spendEvents.slice(0, 5).map((e) => (
              <li key={`${e.day}-${e.kind}`}>
                {e.day}: {e.kind === 'alert' ? 'daily alert' : 'daily ceiling, live characters stopped'} at {usd(e.spentUsd)} (limit {usd(e.limitUsd)})
              </li>
            ))}
          </ul>
        </Card>
      )}
      <Card title="Filters">
        <form
          className="grid sm:grid-cols-2 lg:grid-cols-6 gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setApplied(filters);
            setPage(1);
          }}
        >
          <input type="date" aria-label="From" className={inputClass} {...f('from')} />
          <input type="date" aria-label="To" className={inputClass} {...f('to')} />
          <input className={inputClass} placeholder="User ID, name or email" {...f('user')} />
          <select className={inputClass} aria-label="Feature" {...f('feature')}>
            <option value="">All features</option>
            {AI_FEATURE_VALUES.map((x) => (
              <option key={x} value={x}>
                {AI_FEATURE_LABELS[x]}
              </option>
            ))}
          </select>
          <select className={inputClass} aria-label="Language" {...f('language')}>
            <option value="">All languages</option>
            {LANGUAGE_NAMES.map((l) => (
              <option key={l}>{l}</option>
            ))}
          </select>
          <input className={inputClass} placeholder="Model (e.g. qwen3:8b)" list="ai-models" {...f('model')} />
          <datalist id="ai-models">
            {[...AI_MODELS, 'qwen3:8b', 'gpt-oss:20b'].map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <select className={inputClass} aria-label="Provider" {...f('provider')}>
            <option value="">All providers</option>
            <option>Ollama</option>
            <option>OpenAI</option>
            <option>Anthropic</option>
          </select>
          <select className={inputClass} aria-label="Where" {...f('location')}>
            <option value="">Local and cloud</option>
            <option value="local">Local</option>
            <option value="cloud">Cloud</option>
          </select>
          <select className={inputClass} aria-label="Status" {...f('status')}>
            <option value="">All statuses</option>
            {['completed', 'failed', 'refused', 'canceled', 'interrupted', 'running'].map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <select className={inputClass} aria-label="Fallback" {...f('fallback')}>
            <option value="">Fallback or not</option>
            <option value="yes">Fell back</option>
            <option value="no">No fallback</option>
          </select>
          <select className={inputClass} aria-label="Source" {...f('source')}>
            <option value="">Learners and tests</option>
            <option value="app">Learners</option>
            <option value="adminTest">Admin tests</option>
          </select>
          <input className={inputClass} placeholder="Request ID" {...f('requestId')} />
          <div className="flex gap-2 lg:col-span-6">
            <button type="submit" className={secondaryButton}>
              Apply filters
            </button>
            <button
              type="button"
              className={secondaryButton}
              onClick={() => {
                setFilters(EMPTY);
                setApplied(EMPTY);
                setPage(1);
              }}
            >
              Clear
            </button>
            <a className={`${secondaryButton} ml-auto`} href={`/api/admin/ai-gateway/logs?${query.toString()}&format=csv`} download>
              Export CSV
            </a>
          </div>
        </form>
      </Card>

      <Card
        title="Requests"
        subtitle={list.data ? `${num(list.data.total)} matching · newest data refreshes every 15 s · prompts and answers are never stored` : 'Loading…'}
      >
        {list.error && <p className="text-sm text-red-700 mb-2">{list.error}</p>}
        <div className="overflow-x-auto rounded-lg border border-slate-200">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs font-medium text-slate-500">
              <tr>
                <th className="px-3 py-2 whitespace-nowrap">{header('time', 'Time')}</th>
                <th className="px-3 py-2">User</th>
                <th className="px-3 py-2">Feature</th>
                <th className="px-3 py-2">Languages</th>
                <th className="px-3 py-2">Model used</th>
                <th className="px-3 py-2">Where</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2 text-right">{header('tokens', 'Tokens')}</th>
                <th className="px-3 py-2 text-right">{header('latency', 'Time taken')}</th>
                <th className="px-3 py-2 text-right">{header('cost', 'Cost')}</th>
                <th className="px-3 py-2">Fallback</th>
              </tr>
            </thead>
            <tbody>
              {list.data?.rows.length === 0 && (
                <tr>
                  <td colSpan={11} className="px-3 py-8 text-center text-slate-500">
                    No AI requests match.
                  </td>
                </tr>
              )}
              {list.data?.rows.map((r) => (
                <tr
                  key={r.requestId}
                  className={`border-t border-slate-100 cursor-pointer hover:bg-powder-50/60 ${openId === r.requestId ? 'bg-powder-50' : ''}`}
                  onClick={() => setOpenId(openId === r.requestId ? null : r.requestId)}
                  tabIndex={0}
                  onKeyDown={(e) => e.key === 'Enter' && setOpenId(r.requestId)}
                >
                  <td className="px-3 py-2 whitespace-nowrap tabular-nums">
                    {new Date(r.createdAt).toLocaleString()}
                    <div className="font-mono text-[10px] text-slate-400">{r.requestId.slice(0, 8)}</div>
                  </td>
                  <td className="px-3 py-2">{r.userId === null ? <span className="text-slate-400">—</span> : `${r.userName ?? 'User'} (#${r.userId})`}</td>
                  <td className="px-3 py-2">
                    {featureName(r.feature)}
                    {r.source === 'adminTest' && <span className="ml-1 text-[10px] uppercase text-amber-700">test</span>}
                  </td>
                  <td className="px-3 py-2 text-xs">{r.languages.join(', ') || '—'}</td>
                  <td className="px-3 py-2 font-mono text-xs">{r.actualModel ?? r.requestedModel ?? '—'}</td>
                  <td className="px-3 py-2">
                    <LocationBadge location={r.location} />
                  </td>
                  <td className="px-3 py-2">
                    <StatusBadge status={r.status} />
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {r.inputTokens === null ? '—' : `${num(r.inputTokens)} / ${num(r.outputTokens)}`}
                    {r.usageEstimated && <span className="text-[10px] text-slate-500"> est.</span>}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{ms(r.latencyMs)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{usd(r.costUsd)}</td>
                  <td className="px-3 py-2 text-xs">{r.fallback ? <span className="text-[#00806a] font-medium">↪ {reason(r.fallbackReason)}</span> : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex items-center justify-between mt-3 text-sm">
          <span className="text-slate-500">
            Page {page} of {pages}
          </span>
          <div className="flex gap-2">
            <button type="button" className={secondaryButton} disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
              Previous
            </button>
            <button type="button" className={secondaryButton} disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>
              Next
            </button>
          </div>
        </div>
      </Card>

      {openId && (
        <Card
          title="Request detail"
          subtitle={<span className="font-mono text-xs">{openId}</span>}
          actions={
            <button type="button" className={secondaryButton} onClick={() => setOpenId(null)}>
              Close
            </button>
          }
        >
          {detail.error && <p className="text-sm text-red-700">{detail.error}</p>}
          {detail.data && <RequestDetail detail={detail.data} />}
        </Card>
      )}
    </div>
  );
}

function RequestDetail({ detail }: { detail: Detail }) {
  const { log, decision, attempts } = detail;
  const d = decision ?? {};
  const facts: [string, React.ReactNode][] = [
    ['Feature', featureName(log.feature)],
    ['User', log.userId === null ? '—' : `${log.userName ?? 'User'} (#${log.userId})`],
    ['Routing mode', String(d.mode ?? log.routingMode)],
    ['Decision', `${String(d.target ?? '—')}: ${reason((d.reason as string) ?? null)}${d.forced ? ` (forced ${String(d.forced)})` : ''}`],
    ['Local model planned', String(d.localModel ?? '—')],
    ['Cloud models planned', Array.isArray(d.cloudModels) ? (d.cloudModels as string[]).join(' → ') : '—'],
    ['Server', String(d.serverId ?? '—')],
    ['Estimated input', d.estimatedInputTokens ? `${num(Number(d.estimatedInputTokens))} tokens` : '—'],
    ['Needed', Array.isArray(d.capabilities) ? (d.capabilities as string[]).join(', ') || '—' : '—'],
    ['Streaming', log.streaming ? 'Yes' : 'No'],
    ['Total time', ms(log.latencyMs)],
    ['Time to first token', ms(log.ttftMs)],
    ['Cost', `${usd(log.costUsd, 6)}${log.usageEstimated ? ' (estimated tokens)' : ''}`],
    ['Cloud cost avoided (est.)', usd(log.avoidedUsd, 6)],
    ['Error category', log.errorCategory ?? '—'],
  ];
  return (
    <div className="space-y-4">
      <dl className="grid sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-1.5 text-sm">
        {facts.map(([k, v]) => (
          <div key={k} className="flex gap-2">
            <dt className="text-slate-500 min-w-[9.5rem]">{k}</dt>
            <dd className="text-dark-blue">{v}</dd>
          </div>
        ))}
      </dl>
      <div>
        <h4 className="text-sm font-semibold text-dark-blue mb-2">Provider attempts</h4>
        <ol className="relative border-l-2 border-slate-200 ml-2 space-y-3">
          {attempts.map((a) => (
            <li key={a.attempt} className="ml-4">
              <span className={`absolute -left-[7px] mt-1.5 w-3 h-3 rounded-full border-2 border-white ${a.status === 'completed' ? 'bg-green-500' : 'bg-red-500'}`} />
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="font-semibold text-dark-blue">#{a.attempt}</span>
                <LocationBadge location={a.location} />
                <span className="font-mono text-xs">{a.actualModel ?? a.requestedModel}</span>
                <span className="text-slate-500">{a.provider}{a.serverId ? ` · ${a.serverId}` : ''}</span>
                <StatusBadge status={a.status} />
                {a.isFallback && <span className="text-xs text-[#00806a]">fallback: {reason(a.routeReason)}</span>}
                {!a.isFallback && a.routeReason !== 'local' && <span className="text-xs text-slate-500">{reason(a.routeReason)}</span>}
              </div>
              <div className="text-xs text-slate-600 mt-0.5">
                {new Date(a.startedAt).toLocaleTimeString()} · {ms(a.latencyMs)}
                {a.ttftMs !== null && ` · first token ${ms(a.ttftMs)}`}
                {a.inputTokens !== null && ` · ${num(a.inputTokens)} in${a.cachedInputTokens ? ` (${num(a.cachedInputTokens)} cached)` : ''} / ${num(a.outputTokens)} out${a.usageEstimated ? ' (est.)' : ''}`}
                {` · ${usd(a.costUsd, 6)}`}
                {a.avoidedUsd > 0 && ` · avoided ${usd(a.avoidedUsd, 6)} (est.)`}
              </div>
              {(a.errorCategory || a.errorMessage) && (
                <div className="text-xs text-red-700 mt-0.5">
                  {a.errorCategory}
                  {a.errorMessage ? `: ${a.errorMessage}` : ''}
                </div>
              )}
              {a.pricing ? (
                <div className="text-[11px] text-slate-400 mt-0.5">
                  Priced at {(() => {
                    const p = a.pricing as { inputPerMillion: number; outputPerMillion: number; effectiveDate: string; model: string };
                    return `${p.model}: $${p.inputPerMillion}/M in, $${p.outputPerMillion}/M out (from ${p.effectiveDate})`;
                  })()}
                </div>
              ) : null}
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
