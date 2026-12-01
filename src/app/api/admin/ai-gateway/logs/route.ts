import { NextResponse } from 'next/server';
import { adminNotFound, checkAdminAccess } from '@/lib/adminAccess';
import { exportLogsCsv, LOG_SORTS, parseLogFilters, readLogs, type LogSort } from '@/lib/aiGateway/reports';

// AI Management's Activity Log: GET with filters (from, to, user, feature, language, model, provider, location,
// status, fallback, source, requestId), sort=time|cost|tokens|latency, dir=asc|desc and page; format=csv downloads
// the filtered records (at most 50,000). No prompt or answer is ever stored, so none can be shown. Admin role only.
export async function GET(request: Request) {
  const access = await checkAdminAccess();
  if (access.denied) return access.denied;
  try {
    const params = new URL(request.url).searchParams;
    const filters = parseLogFilters(params);
    const sortParam = params.get('sort') ?? 'time';
    const sort: LogSort = Object.hasOwn(LOG_SORTS, sortParam) ? (sortParam as LogSort) : 'time';
    const descending = params.get('dir') !== 'asc';
    if (params.get('format') === 'csv') {
      const csv = await exportLogsCsv(filters, sort, descending);
      return new NextResponse(csv, {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="talkninja-ai-requests-${new Date().toISOString().slice(0, 10)}.csv"`,
          'Cache-Control': 'no-store',
        },
      });
    }
    const page = Math.max(1, Math.min(10_000, Number(params.get('page')) || 1));
    return NextResponse.json(await readLogs(filters, sort, descending, page), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('AI activity log error:', error);
    return NextResponse.json({ error: 'Couldn’t load the activity log' }, { status: 500 });
  }
}

export { adminNotFound as POST, adminNotFound as PUT, adminNotFound as PATCH, adminNotFound as DELETE };
