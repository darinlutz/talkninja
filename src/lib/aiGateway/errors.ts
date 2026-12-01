// Errors the AI Gateway gives a feature when it can't answer (docs/ai-gateway.md). Each carries the message a learner
// sees (src/lib/aiErrors.ts answers it with a 503) and never says which provider or model failed. No imports.

export type GatewayErrorCode = 'localUnavailable' | 'budgetExceeded' | 'allFailed' | 'streamInterrupted' | 'canceled';

const MESSAGES: Record<GatewayErrorCode, string> = {
  localUnavailable: 'AI features are temporarily unavailable. Please try again in a few minutes.',
  budgetExceeded: 'AI features are paused for the rest of the day. Please try again later.',
  allFailed: 'The AI service is having trouble right now. Please try again in a minute.',
  streamInterrupted: 'The reply was interrupted. Please try again.',
  canceled: 'The request was canceled.',
};

export class AiGatewayError extends Error {
  readonly code: GatewayErrorCode;
  readonly userMessage: string;
  readonly requestId: string;
  readonly detail: string | null;
  // For streamInterrupted: what reached the caller before the interruption
  readonly partialText: string;

  constructor(code: GatewayErrorCode, requestId: string, detail: string | null = null, partialText = '', cause?: unknown) {
    super(`AI gateway: ${code}${detail ? ` (${detail})` : ''}`, cause === undefined ? undefined : { cause });
    this.name = 'AiGatewayError';
    this.code = code;
    this.userMessage = code === 'budgetExceeded' && detail === 'month' ? 'AI features are paused until next month.' : MESSAGES[code];
    this.requestId = requestId;
    this.detail = detail;
    this.partialText = partialText;
  }
}

export const isAiGatewayError = (error: unknown): error is AiGatewayError =>
  error instanceof AiGatewayError || (error as { name?: string } | null)?.name === 'AiGatewayError';
