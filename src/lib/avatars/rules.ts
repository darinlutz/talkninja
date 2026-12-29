// Live characters' settings, costs and limits (docs/ai-avatars.md), ported from RacingCoach. Pure, so the Admin page,
// the routes and the Node tests share one reading of them. Saved whole in "SiteSettings" (key ai_avatars, store.ts);
// anything missing or invalid takes its default.
import { AVATAR_CHARACTER_KEYS, type AvatarCharacter } from './characters';

export const AVATAR_ELIGIBILITY = ['subscribers', 'admins'] as const;
export type AvatarEligibility = (typeof AVATAR_ELIGIBILITY)[number];

export type AvatarSettings = {
  // The Runway provider as a whole
  enabled: boolean;
  characters: Record<AvatarCharacter, boolean>;
  // Whether visual conversations are on for a learner who never touched their own switch
  defaultOn: boolean;
  // Subscribers (and Admins), or Admins only
  eligibility: AvatarEligibility;
  // Sessions running at once, for the whole site. Runway has its own limit per account
  maxConcurrent: number;
  maxSessionMinutes: number;
  // No conversation for this long ends the character (the voice conversation has its own limit)
  idleSeconds: number;
  // The day's paid AI spending that warns the owner, and that stops new characters. null: SPEND_ALERT_DAILY_USD and
  // SPEND_CEILING_DAILY_USD (src/lib/spendRules.ts)
  alertDailyUsd: number | null;
  ceilingDailyUsd: number | null;
  // Characters alone, per calendar month (UTC); null is no limit
  monthlyLimitUsd: number | null;
  // Runway's price for gwm1_avatars, from docs.dev.runwayml.com/guides/pricing: an Admin edits it when Runway changes it
  price: { startCredits: number; intervalCredits: number; intervalSeconds: number; usdPerCredit: number };
};

export const DEFAULT_AVATAR_SETTINGS: AvatarSettings = {
  enabled: true,
  characters: { young_lady: true, older_man: true },
  defaultOn: true,
  eligibility: 'subscribers',
  maxConcurrent: 3,
  maxSessionMinutes: 10,
  idleSeconds: 90,
  alertDailyUsd: null,
  ceilingDailyUsd: null,
  monthlyLimitUsd: null,
  price: { startCredits: 2, intervalCredits: 2, intervalSeconds: 6, usdPerCredit: 0.01 },
};

// Runway takes 10 to 1800 seconds
export const AVATAR_LIMITS = {
  maxConcurrent: { min: 1, max: 100, whole: true },
  maxSessionMinutes: { min: 1, max: 30, whole: true },
  idleSeconds: { min: 30, max: 600, whole: true },
  usd: { min: 0, max: 100_000, whole: false },
  startCredits: { min: 0, max: 1000, whole: false },
  intervalCredits: { min: 0, max: 1000, whole: false },
  intervalSeconds: { min: 1, max: 3600, whole: true },
  usdPerCredit: { min: 0, max: 10, whole: false },
} as const;

export const AVATAR_NUMBERS = ['maxConcurrent', 'maxSessionMinutes', 'idleSeconds'] as const;
export const AVATAR_BUDGETS = ['alertDailyUsd', 'ceilingDailyUsd', 'monthlyLimitUsd'] as const;
export const AVATAR_PRICES = ['startCredits', 'intervalCredits', 'intervalSeconds', 'usdPerCredit'] as const;

// The shortest session worth starting: less budget than this left refuses it
export const MIN_SESSION_SECONDS = 60;
// A browser quiet for this long has gone; the sweep ends its session at Runway (heartbeats come every 15 s)
export const STALE_SECONDS = 50;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
type Range = { min: number; max: number; whole: boolean };
const inRange = (v: unknown, r: Range): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= r.min && v <= r.max && (!r.whole || Number.isInteger(v));

export function parseAvatarSettings(value: unknown): AvatarSettings {
  const raw = isObject(value) ? value : {};
  const d = DEFAULT_AVATAR_SETTINGS;
  const characters = isObject(raw.characters) ? raw.characters : {};
  const price = isObject(raw.price) ? raw.price : {};
  const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);
  const num = (v: unknown, fallback: number, r: Range) => (inRange(v, r) ? v : fallback);
  const usd = (v: unknown, fallback: number | null) => (v === null ? null : inRange(v, AVATAR_LIMITS.usd) ? v : fallback);
  return {
    enabled: bool(raw.enabled, d.enabled),
    characters: Object.fromEntries(AVATAR_CHARACTER_KEYS.map((c) => [c, bool(characters[c], d.characters[c])])) as Record<AvatarCharacter, boolean>,
    defaultOn: bool(raw.defaultOn, d.defaultOn),
    eligibility: AVATAR_ELIGIBILITY.find((e) => e === raw.eligibility) ?? d.eligibility,
    maxConcurrent: num(raw.maxConcurrent, d.maxConcurrent, AVATAR_LIMITS.maxConcurrent),
    maxSessionMinutes: num(raw.maxSessionMinutes, d.maxSessionMinutes, AVATAR_LIMITS.maxSessionMinutes),
    idleSeconds: num(raw.idleSeconds, d.idleSeconds, AVATAR_LIMITS.idleSeconds),
    alertDailyUsd: usd(raw.alertDailyUsd, d.alertDailyUsd),
    ceilingDailyUsd: usd(raw.ceilingDailyUsd, d.ceilingDailyUsd),
    monthlyLimitUsd: usd(raw.monthlyLimitUsd, d.monthlyLimitUsd),
    price: Object.fromEntries(AVATAR_PRICES.map((k) => [k, num(price[k], d.price[k], AVATAR_LIMITS[k])])) as AvatarSettings['price'],
  };
}

// The fields an Admin typed that can't be saved as they are, so a slip isn't silently replaced by a default
export function avatarSettingsProblems(value: unknown): string[] {
  if (!isObject(value)) return ['settings'];
  const problems: string[] = [];
  for (const k of ['enabled', 'defaultOn'] as const) if (typeof value[k] !== 'boolean') problems.push(k);
  if (!AVATAR_ELIGIBILITY.some((e) => e === value.eligibility)) problems.push('eligibility');
  for (const k of AVATAR_NUMBERS) if (!inRange(value[k], AVATAR_LIMITS[k])) problems.push(k);
  for (const k of AVATAR_BUDGETS) if (value[k] !== null && !inRange(value[k], AVATAR_LIMITS.usd)) problems.push(k);
  if (inRange(value.alertDailyUsd, AVATAR_LIMITS.usd) && inRange(value.ceilingDailyUsd, AVATAR_LIMITS.usd) && value.alertDailyUsd > value.ceilingDailyUsd) {
    problems.push('alertDailyUsd');
  }
  const characters = isObject(value.characters) ? value.characters : {};
  for (const c of AVATAR_CHARACTER_KEYS) if (typeof characters[c] !== 'boolean') problems.push(`characters.${c}`);
  const price = isObject(value.price) ? value.price : {};
  for (const k of AVATAR_PRICES) if (!inRange(price[k], AVATAR_LIMITS[k])) problems.push(`price.${k}`);
  return problems;
}

// What a session of this many live seconds costs. An estimate: Runway gives no cost per session. RacingCoach checked
// it against the account's credit balance on 2026-12-29
export function avatarCredits(seconds: number, price: AvatarSettings['price']): number {
  return price.startCredits + Math.floor(Math.max(0, seconds) / price.intervalSeconds) * price.intervalCredits;
}
export const avatarCostUsd = (seconds: number, price: AvatarSettings['price']): number => avatarCredits(seconds, price) * price.usdPerCredit;

// How many whole seconds this much money buys (Infinity when time costs nothing)
export function secondsFor(usd: number, price: AvatarSettings['price']): number {
  const left = usd - price.startCredits * price.usdPerCredit;
  if (left < 0) return 0;
  const perInterval = price.intervalCredits * price.usdPerCredit;
  return perInterval > 0 ? Math.floor(left / perInterval + 1e-9) * price.intervalSeconds : Infinity;
}

export type AvatarRefusal = 'off' | 'notConfigured' | 'notIncluded' | 'busy' | 'budget';

// Whether this user may have this character at all, before counting sessions or money. The route has already checked
// that they're a subscriber or an Admin
export function avatarAccess(
  user: { role: string },
  character: AvatarCharacter,
  settings: AvatarSettings,
  configured: boolean
): Extract<AvatarRefusal, 'off' | 'notConfigured' | 'notIncluded'> | null {
  if (!settings.enabled || !settings.characters[character]) return 'off';
  if (!configured) return 'notConfigured';
  return settings.eligibility === 'subscribers' || user.role === 'Admin' ? null : 'notIncluded';
}

// What the site has running and has spent. Running sessions are counted at the most they can still cost, so several
// started together can't pass a limit between them. otherDayUsd is today's other paid AI (src/lib/spendMonitor.ts)
export type AvatarCommitted = { open: number; dayUsd: number; monthUsd: number; otherDayUsd: number };

// The longest this session may run, or why it can't start
export function avatarAllowance(settings: AvatarSettings, ceilingUsd: number, now: AvatarCommitted): { seconds: number } | { refusal: 'busy' | 'budget' } {
  const left = Math.min(
    ceilingUsd - now.otherDayUsd - now.dayUsd,
    settings.monthlyLimitUsd === null ? Infinity : settings.monthlyLimitUsd - now.monthUsd
  );
  const seconds = left <= 0 ? 0 : Math.min(settings.maxSessionMinutes * 60, secondsFor(left, settings.price));
  if (seconds < MIN_SESSION_SECONDS) return { refusal: 'budget' };
  return now.open >= settings.maxConcurrent ? { refusal: 'busy' } : { seconds: Math.floor(seconds) };
}
