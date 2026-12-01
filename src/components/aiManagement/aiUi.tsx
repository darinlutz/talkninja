'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

// Shared pieces of the Admin page's AI Management tab: cards, KPI tiles, status badges, formatters, the date range
// picker, and small SVG charts. Chart colors follow a validated palette (blue = local, orange = cloud, aqua =
// fallback; red only for failures, always with a label), with a legend for 2+ series, a hover tooltip on every mark,
// and the numbers also in a table, since the orange and aqua sit below 3:1 contrast on white.

export const COLORS = { local: '#257de0', cloud: '#f47230', fallback: '#00b894', failed: '#dc3c3d', grid: '#e2e8f0', axis: '#64748b' };

export const usd = (v: number | null | undefined, digits?: number) => {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const d = digits ?? (Math.abs(v) < 0.01 && v !== 0 ? 4 : 2);
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`;
};
export const num = (v: number | null | undefined) => (v === null || v === undefined ? '—' : v.toLocaleString('en-US'));
export const ms = (v: number | null | undefined) => (v === null || v === undefined ? '—' : v >= 10_000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v).toLocaleString('en-US')} ms`);
export const pct = (part: number, whole: number) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : '—');
export const ago = (iso: string | null | undefined, now = Date.now()) => {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86_400)}d ago`;
};
export const duration = (msValue: number) => {
  const s = Math.floor(msValue / 1000);
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};
export const bytes = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${(v / 1024 ** 3).toFixed(1)} GB`);

export const inputClass =
  'px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-dark-blue text-sm focus:outline-none focus:border-powder-600 focus:ring-1 focus:ring-powder-500 disabled:opacity-60';
export const primaryButton =
  'px-4 py-2 rounded-lg font-semibold text-sm text-white bg-gradient-to-r from-powder-500 to-powder-600 hover:from-powder-600 hover:to-powder-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
export const secondaryButton =
  'px-3 py-2 rounded-lg font-medium text-sm text-dark-blue bg-white border border-slate-300 hover:border-powder-500 hover:text-powder-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed';

export function Card({ title, subtitle, actions, children, className = '' }: { title?: string; subtitle?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`bg-white rounded-xl border border-slate-200 p-5 ${className}`}>
      {(title || actions) && (
        <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
          <div>
            {title && <h3 className="text-lg font-semibold text-dark-blue">{title}</h3>}
            {subtitle && <p className="text-sm text-slate-500 mt-0.5">{subtitle}</p>}
          </div>
          {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function Kpi({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: ReactNode; tone?: 'good' | 'bad' | 'warn' }) {
  const toneClass = tone === 'good' ? 'text-green-700' : tone === 'bad' ? 'text-red-700' : tone === 'warn' ? 'text-amber-700' : 'text-dark-blue';
  return (
    <div className="bg-white rounded-xl border border-slate-200 px-4 py-3">
      <div className="text-xs font-medium text-slate-500">{label}</div>
      <div className={`text-2xl font-bold mt-1 tabular-nums ${toneClass}`}>{value}</div>
      {hint && <div className="text-xs text-slate-500 mt-0.5">{hint}</div>}
    </div>
  );
}

const STATUS_STYLES: Record<string, { dot: string; text: string; label: string }> = {
  online: { dot: 'bg-green-500', text: 'text-green-700 bg-green-50 border-green-200', label: 'Online' },
  busy: { dot: 'bg-amber-500', text: 'text-amber-800 bg-amber-50 border-amber-200', label: 'Busy' },
  degraded: { dot: 'bg-orange-500', text: 'text-orange-800 bg-orange-50 border-orange-200', label: 'Degraded' },
  offline: { dot: 'bg-red-500', text: 'text-red-700 bg-red-50 border-red-200', label: 'Offline' },
  disabled: { dot: 'bg-slate-400', text: 'text-slate-600 bg-slate-50 border-slate-200', label: 'Disabled' },
  completed: { dot: 'bg-green-500', text: 'text-green-700 bg-green-50 border-green-200', label: 'Completed' },
  failed: { dot: 'bg-red-500', text: 'text-red-700 bg-red-50 border-red-200', label: 'Failed' },
  refused: { dot: 'bg-amber-500', text: 'text-amber-800 bg-amber-50 border-amber-200', label: 'Refused' },
  canceled: { dot: 'bg-slate-400', text: 'text-slate-600 bg-slate-50 border-slate-200', label: 'Canceled' },
  interrupted: { dot: 'bg-orange-500', text: 'text-orange-800 bg-orange-50 border-orange-200', label: 'Interrupted' },
  running: { dot: 'bg-powder-500', text: 'text-powder-700 bg-powder-50 border-powder-200', label: 'Running' },
  timedOut: { dot: 'bg-red-500', text: 'text-red-700 bg-red-50 border-red-200', label: 'Timed out' },
  closed: { dot: 'bg-green-500', text: 'text-green-700 bg-green-50 border-green-200', label: 'Closed' },
  open: { dot: 'bg-red-500', text: 'text-red-700 bg-red-50 border-red-200', label: 'Open' },
  halfOpen: { dot: 'bg-amber-500', text: 'text-amber-800 bg-amber-50 border-amber-200', label: 'Half-open (testing)' },
};

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  const s = STATUS_STYLES[status] ?? STATUS_STYLES.disabled;
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-xs font-medium whitespace-nowrap ${s.text}`}>
      <span className={`w-2 h-2 rounded-full ${s.dot}`} aria-hidden />
      {label ?? s.label}
    </span>
  );
}

export function LocationBadge({ location }: { location: string | null }) {
  if (!location) return <span className="text-slate-400">—</span>;
  const local = location === 'local';
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${local ? 'text-[#1b64be]' : 'text-[#b4501c]'}`}>
      <span className="w-2 h-2 rounded-sm" style={{ background: local ? COLORS.local : COLORS.cloud }} aria-hidden />
      {local ? 'Local' : 'Cloud'}
    </span>
  );
}

export function Message({ message }: { message: { ok: boolean; text: string } | null }) {
  if (!message) return null;
  return (
    <p role="status" className={`mt-3 p-3 rounded-lg text-sm ${message.ok ? 'bg-green-50 border border-green-200 text-green-700' : 'bg-red-50 border border-red-200 text-red-700'}`}>
      {message.text}
    </p>
  );
}

// ---- Data loading ----

export function useJson<T>(url: string | null, refreshMs?: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!url) return;
    const id = ++seq.current;
    setLoading(true);
    try {
      const response = await fetch(url, { cache: 'no-store' });
      const body = await response.json().catch(() => ({}));
      if (id !== seq.current) return;
      if (!response.ok) setError(body.error ?? `HTTP ${response.status}`);
      else {
        setData(body as T);
        setError(null);
      }
    } catch {
      if (id === seq.current) setError('Couldn’t reach the server');
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [url]);
  useEffect(() => {
    // Loaded from a timer callback, not the effect body itself
    const first = setTimeout(() => void load(), 0);
    const timer = refreshMs
      ? setInterval(() => {
          if (document.visibilityState === 'visible') void load();
        }, refreshMs)
      : null;
    return () => {
      clearTimeout(first);
      if (timer) clearInterval(timer);
    };
  }, [load, refreshMs]);
  return { data, error, loading, reload: load, setData };
}

export async function sendJson<T = Record<string, unknown>>(url: string, method: string, body?: unknown): Promise<{ ok: boolean; data: T & { error?: string } }> {
  try {
    const response = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, data };
  } catch {
    return { ok: false, data: { error: 'Couldn’t reach the server' } as T & { error?: string } };
  }
}

// ---- Date range ----

export type RangeValue = { range: 'today' | '7d' | '30d' | 'custom'; from: string; to: string };
export const rangeQuery = (r: RangeValue) => `range=${r.range}${r.range === 'custom' ? `&from=${r.from}&to=${r.to}` : ''}`;
export const defaultRange = (): RangeValue => {
  const to = new Date().toISOString().slice(0, 10);
  return { range: '7d', from: new Date(Date.now() - 6 * 86_400_000).toISOString().slice(0, 10), to };
};

export function RangePicker({ value, onChange }: { value: RangeValue; onChange: (v: RangeValue) => void }) {
  const options: [RangeValue['range'], string][] = [
    ['today', 'Today'],
    ['7d', 'Last 7 days'],
    ['30d', 'Last 30 days'],
    ['custom', 'Custom'],
  ];
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="inline-flex rounded-lg border border-slate-300 bg-white p-0.5" role="group" aria-label="Date range">
        {options.map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => onChange({ ...value, range: key })}
            aria-pressed={value.range === key}
            className={`px-3 py-1.5 text-sm rounded-md transition-colors ${value.range === key ? 'bg-powder-600 text-white font-semibold' : 'text-slate-600 hover:text-dark-blue'}`}
          >
            {label}
          </button>
        ))}
      </div>
      {value.range === 'custom' && (
        <div className="flex items-center gap-1.5 text-sm text-slate-600">
          <input type="date" aria-label="From" className={inputClass} value={value.from} max={value.to} onChange={(e) => onChange({ ...value, from: e.target.value })} />
          <span>to</span>
          <input type="date" aria-label="To" className={inputClass} value={value.to} min={value.from} onChange={(e) => onChange({ ...value, to: e.target.value })} />
        </div>
      )}
    </div>
  );
}

// ---- Charts ----

export type Series = { key: string; label: string; color: string };

export function Legend({ series }: { series: Series[] }) {
  if (series.length < 2) return null;
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600 mb-2">
      {series.map((s) => (
        <span key={s.key} className="inline-flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-sm" style={{ background: s.color }} aria-hidden />
          {s.label}
        </span>
      ))}
    </div>
  );
}

function niceMax(value: number) {
  if (value <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(value));
  const n = value / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

const shortDay = (day: string) => {
  const d = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? day : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
};

type Tip = { x: number; y: number; title: string; rows: { label: string; value: string; color?: string }[] } | null;

function Tooltip({ tip }: { tip: Tip }) {
  if (!tip) return null;
  return (
    <div
      className="pointer-events-none absolute z-10 rounded-lg bg-white border border-slate-200 shadow-lg px-3 py-2 text-xs min-w-[9rem]"
      style={{ left: tip.x, top: tip.y, transform: 'translate(-50%, calc(-100% - 8px))' }}
    >
      <div className="font-semibold text-dark-blue mb-1">{tip.title}</div>
      {tip.rows.map((r) => (
        <div key={r.label} className="flex items-center justify-between gap-3 text-slate-600">
          <span className="inline-flex items-center gap-1.5">
            {r.color && <span className="w-2 h-2 rounded-sm" style={{ background: r.color }} />}
            {r.label}
          </span>
          <span className="font-medium text-dark-blue tabular-nums">{r.value}</span>
        </div>
      ))}
    </div>
  );
}

const H = 180;
const PAD = { top: 10, right: 8, bottom: 24, left: 44 };

// Stacked columns over days (requests by location, fallbacks...). One baseline, 2px surface gaps, 4px rounded top.
export function StackedColumns({ data, series, format = num, xLabel = shortDay }: { data: ({ label: string } & Record<string, number | string>)[]; series: Series[]; format?: (v: number) => string; xLabel?: (l: string) => string }) {
  const [tip, setTip] = useState<Tip>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth || 600));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const totals = data.map((d) => series.reduce((sum, s) => sum + Number(d[s.key] ?? 0), 0));
  const max = niceMax(Math.max(0, ...totals));
  const innerW = width - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const band = data.length ? innerW / data.length : innerW;
  const barW = Math.max(2, Math.min(24, band * 0.7));
  const y = (v: number) => PAD.top + innerH - (v / max) * innerH;
  const every = Math.max(1, Math.ceil(data.length / Math.max(1, Math.floor(innerW / 56))));
  return (
    <div>
      <Legend series={series} />
      <div ref={wrap} className="relative" onMouseLeave={() => setTip(null)}>
        <svg width="100%" height={H} role="img" aria-label="Column chart">
          {[0, 0.5, 1].map((t) => (
            <g key={t}>
              <line x1={PAD.left} x2={width - PAD.right} y1={y(max * t)} y2={y(max * t)} stroke={COLORS.grid} strokeWidth={1} />
              <text x={PAD.left - 6} y={y(max * t) + 4} textAnchor="end" fontSize={10} fill={COLORS.axis}>
                {format(max * t)}
              </text>
            </g>
          ))}
          {data.map((d, i) => {
            const x = PAD.left + band * i + (band - barW) / 2;
            let acc = 0;
            const segments = series
              .map((s) => ({ s, v: Number(d[s.key] ?? 0) }))
              .filter((seg) => seg.v > 0);
            return (
              <g key={d.label}>
                {segments.map((seg, j) => {
                  const top = y(acc + seg.v);
                  const bottom = y(acc);
                  acc += seg.v;
                  const h = Math.max(0, bottom - top - (j > 0 ? 2 : 0));
                  const isTop = j === segments.length - 1;
                  const r = isTop ? Math.min(4, h, barW / 2) : 0;
                  const path = `M${x},${top + h} V${top + r} Q${x},${top} ${x + r},${top} H${x + barW - r} Q${x + barW},${top} ${x + barW},${top + r} V${top + h} Z`;
                  return <path key={seg.s.key} d={path} fill={seg.s.color} />;
                })}
                <rect
                  x={PAD.left + band * i}
                  y={PAD.top}
                  width={band}
                  height={innerH}
                  fill="transparent"
                  onMouseMove={() =>
                    setTip({
                      x: x + barW / 2,
                      y: Math.max(PAD.top + 30, y(totals[i])),
                      title: xLabel(d.label),
                      rows: series.map((s) => ({ label: s.label, value: format(Number(d[s.key] ?? 0)), color: s.color })),
                    })
                  }
                />
                {i % every === 0 && (
                  <text x={x + barW / 2} y={H - 6} textAnchor="middle" fontSize={10} fill={COLORS.axis}>
                    {xLabel(d.label)}
                  </text>
                )}
              </g>
            );
          })}
          <line x1={PAD.left} x2={width - PAD.right} y1={y(0)} y2={y(0)} stroke="#cbd5e1" strokeWidth={1} />
        </svg>
        <Tooltip tip={tip} />
      </div>
    </div>
  );
}

// Lines over days on one shared axis (never two scales); null values leave gaps. Crosshair tooltip.
export function LineChart({ data, series, format = num }: { data: ({ label: string } & Record<string, number | string | null>)[]; series: Series[]; format?: (v: number) => string }) {
  const [hover, setHover] = useState<number | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth || 600));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const values = data.flatMap((d) => series.map((s) => d[s.key])).filter((v): v is number => typeof v === 'number');
  const max = niceMax(Math.max(0, ...values));
  const innerW = width - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const step = data.length > 1 ? innerW / (data.length - 1) : 0;
  const x = (i: number) => PAD.left + (data.length > 1 ? step * i : innerW / 2);
  const y = (v: number) => PAD.top + innerH - (v / max) * innerH;
  const every = Math.max(1, Math.ceil(data.length / Math.max(1, Math.floor(innerW / 56))));
  const pathFor = (key: string) => {
    let d = '';
    let pen = false;
    data.forEach((p, i) => {
      const v = p[key];
      if (typeof v !== 'number') {
        pen = false;
        return;
      }
      d += `${pen ? 'L' : 'M'}${x(i)},${y(v)} `;
      pen = true;
    });
    return d;
  };
  const tip: Tip =
    hover === null
      ? null
      : {
          x: x(hover),
          y: PAD.top + 30,
          title: shortDay(String(data[hover].label)),
          rows: series.map((s) => ({ label: s.label, value: typeof data[hover][s.key] === 'number' ? format(data[hover][s.key] as number) : '—', color: s.color })),
        };
  return (
    <div>
      <Legend series={series} />
      <div
        ref={wrap}
        className="relative"
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const px = e.clientX - rect.left - PAD.left;
          if (data.length === 0) return;
          setHover(Math.max(0, Math.min(data.length - 1, Math.round(step ? px / step : 0))));
        }}
      >
        <svg width="100%" height={H} role="img" aria-label="Line chart">
          {[0, 0.5, 1].map((t) => (
            <g key={t}>
              <line x1={PAD.left} x2={width - PAD.right} y1={y(max * t)} y2={y(max * t)} stroke={COLORS.grid} strokeWidth={1} />
              <text x={PAD.left - 6} y={y(max * t) + 4} textAnchor="end" fontSize={10} fill={COLORS.axis}>
                {format(max * t)}
              </text>
            </g>
          ))}
          {data.map((d, i) =>
            i % every === 0 ? (
              <text key={d.label} x={x(i)} y={H - 6} textAnchor="middle" fontSize={10} fill={COLORS.axis}>
                {shortDay(String(d.label))}
              </text>
            ) : null
          )}
          {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={PAD.top + innerH} stroke="#94a3b8" strokeWidth={1} />}
          {series.map((s) => (
            <path key={s.key} d={pathFor(s.key)} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          ))}
          {series.map((s) =>
            data.map((d, i) =>
              typeof d[s.key] === 'number' && (hover === i || data.length === 1 || i === data.length - 1) ? (
                <circle key={`${s.key}${i}`} cx={x(i)} cy={y(d[s.key] as number)} r={4} fill={s.color} stroke="#fff" strokeWidth={2} />
              ) : null
            )
          )}
        </svg>
        <Tooltip tip={tip} />
      </div>
    </div>
  );
}

// Horizontal bars for categories (features, models): stacked segments with a 2px gap, value at the bar's end
export function HBars({ data, series, format = num }: { data: { label: string; values: Record<string, number> }[]; series: Series[]; format?: (v: number) => string }) {
  const [tip, setTip] = useState<Tip>(null);
  const max = Math.max(0, ...data.map((d) => series.reduce((sum, s) => sum + (d.values[s.key] ?? 0), 0)));
  if (data.length === 0) return <p className="text-sm text-slate-500">No requests in this period.</p>;
  return (
    <div>
      <Legend series={series} />
      <div className="relative space-y-2" onMouseLeave={() => setTip(null)}>
        {data.map((d) => {
          const total = series.reduce((sum, s) => sum + (d.values[s.key] ?? 0), 0);
          return (
            <div
              key={d.label}
              className="grid grid-cols-[minmax(7rem,14rem)_1fr_auto] items-center gap-3 text-sm"
              onMouseMove={(e) => {
                const host = e.currentTarget.parentElement!.getBoundingClientRect();
                const row = e.currentTarget.getBoundingClientRect();
                setTip({
                  x: e.clientX - host.left,
                  y: row.top - host.top + 4,
                  title: d.label,
                  rows: series.map((s) => ({ label: s.label, value: format(d.values[s.key] ?? 0), color: s.color })),
                });
              }}
            >
              <span className="truncate text-slate-700" title={d.label}>
                {d.label}
              </span>
              <div className="flex h-4 gap-[2px]">
                {series.map((s, j) => {
                  const v = d.values[s.key] ?? 0;
                  if (v <= 0 || max <= 0) return null;
                  const last = series.slice(j + 1).every((n) => (d.values[n.key] ?? 0) <= 0);
                  return <div key={s.key} style={{ width: `${(v / max) * 100}%`, background: s.color, borderRadius: last ? '0 4px 4px 0' : 0 }} />;
                })}
              </div>
              <span className="tabular-nums text-slate-600 text-right min-w-[4rem]">{format(total)}</span>
            </div>
          );
        })}
        <Tooltip tip={tip} />
      </div>
    </div>
  );
}

// The share of local vs cloud as one 100% bar, with both numbers spelled out
export function ShareBar({ local, cloud }: { local: number; cloud: number }) {
  const total = local + cloud;
  return (
    <div>
      <div className="flex h-5 gap-[2px] rounded-md overflow-hidden bg-slate-100" role="img" aria-label={`Local ${pct(local, total)}, cloud ${pct(cloud, total)}`}>
        {local > 0 && <div style={{ width: `${(local / total) * 100}%`, background: COLORS.local }} />}
        {cloud > 0 && <div style={{ width: `${(cloud / total) * 100}%`, background: COLORS.cloud }} />}
      </div>
      <div className="flex justify-between mt-2 text-sm">
        <span className="inline-flex items-center gap-1.5 text-slate-700">
          <span className="w-2.5 h-2.5 rounded-sm" style={{ background: COLORS.local }} />
          Local <strong className="tabular-nums">{num(local)}</strong> <span className="text-slate-500">({pct(local, total)})</span>
        </span>
        <span className="inline-flex items-center gap-1.5 text-slate-700">
          <span className="w-2.5 h-2.5 rounded-sm" style={{ background: COLORS.cloud }} />
          Cloud <strong className="tabular-nums">{num(cloud)}</strong> <span className="text-slate-500">({pct(cloud, total)})</span>
        </span>
      </div>
    </div>
  );
}

export function DataTable({ headers, rows, align }: { headers: string[]; rows: ReactNode[][]; align?: ('left' | 'right')[] }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-slate-200">
      <table className="w-full text-sm">
        <thead className="bg-slate-50">
          <tr className="text-left text-xs font-medium text-slate-500">
            {headers.map((h, i) => (
              <th key={h} className={`px-3 py-2 whitespace-nowrap ${align?.[i] === 'right' ? 'text-right' : ''}`}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={headers.length} className="px-3 py-6 text-center text-slate-500">
                No data for this period.
              </td>
            </tr>
          ) : (
            rows.map((row, r) => (
              <tr key={r} className="border-t border-slate-100">
                {row.map((cell, i) => (
                  <td key={i} className={`px-3 py-2 ${align?.[i] === 'right' ? 'text-right tabular-nums' : ''}`}>
                    {cell}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}

// A chart with a "Show table" toggle (the table view every chart needs)
export function ChartCard({ title, subtitle, chart, table }: { title: string; subtitle?: ReactNode; chart: ReactNode; table: ReactNode }) {
  const [asTable, setAsTable] = useState(false);
  return (
    <Card
      title={title}
      subtitle={subtitle}
      actions={
        <button type="button" className="text-xs text-powder-700 hover:underline" onClick={() => setAsTable((v) => !v)}>
          {asTable ? 'Show chart' : 'Show table'}
        </button>
      }
    >
      {asTable ? table : chart}
    </Card>
  );
}
