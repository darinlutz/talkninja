import Link from 'next/link';
import { notFound } from 'next/navigation';
import AiManagement from '@/components/aiManagement/AiManagement';
import AiKillSwitch from '@/components/AiKillSwitch';
import AiModelCostTable from '@/components/AiModelCostTable';
import AiModelManager from '@/components/AiModelManager';
import RateLimitManager from '@/components/RateLimitManager';
import UserRoleManager from '@/components/UserRoleManager';
import RetentionRunsCard from '@/components/RetentionRunsCard';
import VoiceManager from '@/components/VoiceManager';
import { listVoiceSettingsForAdmin } from '@/lib/voiceSettings';
import { elevenLabsApiKey } from '@/lib/elevenLabs';
import { listRetentionRuns } from '@/lib/retention';
import { allRetentionDays, RETENTION_KEYS, RETENTION_RULES } from '@/lib/retentionRules';
import { getAiServicesStatus } from '@/lib/aiKillSwitch';
import { availableAiModels, getAiModels } from '@/lib/aiModels';
import { getRateLimitSettings, listOverrides, readAverageCallTokens, safetyLimits } from '@/lib/rateLimits';
import { isAdmin } from '@/lib/roles';
import { getCurrentUser } from '@/lib/session';
import { listUsersForAdmin } from '@/lib/users';

// The site owner's Admin page: Emergency AI Stop with the safety ceilings (src/components/AiKillSwitch.tsx), AI Model Control (src/components/AiModelManager.tsx), AI Model Costs
// (src/components/AiModelCostTable.tsx), Rate Limiting with the AI usage report (src/components/RateLimitManager.tsx)
// Voice Management (src/components/VoiceManager.tsx), User Roles (src/components/UserRoleManager.tsx) and Data Retention (src/components/RetentionRunsCard.tsx). Only for the Admin role, read from the database with the
// session; anyone else, signed in or not, gets a plain 404, so the page's existence isn't advertised. The AI Management
// tab (?tab=ai, src/components/aiManagement/AiManagement.tsx) runs the AI Gateway: local/cloud routing, the local AI
// server, costs and budgets (docs/ai-gateway.md).
export default async function AdminPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const user = await getCurrentUser();
  if (!user || !isAdmin(user.role)) notFound();
  const tab = (await searchParams).tab === 'ai' ? 'ai' : 'site';

  const tabs = (
    <nav className="flex gap-2" aria-label="Admin areas">
      {([['site', 'Site settings', '/admin'], ['ai', 'AI Management', '/admin?tab=ai']] as const).map(([key, label, href]) => (
        <Link
          key={key}
          href={href}
          aria-current={tab === key ? 'page' : undefined}
          className={`px-4 py-2 rounded-lg text-sm font-semibold transition-colors ${
            tab === key ? 'bg-gradient-to-r from-powder-500 to-powder-600 text-white' : 'bg-white border border-slate-200 text-slate-600 hover:text-dark-blue'
          }`}
        >
          {label}
        </Link>
      ))}
    </nav>
  );
  const title = (
    <h1 className="text-3xl font-bold bg-gradient-to-r from-powder-600 via-powder-500 to-powder-600 bg-clip-text text-transparent">
      Admin
    </h1>
  );

  if (tab === 'ai') {
    return (
      <section className="py-12 px-4 bg-gradient-to-b from-slate-100 to-white flex justify-center">
        <div className="w-full max-w-7xl space-y-6">
          {title}
          {tabs}
          <AiManagement />
        </div>
      </section>
    );
  }

  const [aiServices, models, rateLimits, overrides, users, measured, retentionRuns, voices] = await Promise.all([
    getAiServicesStatus(),
    getAiModels(),
    getRateLimitSettings(),
    listOverrides(),
    listUsersForAdmin(),
    readAverageCallTokens(),
    listRetentionRuns(10),
    listVoiceSettingsForAdmin(),
  ]);
  const retentionDays = allRetentionDays(process.env);
  const retentionRules = RETENTION_KEYS.map((key) => ({
    key,
    description: RETENTION_RULES[key].description,
    days: retentionDays[key],
  }));
  const available = availableAiModels();

  return (
    <section className="py-12 px-4 bg-gradient-to-b from-slate-100 to-white flex justify-center">
      <div className="w-full max-w-6xl space-y-6">
        {title}
        {tabs}
        <AiKillSwitch status={aiServices} safetyLimits={safetyLimits()} />
        <AiModelManager models={models} availableModels={available} />
        <AiModelCostTable measured={measured} availableModels={available} />
        <RateLimitManager settings={rateLimits} overrides={overrides} users={users} />
        <VoiceManager languages={voices} elevenLabsKeySet={Boolean(elevenLabsApiKey())} />
        <UserRoleManager users={users} currentUserId={user.id} />
        <RetentionRunsCard runs={retentionRuns} rules={retentionRules} />
      </div>
    </section>
  );
}
