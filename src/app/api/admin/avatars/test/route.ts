import { NextResponse } from 'next/server';
import { adminNotFound, checkAdminAccess } from '@/lib/adminAccess';
import { isAvatarCharacter } from '@/lib/avatars/characters';
import { providerStatus } from '@/lib/avatars/provider';

// POST /api/admin/avatars/test { character }: asks Runway for the character and the account, and LiveKit for its rooms.
// Read only and free: no session is started.
export async function POST(request: Request) {
  const access = await checkAdminAccess();
  if (access.denied) return access.denied;
  const body = await request.json().catch(() => null);
  if (!isAvatarCharacter(body?.character)) return NextResponse.json({ error: 'Unknown character' }, { status: 400 });
  return NextResponse.json(await providerStatus(body.character), { headers: { 'Cache-Control': 'private, no-store' } });
}

export { adminNotFound as GET, adminNotFound as PUT, adminNotFound as PATCH, adminNotFound as DELETE };
