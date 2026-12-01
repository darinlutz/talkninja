import { NextResponse } from 'next/server';
import { adminNotFound, checkAdminAccess } from '@/lib/adminAccess';
import { SERVER_ID_PATTERN } from '@/lib/aiGateway/config';
import { validGatewayUrl } from '@/lib/aiGateway/connection';
import { forgetServer } from '@/lib/aiGateway/state';
import { deleteAiServer, saveAiServer } from '@/lib/aiGateway/store';

// AI Management's local servers: POST { id, name, gatewayUrl, enabled } adds or edits one (a Mac also registers itself
// with its first signed heartbeat); DELETE ?id= removes one. Gateway URLs are checked against SSRF
// (validGatewayUrl: https to a public host name in production, LOCAL_AI_ALLOWED_HOSTS when set). Admin role only.
export async function POST(request: Request) {
  const access = await checkAdminAccess();
  if (access.denied) return access.denied;
  try {
    const body = await request.json().catch(() => ({}));
    if (typeof body.id !== 'string' || !SERVER_ID_PATTERN.test(body.id)) {
      return NextResponse.json({ error: 'Server ID: lowercase letters, digits and dashes (as LOCAL_AI_SERVER_ID on the Mac)' }, { status: 400 });
    }
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 60) : body.id;
    let gatewayUrl: string | null = null;
    if (typeof body.gatewayUrl === 'string' && body.gatewayUrl.trim()) {
      gatewayUrl = validGatewayUrl(body.gatewayUrl.trim(), process.env.NODE_ENV === 'production');
      if (!gatewayUrl) return NextResponse.json({ error: 'The gateway URL must be https://<public host name> with no path' }, { status: 400 });
    }
    await saveAiServer({ id: body.id, name, gatewayUrl, enabled: body.enabled !== false }, access.user.id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('AI server save error:', error);
    return NextResponse.json({ error: 'Failed to save the server' }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  const access = await checkAdminAccess();
  if (access.denied) return access.denied;
  try {
    const id = new URL(request.url).searchParams.get('id') ?? '';
    if (!SERVER_ID_PATTERN.test(id) || !(await deleteAiServer(id, access.user.id))) {
      return NextResponse.json({ error: 'Server not found' }, { status: 404 });
    }
    forgetServer(id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('AI server delete error:', error);
    return NextResponse.json({ error: 'Failed to remove the server' }, { status: 500 });
  }
}

export { adminNotFound as GET, adminNotFound as PUT, adminNotFound as PATCH };
