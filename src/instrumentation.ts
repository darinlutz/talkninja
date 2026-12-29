// Runs once when a Next.js server instance starts (Next.js's instrumentation hook). Starts the retention job's
// fallback scheduler (src/lib/retention.ts) in the Node.js server only. The primary trigger is the Render Cron Job
// (POST /api/cron/retention); see docs/privacy.md.
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startRetentionScheduler } = await import('./lib/retention');
    startRetentionScheduler();
    // Live characters whose browser went away are ended at Runway, and the day's spending is watched
    // (docs/ai-avatars.md). On the live site only, so a local server never ends its sessions or emails the owner;
    // LIVE_CHARACTER_JOBS=on turns them on elsewhere. Each start also sweeps, wherever it runs.
    const jobs = process.env.LIVE_CHARACTER_JOBS;
    if (process.env.DATABASE_URL && (jobs === 'on' || (process.env.NODE_ENV === 'production' && jobs !== 'off'))) {
      const { startAvatarSweep } = await import('./lib/avatars/store');
      const { startSpendMonitor } = await import('./lib/spendMonitor');
      startAvatarSweep();
      startSpendMonitor();
    }
  }
}
