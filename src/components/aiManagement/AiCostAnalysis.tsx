'use client';

import { useState } from 'react';
import { AI_FEATURE_LABELS, isAiFeature } from '@/lib/aiModelList';
import { BUDGET_THRESHOLDS, type BudgetSettings } from '@/lib/aiGateway/config';
import type { BudgetCheck, ModelPrice } from '@/lib/aiGateway/costs';
import type { CostAnalysis } from '@/lib/aiGateway/reports';
import type { ConfigSnapshot } from './AiManagement';
import { Card, ChartCard, COLORS, DataTable, defaultRange, HBars, inputClass, Kpi, LineChart, Message, num, primaryButton, RangePicker, rangeQuery, sendJson, StackedColumns, usd, useJson, type RangeValue } from './aiUi';

// AI Management > Cost Analysis: what cloud AI cost (actual provider charges, with reported tokens wherever the
// provider gave them), what local AI saved (an estimate), the budget and its enforcement, and the price list.

const featureName = (f: string) => (isAiFeature(f) ? AI_FEATURE_LABELS[f] : f);

function BudgetMeter({ check, label }: { check: BudgetCheck | null; label: string }) {
  if (!check) return <Kpi label={label} value="No budget" hint="Set one below" />;
  const share = Math.min(1, check.percent / 100);
  const tone = check.percent >= 100 ? 'bg-red-500' : check.percent >= 90 ? 'bg-orange-500' : check.percent >= 75 ? 'bg-amber-500' : 'bg-powder-500';
  return (
    <div className="bg-white rounded-xl border border-slate-200 px-4 py-3">
      <div className="flex justify-between text-xs font-medium text-slate-500">
        <span>{label}</span>
        <span>{Number.isFinite(check.percent) ? `${check.percent.toFixed(0)}%` : '—'}</span>
      </div>
      <div className="text-2xl font-bold mt-1 tabular-nums text-dark-blue">
        {usd(check.spent)} <span className="text-sm font-normal text-slate-500">of {usd(check.budget)}</span>
      </div>
      <div className="relative h-2 mt-2 rounded-full bg-slate-100">
        <div className={`h-full rounded-full ${tone}`} style={{ width: `${share * 100}%` }} />
        {[50, 75, 90].map((t) => (
          <span key={t} className="absolute top-0 h-2 w-px bg-white" style={{ left: `${t}%` }} aria-hidden />
        ))}
      </div>
      <div className="text-xs mt-1 text-slate-500">{check.exceeded ? 'Budget reached' : `Includes requests still running`}</div>
    </div>
  );
}

export default function AiCostAnalysis({ config, onSaved }: { config: ConfigSnapshot; onSaved: (c: ConfigSnapshot) => void }) {
  const [range, setRange] = useState<RangeValue>(defaultRange);
  const { data, error } = useJson<CostAnalysis>(`/api/admin/ai-gateway/reports?report=costs&${rangeQuery(range)}`, 60_000);
  const [period, setPeriod] = useState<'daily' | 'weekly' | 'monthly'>('daily');

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <RangePicker value={range} onChange={setRange} />
        <span className="text-xs text-slate-500">Savings are estimates: the local tokens priced at the cloud model each request would have used.</span>
      </div>
      {error && <p className="text-sm text-red-700">{error}</p>}

      {data && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
            <BudgetMeter check={data.budget.day} label="Today vs daily budget" />
            <BudgetMeter check={data.budget.month} label="This month vs monthly budget" />
            <Kpi label="Projected this month" value={usd(data.projectedMonthUsd)} hint="straight-line from the days so far" tone={data.budget.month && data.projectedMonthUsd > data.budget.month.budget ? 'warn' : undefined} />
            <Kpi label="Cloud cost (period)" value={usd(data.totals.costUsd)} hint={data.estimatedShare > 0 ? `${(data.estimatedShare * 100).toFixed(1)}% from estimated tokens` : 'from reported tokens'} />
            <Kpi label="Avg cost per request" value={usd(data.totals.avgCostPerRequest, 5)} hint={`${usd(data.totals.avgCostPerCloudRequest, 5)} per cloud request`} />
            <Kpi label="Cloud cost avoided (est.)" value={usd(data.totals.avoidedUsd)} tone={data.totals.avoidedUsd > 0 ? 'good' : undefined} hint={data.totals.localCostUsd > 0 ? `local running cost ${usd(data.totals.localCostUsd)} (your estimate)` : undefined} />
          </div>

          <ChartCard
            title="API costs"
            subtitle={
              <span className="inline-flex gap-1">
                {(['daily', 'weekly', 'monthly'] as const).map((p) => (
                  <button key={p} type="button" onClick={() => setPeriod(p)} className={`px-2 py-0.5 rounded text-xs ${period === p ? 'bg-powder-600 text-white' : 'text-slate-600 hover:text-dark-blue'}`}>
                    {p[0].toUpperCase() + p.slice(1)}
                  </button>
                ))}
              </span>
            }
            chart={
              period === 'daily' ? (
                <LineChart
                  format={(v) => usd(v, v < 1 ? 2 : 0)}
                  data={data.daily.map((d) => ({ label: d.day, cost: d.costUsd, avoided: d.avoidedUsd }))}
                  series={[
                    { key: 'cost', label: 'Cloud API cost', color: COLORS.cloud },
                    { key: 'avoided', label: 'Cost avoided (estimate)', color: COLORS.local },
                  ]}
                />
              ) : (
                <StackedColumns
                  format={(v) => usd(v, v < 1 ? 2 : 0)}
                  xLabel={(l) => l}
                  data={(period === 'weekly' ? data.weekly.map((w) => ({ label: w.week, cost: w.costUsd })) : data.monthly.map((m) => ({ label: m.month, cost: m.costUsd })))}
                  series={[{ key: 'cost', label: 'Cloud API cost', color: COLORS.cloud }]}
                />
              )
            }
            table={
              <DataTable
                headers={['Period', 'Cloud cost', 'Avoided (est.)']}
                align={['left', 'right', 'right']}
                rows={(period === 'daily' ? data.daily.map((d) => [d.day, d.costUsd, d.avoidedUsd]) : period === 'weekly' ? data.weekly.map((w) => [`Week of ${w.week}`, w.costUsd, w.avoidedUsd]) : data.monthly.map((m) => [m.month, m.costUsd, m.avoidedUsd])).map(([a, b, c]) => [a, usd(b as number), usd(c as number)])}
              />
            }
          />

          <div className="grid lg:grid-cols-2 gap-5">
            <ChartCard
              title="Cost by feature"
              chart={<HBars format={(v) => usd(v)} data={data.byFeature.filter((f) => f.costUsd > 0).map((f) => ({ label: featureName(f.feature), values: { cost: f.costUsd } }))} series={[{ key: 'cost', label: 'Cloud cost', color: COLORS.cloud }]} />}
              table={<DataTable headers={['Feature', 'Requests', 'Cloud cost', 'Avoided (est.)']} align={['left', 'right', 'right', 'right']} rows={data.byFeature.map((f) => [featureName(f.feature), num(f.requests), usd(f.costUsd), usd(f.avoidedUsd)])} />}
            />
            <ChartCard
              title="Cost by model"
              subtitle="Every billable cloud attempt, retries and failed attempts included"
              chart={<HBars format={(v) => usd(v)} data={data.byModel.map((m) => ({ label: m.model, values: { cost: m.costUsd } }))} series={[{ key: 'cost', label: 'Cloud cost', color: COLORS.cloud }]} />}
              table={<DataTable headers={['Model', 'Provider', 'Attempts', 'Input tokens', 'Output tokens', 'Cost']} align={['left', 'left', 'right', 'right', 'right', 'right']} rows={data.byModel.map((m) => [m.model, m.provider, num(m.attempts), num(m.inputTokens), num(m.outputTokens), usd(m.costUsd)])} />}
            />
          </div>

          <div className="grid lg:grid-cols-2 gap-5">
            <Card title="Cost by provider">
              <DataTable headers={['Provider', 'Attempts', 'Cost']} align={['left', 'right', 'right']} rows={data.byProvider.map((p) => [p.provider, num(p.requests), usd(p.costUsd)])} />
            </Card>
            <Card title="Cost by user" subtitle="Top 20 in the period (from the 90-day request records)">
              <DataTable headers={['User', 'Requests', 'Cost']} align={['left', 'right', 'right']} rows={data.byUser.map((u) => [u.userId === null ? 'Deleted account / system' : `${u.userName ?? 'User'} (#${u.userId})`, num(u.requests), usd(u.costUsd)])} />
            </Card>
          </div>
        </>
      )}

      <BudgetForm config={config} onSaved={onSaved} />
      <PriceCatalog config={config} onSaved={onSaved} />
    </div>
  );
}

function BudgetForm({ config, onSaved }: { config: ConfigSnapshot; onSaved: (c: ConfigSnapshot) => void }) {
  const [b, setB] = useState<BudgetSettings>(config.budget);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const changed = JSON.stringify(b) !== JSON.stringify(config.budget);
  const save = async () => {
    const { ok, data } = await sendJson<ConfigSnapshot>('/api/admin/ai-gateway/config', 'PUT', { kind: 'budget', budget: b });
    if (!ok) return setMessage({ ok: false, text: data.error ?? 'Failed to save' });
    onSaved(data);
    setB(data.budget);
    setMessage({ ok: true, text: 'Budget saved.' });
  };
  const money = (raw: string) => (raw === '' ? null : Math.max(0, Number(raw)));
  return (
    <Card title="Cloud API budget" subtitle="Days and months are UTC. Warnings are emailed to the owner once per threshold per period.">
      <div className="grid md:grid-cols-4 gap-4">
        <label className="block">
          <span className="block text-sm font-medium text-dark-blue mb-1">Daily budget (USD)</span>
          <input type="number" min={0} step={0.5} placeholder="None" className={`${inputClass} w-full`} value={b.dailyUsd ?? ''} onChange={(e) => setB({ ...b, dailyUsd: money(e.target.value) })} />
        </label>
        <label className="block">
          <span className="block text-sm font-medium text-dark-blue mb-1">Monthly budget (USD)</span>
          <input type="number" min={0} step={1} placeholder="None" className={`${inputClass} w-full`} value={b.monthlyUsd ?? ''} onChange={(e) => setB({ ...b, monthlyUsd: money(e.target.value) })} />
        </label>
        <div>
          <span className="block text-sm font-medium text-dark-blue mb-1">Warn at</span>
          <div className="flex gap-3">
            {BUDGET_THRESHOLDS.map((t) => (
              <label key={t} className="inline-flex items-center gap-1 text-sm">
                <input type="checkbox" className="w-4 h-4 accent-powder-600" checked={b.thresholds.includes(t)} onChange={(e) => setB({ ...b, thresholds: e.target.checked ? [...b.thresholds, t].sort((x, y) => x - y) : b.thresholds.filter((x) => x !== t) })} />
                {t}%
              </label>
            ))}
          </div>
        </div>
        <div>
          <span className="block text-sm font-medium text-dark-blue mb-1">At 100%</span>
          <div className="flex flex-col gap-1 text-sm">
            <label className="inline-flex items-center gap-2">
              <input type="radio" name="budget-action" className="accent-powder-600" checked={b.action === 'warn'} onChange={() => setB({ ...b, action: 'warn' })} />
              Warn only
            </label>
            <label className="inline-flex items-center gap-2">
              <input type="radio" name="budget-action" className="accent-powder-600" checked={b.action === 'block'} onChange={() => setB({ ...b, action: 'block' })} />
              Block new cloud requests
            </label>
          </div>
        </div>
      </div>
      {b.action === 'block' && (
        <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2 mt-3">
          Blocking holds each cloud request’s likely cost while it runs, so requests started together can’t overshoot. Once the budget is reached, requests the local server can take still run there; the rest show learners “AI features are paused, please try again later”.
        </p>
      )}
      <div className="flex items-center gap-3 mt-4">
        <button type="button" className={primaryButton} disabled={!changed} onClick={save}>
          Save budget
        </button>
      </div>
      <Message message={message} />
    </Card>
  );
}

function PriceCatalog({ config, onSaved }: { config: ConfigSnapshot; onSaved: (c: ConfigSnapshot) => void }) {
  const [editing, setEditing] = useState<ModelPrice | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const save = async () => {
    if (!editing) return;
    const { ok, data } = await sendJson<ConfigSnapshot>('/api/admin/ai-gateway/config', 'PUT', { kind: 'price', price: editing });
    if (!ok) return setMessage({ ok: false, text: data.error ?? 'Failed to save' });
    onSaved(data);
    setEditing(null);
    setMessage({ ok: true, text: 'Price saved. Requests from its effective date use it; earlier records keep the price they were charged at.' });
  };
  const field = (key: 'inputPerMillion' | 'cachedInputPerMillion' | 'outputPerMillion') => (
    <input type="number" min={0} step={0.001} className={`${inputClass} w-24`} value={editing![key]} onChange={(e) => setEditing({ ...editing!, [key]: Number(e.target.value) })} />
  );
  return (
    <Card
      title="Model pricing"
      subtitle="US dollars per million tokens. Each request keeps a copy of the price it was costed with."
      actions={
        <button type="button" className="text-xs text-powder-700 hover:underline" onClick={() => setShowHistory((v) => !v)}>
          {showHistory ? 'Current prices' : 'Price history'}
        </button>
      }
    >
      <DataTable
        headers={['Provider', 'Model', 'Input', 'Cached input', 'Output', 'Reasoning', 'Effective', 'Updated', '']}
        align={['left', 'left', 'right', 'right', 'right', 'right', 'left', 'left', 'right']}
        rows={(showHistory ? config.priceHistory : config.prices).map((p) => [
          p.provider,
          <span key="m" className="font-mono text-xs">{p.model}</span>,
          `$${p.inputPerMillion}`,
          `$${p.cachedInputPerMillion}`,
          `$${p.outputPerMillion}`,
          p.reasoningPerMillion === null ? 'as output' : `$${p.reasoningPerMillion}`,
          p.effectiveDate,
          new Date(p.updatedAt).toLocaleDateString(),
          showHistory ? '' : (
            <button key="e" type="button" className="text-powder-700 hover:underline text-xs" onClick={() => setEditing({ ...p, effectiveDate: new Date().toISOString().slice(0, 10) })}>
              New price
            </button>
          ),
        ])}
      />
      {editing && (
        <div className="mt-4 rounded-lg border border-powder-200 bg-powder-50/40 p-4 flex flex-wrap items-end gap-3 text-sm">
          <span className="font-mono">{editing.model}</span>
          <label>
            Input {field('inputPerMillion')}
          </label>
          <label>
            Cached {field('cachedInputPerMillion')}
          </label>
          <label>
            Output {field('outputPerMillion')}
          </label>
          <label>
            Reasoning{' '}
            <input type="number" min={0} step={0.001} placeholder="as output" className={`${inputClass} w-24`} value={editing.reasoningPerMillion ?? ''} onChange={(e) => setEditing({ ...editing, reasoningPerMillion: e.target.value === '' ? null : Number(e.target.value) })} />
          </label>
          <label>
            Effective <input type="date" className={inputClass} value={editing.effectiveDate} onChange={(e) => setEditing({ ...editing, effectiveDate: e.target.value })} />
          </label>
          <button type="button" className={primaryButton} onClick={save}>
            Save price
          </button>
          <button type="button" className="text-slate-600 hover:underline" onClick={() => setEditing(null)}>
            Cancel
          </button>
        </div>
      )}
      <Message message={message} />
    </Card>
  );
}
