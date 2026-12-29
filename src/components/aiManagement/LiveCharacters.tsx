'use client';

import Image from 'next/image';
import { useState } from 'react';
import { AVATAR_CHARACTERS, characterForScenario, DEFAULT_CHARACTER, type AvatarCharacter } from '@/lib/avatars/characters';
import type { AvatarBreakdown, AvatarReport } from '@/lib/avatars/reports';
import { AVATAR_BUDGETS, AVATAR_LIMITS, AVATAR_NUMBERS, AVATAR_PRICES, type AvatarSettings } from '@/lib/avatars/rules';
import { FRIEND_SCENARIO_LABELS, FRIEND_SCENARIOS, type FriendScenario } from '@/lib/friendScenarios';
import type { SpendToday } from '@/lib/spendMonitor';
import { ago, Card, DataTable, defaultRange, inputClass, Kpi, Message, ms, num, primaryButton, RangePicker, rangeQuery, secondaryButton, sendJson, StatusBadge, usd, useJson, type RangeValue } from './aiUi';

// AI Management > Live Characters: the Runway characters on the Friend tab (docs/ai-avatars.md). What they cost and how
// they're doing, each character with a free connection test, the settings, and the day's spending limits.

export type LiveCharactersData = {
  settings: AvatarSettings;
  report: AvatarReport;
  spend: SpendToday;
  characters: { key: AvatarCharacter; id: string | null; configured: { runway: boolean; livekit: boolean; character: boolean } }[];
};
type TestResult = { ok: boolean; error: string | null; characterName: string | null; characterStatus: string | null; creditBalance: number | null; accountConcurrency: number | null };

const minutes = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}`;
const scenarioLabel = (s: string) => FRIEND_SCENARIO_LABELS[s as FriendScenario] ?? s;
const characterLabel = (c: string) => AVATAR_CHARACTERS[c as AvatarCharacter]?.name ?? c;
const BREAKDOWN_LABELS: Record<AvatarBreakdown, string> = { character: 'Character', user: 'User', language: 'Language', scenario: 'Conversation type', tier: 'Subscription tier' };

const FIELD_LABELS: Record<string, string> = {
  maxConcurrent: 'Sessions at once',
  maxSessionMinutes: 'Longest session (minutes)',
  idleSeconds: 'End after silence (seconds)',
  alertDailyUsd: 'Daily alert ($)',
  ceilingDailyUsd: 'Daily ceiling ($)',
  monthlyLimitUsd: 'Characters\' monthly limit ($)',
  startCredits: 'Credits to start',
  intervalCredits: 'Credits per interval',
  intervalSeconds: 'Interval (seconds)',
  usdPerCredit: 'US dollars per credit',
};

function CharacterCard({ data, character }: { data: LiveCharactersData; character: LiveCharactersData['characters'][number] }) {
  const [test, setTest] = useState<TestResult | 'running' | null>(null);
  const info = AVATAR_CHARACTERS[character.key];
  const used = data.report.characters[character.key];
  const { configured } = character;
  const ready = configured.runway && configured.livekit && configured.character;
  const on = data.settings.enabled && data.settings.characters[character.key];
  const plays = FRIEND_SCENARIOS.filter((s) => character.key !== DEFAULT_CHARACTER && characterForScenario(s) === character.key).map((s) => FRIEND_SCENARIO_LABELS[s]);
  const run = async () => {
    setTest('running');
    const { ok, data: result } = await sendJson<TestResult>('/api/admin/avatars/test', 'POST', { character: character.key });
    setTest(ok ? result : { ok: false, error: result.error ?? 'The test failed', characterName: null, characterStatus: null, creditBalance: null, accountConcurrency: null });
  };
  return (
    <Card
      title={info.name}
      subtitle={plays.length ? plays.join(', ') : 'Every other conversation type'}
      actions={<StatusBadge status={!ready ? 'offline' : on ? 'online' : 'disabled'} label={!ready ? 'Not configured' : on ? 'On' : 'Off'} />}
    >
      <div className="flex gap-4">
        <Image src={info.portrait} alt="" width={144} height={97} className="w-36 h-24 rounded-lg object-cover shrink-0" />
        <dl className="text-sm text-slate-600 min-w-0 space-y-1">
          <div>Key: <code>{character.key}</code> · {info.gender} voice</div>
          <div className="break-all">ID: <code>{character.id ?? `not set (${info.env})`}</code></div>
          <div>{num(used?.sessions ?? 0)} sessions · {minutes(used?.seconds ?? 0)} min · {usd(used?.usd ?? 0)} est.</div>
          <div>Last used {ago(used?.lastUsed)}</div>
        </dl>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button type="button" onClick={run} disabled={test === 'running'} className={secondaryButton}>{test === 'running' ? 'Testing…' : 'Test connection'}</button>
        <span className="text-xs text-slate-500">Free: starts no session</span>
      </div>
      {test && test !== 'running' && (
        <Message message={{ ok: test.ok, text: test.error ?? `${test.characterName}: ${test.characterStatus}. ${num(test.creditBalance)} credits left, ${num(test.accountConcurrency)} sessions at once on the account.` }} />
      )}
    </Card>
  );
}

function SettingsForm({ data, onSaved }: { data: LiveCharactersData; onSaved: () => void }) {
  const saved = data.settings;
  const [s, setS] = useState(saved);
  // Text as typed; an empty budget means "from the environment" (or no limit)
  const [text, setText] = useState<Record<string, string>>(() =>
    Object.fromEntries([
      ...AVATAR_NUMBERS.map((k) => [k, String(saved[k])]),
      ...AVATAR_BUDGETS.map((k) => [k, saved[k] === null ? '' : String(saved[k])]),
      ...AVATAR_PRICES.map((k) => [k, String(saved.price[k])]),
    ])
  );
  const [problems, setProblems] = useState<string[]>([]);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const number = (k: string) => (text[k].trim() === '' ? NaN : Number(text[k]));
  const save = async () => {
    setSaving(true);
    const settings = {
      ...s,
      ...Object.fromEntries(AVATAR_NUMBERS.map((k) => [k, number(k)])),
      ...Object.fromEntries(AVATAR_BUDGETS.map((k) => [k, text[k].trim() === '' ? null : number(k)])),
      price: Object.fromEntries(AVATAR_PRICES.map((k) => [k, number(k)])),
    };
    // JSON has no NaN: it would arrive as null, which is a real value for a budget
    const notNumbers = [...AVATAR_BUDGETS.filter((k) => text[k].trim() !== '' && Number.isNaN(number(k)))];
    if (notNumbers.length) {
      setProblems(notNumbers);
      setMessage({ ok: false, text: 'Check the marked fields' });
      setSaving(false);
      return;
    }
    const { ok, data: answer } = await sendJson<{ problems?: string[] }>('/api/admin/avatars', 'PUT', { settings });
    setProblems(ok ? [] : (answer.problems ?? []));
    setMessage({ ok, text: ok ? 'Saved. New conversations use it at once.' : (answer.error ?? 'Couldn’t save') });
    setSaving(false);
    if (ok) onSaved();
  };
  const field = (k: string, limits: { min: number; max: number }, placeholder?: string) => {
    const wrong = problems.includes(k) || problems.includes(`price.${k}`);
    return (
      <label key={k} className="block text-sm text-slate-600">
        <span className="block mb-1">{FIELD_LABELS[k]}</span>
        <input
          type="number" step="any" min={limits.min} max={limits.max} value={text[k]} placeholder={placeholder} aria-invalid={wrong}
          onChange={(e) => setText({ ...text, [k]: e.target.value })} className={`${inputClass} w-full ${wrong ? 'border-red-500' : ''}`}
        />
      </label>
    );
  };
  const check = (label: string, checked: boolean, change: (on: boolean) => void) => (
    <label key={label} className="flex items-center gap-2 text-sm text-dark-blue">
      <input type="checkbox" checked={checked} onChange={(e) => change(e.target.checked)} className="w-4 h-4 accent-powder-600" />
      {label}
    </label>
  );
  const { limits } = data.spend;
  return (
    <Card title="Settings" subtitle="Turning Runway or a character off also ends its running sessions; those conversations carry on by voice.">
      <div className="space-y-5">
        <div className="grid sm:grid-cols-2 gap-3">
          {check('Runway live characters', s.enabled, (enabled) => setS({ ...s, enabled }))}
          {check('Visual conversations on for learners who haven’t chosen', s.defaultOn, (defaultOn) => setS({ ...s, defaultOn }))}
          {data.characters.map((c) => check(`${AVATAR_CHARACTERS[c.key].name} available`, s.characters[c.key], (on) => setS({ ...s, characters: { ...s.characters, [c.key]: on } })))}
          <label className="flex items-center gap-2 text-sm text-dark-blue">
            Who can use them
            <select value={s.eligibility} onChange={(e) => setS({ ...s, eligibility: e.target.value as AvatarSettings['eligibility'] })} className={inputClass}>
              <option value="subscribers">Subscribers and Admins</option>
              <option value="admins">Admins only</option>
            </select>
          </label>
          <p className="text-sm text-slate-600">Voice-only fallback: always on</p>
        </div>
        <div className="grid sm:grid-cols-3 gap-3">
          {AVATAR_NUMBERS.map((k) => field(k, AVATAR_LIMITS[k]))}
          {field('alertDailyUsd', AVATAR_LIMITS.usd, `${limits.alertUsd} now`)}
          {field('ceilingDailyUsd', AVATAR_LIMITS.usd, `${limits.ceilingUsd} now`)}
          {field('monthlyLimitUsd', AVATAR_LIMITS.usd, 'No limit')}
        </div>
        <p className="text-xs text-slate-500">
          Left empty, the daily amounts come from SPEND_ALERT_DAILY_USD and SPEND_CEILING_DAILY_USD. They count cloud AI and
          live characters together, by UTC day; ElevenLabs and text to speech aren’t counted.
        </p>
        <details>
          <summary className="text-sm font-medium text-dark-blue cursor-pointer">Runway’s price (for estimates)</summary>
          <div className="grid sm:grid-cols-4 gap-3 mt-3">{AVATAR_PRICES.map((k) => field(k, AVATAR_LIMITS[k]))}</div>
        </details>
        <button type="button" onClick={save} disabled={saving} className={primaryButton}>{saving ? 'Saving…' : 'Save settings'}</button>
        <Message message={message} />
      </div>
    </Card>
  );
}

export default function LiveCharacters() {
  const [range, setRange] = useState<RangeValue>(defaultRange);
  const [by, setBy] = useState<AvatarBreakdown>('character');
  const { data, error, reload } = useJson<LiveCharactersData>(`/api/admin/avatars?${rangeQuery(range)}`, 30_000);
  if (!data) return <p className={`text-sm ${error ? 'text-red-700' : 'text-slate-500'}`}>{error ?? 'Loading…'}</p>;
  const { report, spend, settings } = data;
  const left = Math.max(0, spend.limits.ceilingUsd - spend.totalUsd);
  const configured = data.characters.every((c) => c.configured.runway && c.configured.livekit);
  const label = (row: string) => (by === 'character' ? characterLabel(row) : by === 'scenario' ? scenarioLabel(row) : row);
  return (
    <div className="space-y-5">
      {error && <p className="text-sm text-red-700">{error}</p>}
      {spend.limits.problems.map((p) => <p key={p} className="p-3 rounded-lg text-sm bg-amber-50 border border-amber-200 text-amber-900">{p}</p>)}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        <Kpi label="Runway" value={!configured ? 'Not set up' : !settings.enabled ? 'Off' : left > 0 ? 'Available' : 'Over budget'} tone={configured && settings.enabled && left > 0 ? 'good' : 'warn'} hint={configured ? 'Test a character below' : 'Keys missing: see Test connection'} />
        <Kpi label="Active sessions" value={num(report.active)} hint={`of ${settings.maxConcurrent}`} />
        <Kpi label="Sessions today" value={num(report.today.sessions)} hint={`${num(report.month.sessions)} this month`} />
        <Kpi label="Live minutes today" value={minutes(report.today.seconds)} hint={`${minutes(report.month.seconds)} this month`} />
        <Kpi label="Characters today (est.)" value={usd(report.today.usd)} hint={`${usd(report.month.usd)} this month`} />
        <Kpi label="Failed sessions today" value={num(report.today.failed)} tone={report.today.failed ? 'bad' : undefined} hint={`${num(report.today.fallbacks)} fell back to voice`} />
        <Kpi label="All paid AI today" value={usd(spend.totalUsd)} hint={`${usd(spend.aiUsd)} cloud AI, ${usd(spend.avatarsUsd)} characters`} tone={spend.totalUsd >= spend.limits.alertUsd ? 'warn' : undefined} />
        <Kpi label="Daily alert" value={usd(spend.limits.alertUsd)} />
        <Kpi label="Daily ceiling" value={usd(spend.limits.ceilingUsd)} />
        <Kpi label="Left today" value={usd(left)} tone={left > 0 ? undefined : 'bad'} />
        <Kpi label="Time to live video" value={ms(report.avgInitMs)} hint="average, chosen dates" />
        <Kpi label="Time to answer" value={ms(report.avgResponseMs)} hint="average, chosen dates" />
      </div>

      <div className="grid lg:grid-cols-2 gap-5">
        {data.characters.map((c) => <CharacterCard key={c.key} data={data} character={c} />)}
      </div>

      <SettingsForm data={data} onSaved={reload} />

      <Card
        title="Usage"
        subtitle="Costs are estimates from Runway’s price: Runway reports none per session."
        actions={
          <select value={by} onChange={(e) => setBy(e.target.value as AvatarBreakdown)} aria-label="Group by" className={inputClass}>
            {Object.entries(BREAKDOWN_LABELS).map(([k, l]) => <option key={k} value={k}>By {l.toLowerCase()}</option>)}
          </select>
        }
      >
        <div className="mb-4"><RangePicker value={range} onChange={setRange} /></div>
        <DataTable
          headers={[BREAKDOWN_LABELS[by], 'Sessions', 'Minutes', 'Est. cost', 'Failed', 'Voice fallbacks']}
          align={['left', 'right', 'right', 'right', 'right', 'right']}
          rows={report.breakdowns[by].map((r) => [label(r.label), num(r.sessions), minutes(r.seconds), usd(r.usd), num(r.failed), num(r.fallbacks)])}
        />
      </Card>

      <Card title="Recent sessions">
        <DataTable
          headers={['Started', 'User', 'Character', 'Conversation', 'Language', 'Length', 'Status', 'Ended because', 'To live', 'To answer', 'Est. cost']}
          rows={report.recent.map((r) => [
            ago(r.startedAt), r.user, characterLabel(r.character), scenarioLabel(r.scenario), r.language, minutes(r.seconds),
            r.status, r.endReason ?? '—', ms(r.initMs), ms(r.responseMs), usd(r.usd),
          ])}
        />
      </Card>

      <div className="grid lg:grid-cols-2 gap-5">
        <Card title="Recent errors">
          {report.errors.length ? (
            <DataTable headers={['When', 'Character', 'Error']} rows={report.errors.map((e) => [ago(e.at), characterLabel(e.character), e.message ? `${e.code}: ${e.message}` : e.code])} />
          ) : <p className="text-sm text-slate-500">None</p>}
        </Card>
        <Card title="Spending alerts and ceilings">
          {report.spendEvents.length ? (
            <DataTable headers={['Day (UTC)', 'What', 'Spent', 'Limit']} align={['left', 'left', 'right', 'right']} rows={report.spendEvents.map((e) => [e.day, e.kind === 'alert' ? 'Alert' : 'Ceiling: characters stopped', usd(e.spentUsd), usd(e.limitUsd)])} />
          ) : <p className="text-sm text-slate-500">None</p>}
        </Card>
      </div>
    </div>
  );
}
