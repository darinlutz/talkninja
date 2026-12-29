import { NextResponse } from 'next/server';
import { adminNotFound, checkAdminAccess } from '@/lib/adminAccess';
import { parseRange } from '@/lib/aiGateway/reports';
import { AVATAR_CHARACTER_KEYS } from '@/lib/avatars/characters';
import { avatarConfiguration, characterId } from '@/lib/avatars/provider';
import { readAvatarReport } from '@/lib/avatars/reports';
import { avatarSettingsProblems } from '@/lib/avatars/rules';
import { getAvatarSettings, setAvatarSettings } from '@/lib/avatars/store';
import { readSpendToday } from '@/lib/spendMonitor';

// AI Management's Live Characters section (docs/ai-avatars.md). GET ?range=today|7d|30d|custom&from=&to=: settings,
// what's configured (never a key), today's spending and usage. PUT { settings }: saves them whole, 400 with the fields
// that are wrong. The connection test is ./test.
const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  const access = await checkAdminAccess();
  if (access.denied) return access.denied;
  try {
    const p = new URL(request.url).searchParams;
    const [settings, report, spend] = await Promise.all([
      getAvatarSettings(),
      readAvatarReport(parseRange(p.get('range'), p.get('from'), p.get('to'))),
      readSpendToday(),
    ]);
    const characters = AVATAR_CHARACTER_KEYS.map((key) => ({ key, id: characterId(key), configured: avatarConfiguration(key) }));
    return NextResponse.json({ settings, report, spend, characters }, { headers: NO_STORE });
  } catch (error) {
    console.error('Live characters admin error:', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Failed to read live characters' }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  const access = await checkAdminAccess();
  if (access.denied) return access.denied;
  const body = await request.json().catch(() => null);
  const problems = avatarSettingsProblems(body?.settings);
  if (problems.length) return NextResponse.json({ error: 'Check the marked fields', problems }, { status: 400 });
  try {
    return NextResponse.json({ settings: await setAvatarSettings(body.settings, access.user.id) }, { headers: NO_STORE });
  } catch (error) {
    console.error('Live characters settings error:', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Failed to save the settings' }, { status: 500 });
  }
}

export { adminNotFound as POST, adminNotFound as PATCH, adminNotFound as DELETE };
