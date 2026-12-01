'use client';

import { useState } from 'react';
import { AI_FEATURE_LABELS, isAiFeature } from '@/lib/aiModelList';
import type { Overview } from '@/lib/aiGateway/reports';
import { ChartCard, COLORS, DataTable, defaultRange, HBars, Kpi, LineChart, ms, num, pct, RangePicker, rangeQuery, ShareBar, StackedColumns, usd, useJson, type RangeValue } from './aiUi';

// AI Management > Overview: today's and this month's KPIs, and charts for the chosen period (from "AIUsageDaily",
// app requests only; Admin tests are in the Activity Log and Cost Analysis).

const featureLabel = (f: string) => (isAiFeature(f) ? AI_FEATURE_LABELS[f] : f);

export default function AiOverview() {
  const [range, setRange] = useState<RangeValue>(defaultRange);
  const { data, error, loading } = useJson<Overview>(`/api/admin/ai-gateway/reports?report=overview&${rangeQuery(range)}`, 60_000);
  const t = data?.today;
  const m = data?.month;
  const p = data?.period;
  const answeredToday = t ? t.local + t.cloud : 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <RangePicker value={range} onChange={setRange} />
        <span className="text-xs text-slate-500">{loading ? 'Refreshing…' : 'Refreshes every minute'} · Costs avoided are estimates (local and cloud count tokens differently)</span>
      </div>
      {error && <p className="text-sm text-red-700">{error}</p>}

      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        <Kpi label="AI requests today" value={num(t?.requests)} />
        <Kpi label="AI requests this month" value={num(m?.requests)} />
        <Kpi label="Local requests (today)" value={num(t?.local)} hint={`${num(m?.local)} this month`} />
        <Kpi label="Cloud requests (today)" value={num(t?.cloud)} hint={`${num(m?.cloud)} this month`} />
        <Kpi label="Local utilization (today)" value={t ? pct(t.local, answeredToday) : '—'} hint="of answered requests" tone={t && t.local > 0 ? 'good' : undefined} />
        <Kpi label="Cloud fallback rate (today)" value={t ? pct(t.fallbacks, t.requests) : '—'} hint={`${num(t?.fallbacks)} fallbacks`} tone={t && t.requests && t.fallbacks / t.requests > 0.25 ? 'warn' : undefined} />
        <Kpi label="Cloud API cost today" value={usd(t?.costUsd)} />
        <Kpi label="Cloud API cost this month" value={usd(m?.costUsd)} />
        <Kpi label="Cloud cost avoided (month, est.)" value={usd(m?.avoidedUsd)} tone={m && m.avoidedUsd > 0 ? 'good' : undefined} hint="estimate" />
        <Kpi label="Avg local response (today)" value={ms(t?.avgLocalMs)} />
        <Kpi label="Avg cloud response (today)" value={ms(t?.avgCloudMs)} />
        <Kpi label="Failed requests (today)" value={num(t?.failed)} tone={t && t.failed > 0 ? 'bad' : undefined} hint={`${num(m?.failed)} this month`} />
      </div>

      {data && p && (
        <>
          <div className="grid lg:grid-cols-3 gap-5">
            <ChartCard
              title="Local vs cloud"
              subtitle={`Answered requests, ${data.range.from} to ${data.range.to}`}
              chart={<ShareBar local={p.local} cloud={p.cloud} />}
              table={<DataTable headers={['Where', 'Requests', 'Share']} align={['left', 'right', 'right']} rows={[['Local', num(p.local), pct(p.local, p.local + p.cloud)], ['Cloud', num(p.cloud), pct(p.cloud, p.local + p.cloud)]]} />}
            />
            <div className="lg:col-span-2 grid grid-cols-2 md:grid-cols-4 gap-3 content-start">
              <Kpi label="Requests (period)" value={num(p.requests)} />
              <Kpi label="Cloud cost (period)" value={usd(p.costUsd)} />
              <Kpi label="Cost avoided (period, est.)" value={usd(p.avoidedUsd)} tone={p.avoidedUsd > 0 ? 'good' : undefined} />
              <Kpi label="Fallbacks (period)" value={num(p.fallbacks)} hint={pct(p.fallbacks, p.requests)} />
            </div>
          </div>

          <ChartCard
            title="AI requests over time"
            subtitle="Answered locally, answered by the cloud, and failed"
            chart={
              <StackedColumns
                data={data.daily.map((d) => ({ label: d.day, local: d.local, cloud: d.cloud, failed: d.failed }))}
                series={[
                  { key: 'local', label: 'Local', color: COLORS.local },
                  { key: 'cloud', label: 'Cloud', color: COLORS.cloud },
                  { key: 'failed', label: 'Failed', color: COLORS.failed },
                ]}
              />
            }
            table={<DataTable headers={['Day', 'Local', 'Cloud', 'Failed', 'Fallbacks']} align={['left', 'right', 'right', 'right', 'right']} rows={data.daily.map((d) => [d.day, num(d.local), num(d.cloud), num(d.failed), num(d.fallbacks)])} />}
          />

          <div className="grid lg:grid-cols-2 gap-5">
            <ChartCard
              title="Daily cloud cost and estimated savings"
              subtitle="Both in US dollars on one scale"
              chart={
                <LineChart
                  format={(v) => usd(v, v < 1 ? 2 : 0)}
                  data={data.daily.map((d) => ({ label: d.day, cost: d.costUsd, avoided: d.avoidedUsd }))}
                  series={[
                    { key: 'cost', label: 'Cloud API cost', color: COLORS.cloud },
                    { key: 'avoided', label: 'Cost avoided (estimate)', color: COLORS.local },
                  ]}
                />
              }
              table={<DataTable headers={['Day', 'Cloud cost', 'Avoided (est.)']} align={['left', 'right', 'right']} rows={data.daily.map((d) => [d.day, usd(d.costUsd), usd(d.avoidedUsd)])} />}
            />
            <ChartCard
              title="Monthly cloud cost and estimated savings"
              subtitle="The last 12 months"
              chart={
                <StackedColumns
                  format={(v) => usd(v, 0)}
                  xLabel={(l) => l}
                  data={data.monthly.map((x) => ({ label: x.month, cost: x.costUsd }))}
                  series={[{ key: 'cost', label: 'Cloud API cost', color: COLORS.cloud }]}
                />
              }
              table={<DataTable headers={['Month', 'Requests', 'Cloud cost', 'Avoided (est.)']} align={['left', 'right', 'right', 'right']} rows={data.monthly.map((x) => [x.month, num(x.requests), usd(x.costUsd), usd(x.avoidedUsd)])} />}
            />
          </div>

          <div className="grid lg:grid-cols-2 gap-5">
            <ChartCard
              title="Requests by AI feature"
              chart={
                <HBars
                  data={data.byFeature.map((f) => ({ label: featureLabel(f.feature), values: { local: f.local, cloud: f.cloud, failed: f.failed } }))}
                  series={[
                    { key: 'local', label: 'Local', color: COLORS.local },
                    { key: 'cloud', label: 'Cloud', color: COLORS.cloud },
                    { key: 'failed', label: 'Failed', color: COLORS.failed },
                  ]}
                />
              }
              table={<DataTable headers={['Feature', 'Local', 'Cloud', 'Failed', 'Cost']} align={['left', 'right', 'right', 'right', 'right']} rows={data.byFeature.map((f) => [featureLabel(f.feature), num(f.local), num(f.cloud), num(f.failed), usd(f.costUsd)])} />}
            />
            <ChartCard
              title="Requests by model"
              chart={
                <HBars
                  data={data.byModel.map((x) => ({ label: x.model, values: { [x.location === 'local' ? 'local' : 'cloud']: x.requests } }))}
                  series={[
                    { key: 'local', label: 'Local model', color: COLORS.local },
                    { key: 'cloud', label: 'Cloud model', color: COLORS.cloud },
                  ]}
                />
              }
              table={<DataTable headers={['Model', 'Where', 'Requests', 'Cost']} align={['left', 'left', 'right', 'right']} rows={data.byModel.map((x) => [x.model, x.location, num(x.requests), usd(x.costUsd)])} />}
            />
          </div>

          <div className="grid lg:grid-cols-2 gap-5">
            <ChartCard
              title="Response latency"
              subtitle="Average time to a complete answer"
              chart={
                <LineChart
                  format={ms}
                  data={data.daily.map((d) => ({ label: d.day, local: d.avgLocalMs, cloud: d.avgCloudMs }))}
                  series={[
                    { key: 'local', label: 'Local', color: COLORS.local },
                    { key: 'cloud', label: 'Cloud', color: COLORS.cloud },
                  ]}
                />
              }
              table={<DataTable headers={['Day', 'Local', 'Cloud']} align={['left', 'right', 'right']} rows={data.daily.map((d) => [d.day, ms(d.avgLocalMs), ms(d.avgCloudMs)])} />}
            />
            <ChartCard
              title="Fallback frequency"
              subtitle="Requests that would have run locally but went to the cloud"
              chart={<StackedColumns data={data.daily.map((d) => ({ label: d.day, fallbacks: d.fallbacks }))} series={[{ key: 'fallbacks', label: 'Fallbacks', color: COLORS.fallback }]} />}
              table={<DataTable headers={['Day', 'Fallbacks']} align={['left', 'right']} rows={data.daily.map((d) => [d.day, num(d.fallbacks)])} />}
            />
          </div>
        </>
      )}
    </div>
  );
}
