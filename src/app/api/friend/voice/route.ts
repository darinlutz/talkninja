import { NextResponse } from 'next/server';
import { aiErrorResponse } from '@/lib/aiErrors';
import { AVATAR_CHARACTERS, characterForScenario } from '@/lib/avatars/characters';
import { elevenLabsApiKey } from '@/lib/elevenLabs';
import { conversationVocabulary, DEFAULT_FRIEND_DIFFICULTY, difficultyInstructions } from '@/lib/friend';
import { createFriendConversation, friendVoiceSessionsUsed } from '@/lib/friendAgent';
import { isFriendScenario } from '@/lib/friendScenarios';
import { friendVoiceMonthlySessions, friendVoiceSupports } from '@/lib/friendVoiceConfig';
import { isLanguage } from '@/lib/languages';
import { checkPracticeAccess } from '@/lib/practiceAccess';
import { aiRateLimit, type AiRateLimit } from '@/lib/rateLimits';
import { isValidTestDifficulty } from '@/lib/readingTest';
import { isAdmin } from '@/lib/roles';

// The Friend tab's voice conversation (src/components/FriendVoiceChat.tsx). Body: { language, scenario,
// difficulty }, each one of a fixed set, so nothing needs a size cap. Answers { token, variables }: a single-use
// ElevenLabs token the browser connects with, and the conversation's scene, difficulty and vocabulary. The audio and
// the transcript never come here.
const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function POST(request: Request) {
  // Paid subscribers and Admins only (see practiceAccess.ts)
  const access = await checkPracticeAccess();
  if (access.denied) return access.denied;

  // Set just before the paid call; refunded if it fails, so failures don't count
  let limit: AiRateLimit | null = null;
  try {
    const body = (await request.json().catch(() => null)) ?? {};
    const { language, scenario } = body;
    if (!isLanguage(language) || !isFriendScenario(scenario)) {
      return NextResponse.json({ error: 'Choose a language and a kind of chat' }, { status: 400 });
    }
    if (!friendVoiceSupports(language)) {
      return NextResponse.json({ error: `Voice conversations aren't available in ${language} yet. You can still type.` }, { status: 400 });
    }
    if (!elevenLabsApiKey()) {
      return NextResponse.json({ error: 'Voice conversations aren\'t set up yet. You can still type.' }, { status: 503 });
    }
    // The voice of the character who plays this kind of chat (docs/ai-avatars.md)
    const { gender } = AVATAR_CHARACTERS[characterForScenario(scenario)];
    const requested = Number(body.difficulty);
    const difficulty = isValidTestDifficulty(requested) ? requested : DEFAULT_FRIEND_DIFFICULTY;

    if (!isAdmin(access.user.role)) {
      const allowed = friendVoiceMonthlySessions(process.env);
      if ((await friendVoiceSessionsUsed(access.user.id)) >= allowed) {
        return NextResponse.json(
          { error: `You've used your ${allowed} voice conversations for the last 30 days. You can still type.` },
          { status: 403 }
        );
      }
    }

    limit = await aiRateLimit(request, 'friendVoice', access.user);
    if (limit.response) return limit.response;

    const [token, vocabulary] = await Promise.all([
      limit.track(() => createFriendConversation(language, gender)),
      // The scene works without the learner's sheet
      conversationVocabulary(language).catch(() => ''),
    ]);
    return NextResponse.json(
      { token, variables: { scenario, difficulty: difficultyInstructions(difficulty), vocabulary: vocabulary || '(none)' } },
      { headers: NO_STORE }
    );
  } catch (error) {
    await limit?.refund();
    console.error('Friend voice error:', error instanceof Error ? error.message : error);
    return aiErrorResponse(error, 'Voice conversations are unavailable right now. You can still type.');
  }
}
