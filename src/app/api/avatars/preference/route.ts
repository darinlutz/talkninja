import { NextResponse } from 'next/server';
import { avatarOffer, setAvatarPreference } from '@/lib/avatars/store';
import { checkPracticeAccess } from '@/lib/practiceAccess';

// The learner's Enable Visual Conversations switch (docs/ai-avatars.md), saved with their account. GET also says which
// characters have live video for them; nothing here starts one.
const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET() {
  const access = await checkPracticeAccess();
  if (access.denied) return access.denied;
  try {
    return NextResponse.json(await avatarOffer(access.user), { headers: NO_STORE });
  } catch (error) {
    console.error('Live character preference error:', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Failed to read your settings' }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  const access = await checkPracticeAccess();
  if (access.denied) return access.denied;
  const body = await request.json().catch(() => null);
  if (typeof body?.enabled !== 'boolean') return NextResponse.json({ error: 'Choose on or off' }, { status: 400 });
  try {
    await setAvatarPreference(access.user.id, body.enabled);
    return NextResponse.json({ enabled: body.enabled });
  } catch (error) {
    console.error('Live character preference error:', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Failed to save your choice' }, { status: 500 });
  }
}
