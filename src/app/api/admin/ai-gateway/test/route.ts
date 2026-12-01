import { NextResponse } from 'next/server';
import { adminNotFound, checkAdminAccess } from '@/lib/adminAccess';
import { aiErrorResponse } from '@/lib/aiErrors';
import { LOCAL_MODEL_ID_PATTERN, SERVER_ID_PATTERN } from '@/lib/aiGateway/config';
import { resetCircuitBreaker, testInference, testLocalConnection } from '@/lib/aiGateway/admin';

// AI Management's test buttons: POST { action: connection | refreshModels | localInference | cloudInference |
// resetCircuit, serverId?, model?, prompt? }. Test Cloud Inference is the only one that makes a paid call (the page
// says so); it goes through the gateway, so it's logged, costed and held to the cloud budget and the Emergency AI
// Stop. At most 10 inference tests a minute per Admin. Admin role only; anyone else gets a 404.

const MAX_PROMPT = 500;
const recent = new Map<number, number[]>();
function tooMany(userId: number) {
  const now = Date.now();
  const times = (recent.get(userId) ?? []).filter((t) => now - t < 60_000);
  if (times.length >= 10) return true;
  recent.set(userId, [...times, now]);
  return false;
}

export async function POST(request: Request) {
  const access = await checkAdminAccess();
  if (access.denied) return access.denied;
  try {
    const body = await request.json().catch(() => ({}));
    const serverId = typeof body.serverId === 'string' && SERVER_ID_PATTERN.test(body.serverId) ? body.serverId : null;
    switch (body.action) {
      case 'connection':
      case 'refreshModels':
        if (!serverId) return NextResponse.json({ error: 'Choose a server' }, { status: 400 });
        return NextResponse.json(await testLocalConnection(serverId));
      case 'resetCircuit':
        await resetCircuitBreaker(serverId, access.user.id);
        return NextResponse.json({ ok: true, message: 'Circuit breaker reset: local requests resume at once.' });
      case 'localInference':
      case 'cloudInference': {
        const prompt = typeof body.prompt === 'string' && body.prompt.trim() ? body.prompt.trim() : 'Say hello in Spanish.';
        if (prompt.length > MAX_PROMPT) return NextResponse.json({ error: `The test prompt can be at most ${MAX_PROMPT} characters` }, { status: 400 });
        const model = typeof body.model === 'string' && body.model ? body.model : null;
        if (model && body.action === 'localInference' && !LOCAL_MODEL_ID_PATTERN.test(model)) return NextResponse.json({ error: 'Unknown model' }, { status: 400 });
        if (tooMany(access.user.id)) return NextResponse.json({ error: 'At most 10 inference tests a minute' }, { status: 429 });
        return NextResponse.json(
          await testInference({ target: body.action === 'localInference' ? 'local' : 'cloud', serverId, model, prompt, userId: access.user.id })
        );
      }
      default:
        return NextResponse.json({ error: 'Unknown test' }, { status: 400 });
    }
  } catch (error) {
    console.error('AI gateway test error:', error);
    return aiErrorResponse(error, 'The test failed');
  }
}

export { adminNotFound as GET, adminNotFound as PUT, adminNotFound as PATCH, adminNotFound as DELETE };
