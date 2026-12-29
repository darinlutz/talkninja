import { notifyAdminAlert } from './adminNotification';
import { readBudgetStatus } from './aiGateway/logging';
import { ensureAvatarSchema } from './avatars/schema';
import { avatarSpendTodayUsd, getAvatarSettings } from './avatars/store';
import { query } from './db';
import { spendLimits, spendReached, type SpendEventKind, type SpendLimits } from './spendRules';

// Watches today's (UTC) paid AI spending (spendRules.ts): records and emails the owner once a day when it reaches the
// alert, and once when it reaches the ceiling, at which live characters stop until the next day (store.ts enforces
// that on every start and heartbeat). Checked as characters start, run and end, and every 5 minutes on the live site.

export type SpendToday = { aiUsd: number; avatarsUsd: number; totalUsd: number; limits: SpendLimits };

export async function currentSpendLimits(): Promise<SpendLimits> {
  return spendLimits(process.env, await getAvatarSettings());
}

// Today's cloud AI, from the AI Gateway's records
export const otherSpendTodayUsd = async (): Promise<number> => (await readBudgetStatus()).dayCost;

export async function readSpendToday(): Promise<SpendToday> {
  const [aiUsd, avatarsUsd, limits] = await Promise.all([otherSpendTodayUsd(), avatarSpendTodayUsd(), currentSpendLimits()]);
  return { aiUsd, avatarsUsd, totalUsd: aiUsd + avatarsUsd, limits };
}

const usd = (n: number) => `$${n.toFixed(2)}`;

const MESSAGES: Record<SpendEventKind, (s: SpendToday) => { subject: string; text: string }> = {
  alert: (s) => ({
    subject: `paid AI passed ${usd(s.limits.alertUsd)} today`,
    text: `At ${usd(s.limits.ceilingUsd)} live characters stop for the rest of the day (UTC); conversations carry on by voice.`,
  }),
  ceiling: (s) => ({
    subject: `live characters stopped at ${usd(s.totalUsd)} today`,
    text: `The ${usd(s.limits.ceilingUsd)} daily ceiling was reached, so no live character starts until midnight UTC. Conversations carry on by voice.`,
  }),
};

export async function checkSpend(): Promise<SpendToday> {
  await ensureAvatarSchema();
  const spend = await readSpendToday();
  for (const kind of spendReached(spend.totalUsd, spend.limits)) {
    // The primary key makes this once a day, however many servers and requests get here together
    const [first] = await query(
      `INSERT INTO "SpendEvents" (day, kind, spent_usd, limit_usd) VALUES ((now() AT TIME ZONE 'UTC')::date, $1, $2, $3)
       ON CONFLICT (day, kind) DO NOTHING RETURNING kind`,
      [kind, spend.totalUsd, kind === 'alert' ? spend.limits.alertUsd : spend.limits.ceilingUsd]
    );
    if (!first) continue;
    const { subject, text } = MESSAGES[kind](spend);
    console.warn(`Spending ${kind}: ${usd(spend.totalUsd)} today (UTC)`);
    await notifyAdminAlert(
      subject,
      `Spent today (UTC): ${usd(spend.totalUsd)}: cloud AI ${usd(spend.aiUsd)}, live characters ${usd(spend.avatarsUsd)} (an estimate). ElevenLabs and text to speech aren't counted: see their dashboards.\n\n${text}\n\nAdmin > AI Management > Live Characters.`
    );
  }
  return spend;
}

const shared = globalThis as typeof globalThis & { spendCheck?: { at: number; timer: boolean } };
const s = (shared.spendCheck ??= { at: 0, timer: false });

// For busy paths: at most once a minute per server, in the background
export function checkSpendSoon(): void {
  if (Date.now() - s.at < 60_000) return;
  s.at = Date.now();
  checkSpend().catch((error) => console.error('Spending check failed:', error instanceof Error ? error.message : error));
}

export function startSpendMonitor(): void {
  if (s.timer) return;
  s.timer = true;
  setInterval(checkSpendSoon, 5 * 60_000).unref();
}
