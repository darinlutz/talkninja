import { NextResponse } from 'next/server';
import { AiServicesStoppedError } from '@/lib/aiKillSwitch';
import { characterForScenario } from '@/lib/avatars/characters';
import { providerError } from '@/lib/avatars/provider';
import type { AvatarRefusal } from '@/lib/avatars/rules';
import { accessTo, startAvatar } from '@/lib/avatars/store';
import { isFriendScenario } from '@/lib/friendScenarios';
import { isLanguage } from '@/lib/languages';
import { checkPracticeAccess } from '@/lib/practiceAccess';
import { aiRateLimit, type AiRateLimit } from '@/lib/rateLimits';
import { checkSpendSoon } from '@/lib/spendMonitor';

// POST /api/avatars/session { scenario, language }: starts the Runway character that plays this kind of chat
// (docs/ai-avatars.md) and answers what the browser needs to join its private room: a five-minute token for that room
// only. The character is chosen here; the request can't name one. A refusal answers { reason }, and the conversation
// carries on by voice.
export const maxDuration = 30;

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const STATUS: Record<AvatarRefusal, number> = { off: 503, notConfigured: 503, notIncluded: 403, busy: 503, budget: 503 };
// Not 429, which would open the Rate Limit dialog: these aren't the learner's own limits
const refuse = (reason: AvatarRefusal | 'provider') =>
  NextResponse.json({ reason }, { status: reason === 'provider' ? 502 : STATUS[reason], headers: NO_STORE });

export async function POST(request: Request) {
  // Paid subscribers and Admins only (see practiceAccess.ts)
  const access = await checkPracticeAccess();
  if (access.denied) return access.denied;

  // Set just before the paid call; refunded if it fails, so failures don't count
  let limit: AiRateLimit | null = null;
  try {
    const { scenario, language } = (await request.json().catch(() => null)) ?? {};
    if (!isFriendScenario(scenario) || !isLanguage(language)) {
      return NextResponse.json({ error: 'Choose a language and a kind of chat' }, { status: 400 });
    }
    const refusal = await accessTo(access.user, characterForScenario(scenario));
    if (refusal) return refuse(refusal);

    limit = await aiRateLimit(request, 'liveCharacter', access.user);
    if (limit.response) return limit.response;
    const started = await limit.track(() => startAvatar(access.user, { scenario, language }));
    checkSpendSoon();
    if ('refusal' in started) {
      await limit.refund();
      return refuse(started.refusal);
    }
    return NextResponse.json(started, { headers: NO_STORE });
  } catch (error) {
    await limit?.refund();
    if (error instanceof AiServicesStoppedError) return refuse('off');
    // A short code and message without keys or tokens
    const failure = providerError(error);
    console.error('Live character start error:', failure.code, failure.message);
    return refuse('provider');
  }
}
