// What a day's paid AI may cost before the owner is warned and before live characters stop (docs/ai-avatars.md),
// ported from RacingCoach. No imports, so the tests run it directly. Days are UTC.
//
// Counted: every cloud AI request at the AI Gateway's recorded cost, and live characters at their estimated cost. Not
// counted, as nothing records their cost per call: text to speech, speech recognition and ElevenLabs conversations.
//
// At the ceiling RacingCoach switches every paid service off until the owner turns it back on. Here only the live
// characters stop, and they come back the next day: conversations carry on by voice, and the AI Gateway has budgets
// of its own for cloud AI.

export const DEFAULT_ALERT_USD = 25;
export const DEFAULT_CEILING_USD = 100;

export type SpendLimits = { alertUsd: number; ceilingUsd: number; problems: string[] };

function amount(name: string, value: string | undefined, fallback: number, problems: string[]): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0) return n;
  problems.push(`${name} must be a number of US dollars, 0 or more; using $${fallback}.`);
  return fallback;
}

// The Admin page's amounts, else the environment's, else the defaults. 0 is a real ceiling: no characters at all. An
// alert above the ceiling could never be sent, so it comes down to it (the ceiling is never raised)
export function spendLimits(
  env: Record<string, string | undefined>,
  saved: { alertDailyUsd: number | null; ceilingDailyUsd: number | null } = { alertDailyUsd: null, ceilingDailyUsd: null }
): SpendLimits {
  const problems: string[] = [];
  const alert = saved.alertDailyUsd ?? amount('SPEND_ALERT_DAILY_USD', env.SPEND_ALERT_DAILY_USD, DEFAULT_ALERT_USD, problems);
  const ceilingUsd = saved.ceilingDailyUsd ?? amount('SPEND_CEILING_DAILY_USD', env.SPEND_CEILING_DAILY_USD, DEFAULT_CEILING_USD, problems);
  if (alert > ceilingUsd) problems.push(`The daily alert ($${alert}) is above the daily ceiling ($${ceilingUsd}); warning at the ceiling instead.`);
  return { alertUsd: Math.min(alert, ceilingUsd), ceilingUsd, problems };
}

export type SpendEventKind = 'alert' | 'ceiling';

// What today's spending has reached; each is recorded and emailed once a day (spendMonitor.ts)
export function spendReached(spentUsd: number, limits: Pick<SpendLimits, 'alertUsd' | 'ceilingUsd'>): SpendEventKind[] {
  return [...(spentUsd >= limits.alertUsd ? (['alert'] as const) : []), ...(spentUsd >= limits.ceilingUsd ? (['ceiling'] as const) : [])];
}
