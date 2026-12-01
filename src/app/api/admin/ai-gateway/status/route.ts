import { NextResponse } from 'next/server';
import { adminNotFound, checkAdminAccess } from '@/lib/adminAccess';
import { readGatewayStatus } from '@/lib/aiGateway/admin';

// AI Management's Local AI Server Monitor, polled every few seconds: each server's live heartbeat, capacity, circuit
// breaker and last error, and whether the connection secrets are set (never their values). Admin role only.
export async function GET() {
  const access = await checkAdminAccess();
  if (access.denied) return access.denied;
  try {
    return NextResponse.json(await readGatewayStatus(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('AI gateway status error:', error);
    return NextResponse.json({ error: 'Couldn’t load the server status' }, { status: 500 });
  }
}

export { adminNotFound as POST, adminNotFound as PUT, adminNotFound as PATCH, adminNotFound as DELETE };
