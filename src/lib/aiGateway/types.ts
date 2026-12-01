// The AI Gateway's common types (docs/ai-gateway.md): one request in, one normalized answer out, whichever provider
// served it. Type-only imports, so anything can import this.

import type { AIMessage, BaseMessage } from '@langchain/core/messages';
import type { z } from 'zod';
import type { AiFeature } from '../aiModelList';
import type { BudgetSettings, Capability, FeatureSettings, GlobalAiSettings, LocalModelInfo, RoutingMode } from './config';
import type { ModelPrice, TokenUsage } from './costs';
import type { RouteReason, ServerSnapshot } from './routing';

export type { TokenUsage } from './costs';

export type OutputSpec = { kind: 'text' } | { kind: 'json'; schema: z.ZodType; name: string };

export type RequestSource = 'app' | 'adminTest';

export type GatewayContext = {
  userId: number | null;
  category: string; // the caller's AI model category (Admin / User)
  languages: string[]; // the languages the request reads or writes (for model compatibility)
  source: RequestSource;
};

export type GatewayRequest = {
  feature: AiFeature;
  messages: BaseMessage[]; // system prompt and conversation history, in order
  output: OutputSpec;
  temperature: number; // the feature's own, from its code
  capabilities?: Capability[]; // needed on top of the feature's configured ones
  context: GatewayContext;
  signal?: AbortSignal;
  // The Admin page's tests: where to send it, regardless of the mode
  force?: {
    route: 'local' | 'cloud';
    serverId?: string | null;
    localModel?: string | null;
    cloudModel?: string | null;
    simulateLocalFailure?: boolean;
  };
};

// One call to one provider
export type ProviderCall = {
  requestId: string;
  model: string;
  messages: BaseMessage[];
  output: OutputSpec;
  temperature: number;
  maxOutputTokens: number | null;
  timeoutMs: number;
  signal: AbortSignal;
  requestExtras?: Record<string, unknown>;
};

export type ProviderResult = {
  text: string;
  parsed?: unknown; // set by providers that parse structured output themselves (the cloud's withStructuredOutput)
  actualModel: string | null;
  usage: TokenUsage | null; // null when the provider didn't report it
  raw?: AIMessage | null;
};

export type StreamChunk = { text: string; usage?: TokenUsage | null; actualModel?: string | null };

export interface AiProvider {
  readonly name: string; // 'Ollama', 'OpenAI', 'Anthropic'
  readonly location: 'local' | 'cloud';
  generate(call: ProviderCall): Promise<ProviderResult>;
  stream(call: ProviderCall): AsyncIterable<StreamChunk>;
}

export type AttemptStatus = 'completed' | 'failed' | 'timedOut' | 'canceled' | 'interrupted';

export type AttemptRecord = {
  attempt: number;
  provider: string;
  location: 'local' | 'cloud';
  serverId: string | null;
  requestedModel: string;
  actualModel: string | null;
  status: AttemptStatus;
  routeReason: RouteReason;
  isFallback: boolean;
  errorCategory: string | null;
  errorMessage: string | null; // short, never request content
  usage: TokenUsage | null;
  usageEstimated: boolean;
  latencyMs: number;
  ttftMs: number | null;
  costUsd: number; // the provider's charge (cloud), 0 for local
  localCostUsd: number; // the Mac's estimated running cost (local), never billed
  avoidedUsd: number; // estimated cloud cost a successful local attempt avoided
  price: ModelPrice | null; // the price this attempt was costed with, kept with the record
  startedAt: Date;
};

export type RequestStatus = 'running' | 'completed' | 'failed' | 'refused' | 'canceled' | 'interrupted';

export type RequestStart = {
  requestId: string;
  startedAt: Date;
  feature: AiFeature;
  userId: number | null;
  languages: string[];
  source: RequestSource;
  routingMode: RoutingMode;
  requestedModel: string; // the first model planned
  streaming: boolean;
  decision: Record<string, unknown>; // the routing decision, for the Activity Log's detail panel
};

export type RequestFinish = {
  status: Exclude<RequestStatus, 'running'>;
  location: 'local' | 'cloud' | null;
  provider: string | null;
  actualModel: string | null;
  usage: TokenUsage | null;
  usageEstimated: boolean;
  costUsd: number;
  localCostUsd: number;
  avoidedUsd: number;
  attempts: number;
  fallback: boolean;
  fallbackReason: RouteReason | null;
  errorCategory: string | null;
  latencyMs: number;
  ttftMs: number | null;
};

export interface Recorder {
  begin(start: RequestStart): void;
  attempt(attempt: AttemptRecord): void;
  finish(finish: RequestFinish): void;
  // Resolves once everything given so far is written (budget reservations need the request's row)
  flush(): Promise<void>;
}

export type GatewaySnapshot = {
  global: GlobalAiSettings;
  feature: FeatureSettings;
  localModels: LocalModelInfo[];
  servers: ServerSnapshot[];
  prices: Map<string, ModelPrice>;
  budget: BudgetSettings;
  aiModelControl: string; // AI Model Control's model for this feature and caller
};

export type GatewayResult<T = unknown> = {
  requestId: string;
  text: string;
  parsed: T | undefined;
  message: AIMessage | null;
  provider: string;
  location: 'local' | 'cloud';
  model: string;
  usage: TokenUsage | null;
  usageEstimated: boolean;
  costUsd: number;
  avoidedUsd: number;
  latencyMs: number;
  attempts: AttemptRecord[];
  fallback: boolean;
  fallbackReason: RouteReason | null;
};
