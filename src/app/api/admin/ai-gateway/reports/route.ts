import { NextResponse } from 'next/server';
import { adminNotFound, checkAdminAccess } from '@/lib/adminAccess';
import { parseRange, readCosts, readFeatureToday, readOverview } from '@/lib/aiGateway/reports';

// AI Management's Overview, Cost Analysis and Feature Routing statistics:
// GET ?report=overview|costs|features&range=today|7d|30d|custom&from=YYYY-MM-DD&to=YYYY-MM-DD. Admin role only.
export async function GET(request: Request) {
  const access = await checkAdminAccess();
  if (access.denied) return access.denied;
  try {
    const params = new URL(request.url).searchParams;
    const range = parseRange(params.get('range'), params.get('from'), params.get('to'));
    const report = params.get('report');
    const data = report === 'costs' ? await readCosts(range) : report === 'features' ? await readFeatureToday() : await readOverview(range);
    return NextResponse.json(data, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('AI gateway report error:', error);
    return NextResponse.json({ error: 'Couldn’t load the report' }, { status: 500 });
  }
}

export { adminNotFound as POST, adminNotFound as PUT, adminNotFound as PATCH, adminNotFound as DELETE };
