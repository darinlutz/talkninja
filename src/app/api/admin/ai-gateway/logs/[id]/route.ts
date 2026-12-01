import { NextResponse } from 'next/server';
import { adminNotFound, checkAdminAccess } from '@/lib/adminAccess';
import { readLogDetail } from '@/lib/aiGateway/reports';

// One AI request's detail for the Activity Log's panel: the routing decision and every provider attempt (e.g. a
// failed local attempt followed by the cloud call that answered), with the price each was costed at. Admin role only.
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const access = await checkAdminAccess();
  if (access.denied) return access.denied;
  try {
    const detail = await readLogDetail((await params).id);
    if (!detail) return NextResponse.json({ error: 'Request not found' }, { status: 404 });
    return NextResponse.json(detail, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('AI activity detail error:', error);
    return NextResponse.json({ error: 'Couldn’t load the request' }, { status: 500 });
  }
}

export { adminNotFound as POST, adminNotFound as PUT, adminNotFound as PATCH, adminNotFound as DELETE };
