// The website's side of the Mac's local AI gateway (local-ai/gateway.ts, behind Cloudflare Tunnel and Access;
// docs/ai-gateway.md). Ported from RacingCoach's src/lib/localAi/localModel.ts, but calling the gateway's
// OpenAI-compatible /v1/chat/completions with fetch directly, so streaming and structured output are in the
// gateway's hands. Every request carries the Cloudflare Access service token (checked at Cloudflare's edge) and an
// HMAC signature with LOCAL_AI_SHARED_SECRET (checked on the Mac). Neither reaches a browser. Redirects are refused,
// and gateway URLs are checked (validGatewayUrl) before they're saved or used, so a configured URL can't be turned
// against internal addresses.

import type { BaseMessage } from '@langchain/core/messages';
import { toJSONSchema, type ZodType } from 'zod';
import { LOCAL_PROVIDER } from '../config';
import { cloudflareAccessHeaders, localAiSecret, validGatewayUrl } from '../connection';
import { signRequest } from '../signing';
import type { AiProvider, ProviderCall, ProviderResult, StreamChunk } from '../types';

export class LocalGatewayError extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    message: string
  ) {
    super(message);
    this.name = 'LocalGatewayError';
  }
}

// A signed request to the gateway. Only string bodies, so the signature covers exactly the bytes sent.
export async function signedFetch(gatewayUrl: string, path: string, init: { method: string; body?: string; signal?: AbortSignal }): Promise<Response> {
  const secret = localAiSecret();
  if (!secret) throw new LocalGatewayError(0, 'not_configured', 'LOCAL_AI_SHARED_SECRET is not configured (at least 32 characters)');
  const origin = validGatewayUrl(gatewayUrl, process.env.NODE_ENV === 'production');
  if (!origin) throw new LocalGatewayError(0, 'bad_url', 'The local AI server has no valid gateway URL');
  const url = new URL(path, origin);
  const body = init.body ?? '';
  const headers = new Headers({ 'content-type': 'application/json', ...cloudflareAccessHeaders() });
  for (const [name, value] of Object.entries(signRequest(secret, 'inference', { method: init.method, path: url.pathname, body }))) headers.set(name, value);
  return fetch(url, { method: init.method, headers, body: init.body, signal: init.signal, redirect: 'error', cache: 'no-store' });
}

type ChatRole = 'system' | 'user' | 'assistant';

const roleOf = (message: BaseMessage): ChatRole => {
  const type = message.getType();
  if (type === 'system') return 'system';
  if (type === 'ai') return 'assistant';
  return 'user';
};

const textOf = (message: BaseMessage): string =>
  typeof message.content === 'string'
    ? message.content
    : message.content
        .map((part) => (typeof part === 'string' ? part : part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
        .join('');

export function toOpenAiMessages(messages: BaseMessage[]): { role: ChatRole; content: string }[] {
  return messages.map((message) => ({ role: roleOf(message), content: textOf(message) }));
}

export function requestBody(call: ProviderCall, streaming: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ...(call.requestExtras ?? {}),
    model: call.model,
    messages: toOpenAiMessages(call.messages),
    temperature: call.temperature,
    stream: streaming,
  };
  // Local models think before answering, which counts as output: allow room for it
  if (call.maxOutputTokens) body.max_tokens = call.maxOutputTokens * 2;
  if (streaming) body.stream_options = { include_usage: true };
  if (call.output.kind === 'json') {
    body.response_format = {
      type: 'json_schema',
      json_schema: { name: call.output.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'answer', schema: jsonSchemaOf(call.output.schema), strict: true },
    };
  }
  return body;
}

function jsonSchemaOf(schema: ZodType): Record<string, unknown> {
  // zod 4's own conversion; anything it can't express is left open rather than failing the request (the answer is
  // still checked against the schema)
  try {
    const { $schema: _ignored, ...json } = toJSONSchema(schema, { unrepresentable: 'any' }) as Record<string, unknown>;
    void _ignored;
    return json;
  } catch {
    return { type: 'object' };
  }
}

type Usage = { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
const usageOf = (usage: Usage | undefined) =>
  usage && typeof usage.prompt_tokens === 'number'
    ? { input: usage.prompt_tokens, cachedInput: usage.prompt_tokens_details?.cached_tokens ?? 0, output: usage.completion_tokens ?? 0 }
    : null;

async function failure(response: Response): Promise<LocalGatewayError> {
  const text = await response.text().catch(() => '');
  let type = `http${response.status}`;
  let message = text.slice(0, 200);
  try {
    const parsed = JSON.parse(text) as { error?: { type?: string; message?: string } };
    if (parsed.error?.type) type = parsed.error.type;
    if (parsed.error?.message) message = parsed.error.message;
  } catch {
    // Cloudflare's own pages (Access login, tunnel down) aren't JSON
  }
  return new LocalGatewayError(response.status, type, message || `HTTP ${response.status}`);
}

export function localProvider(gatewayUrl: string): AiProvider {
  return {
    name: LOCAL_PROVIDER,
    location: 'local',
    async generate(call: ProviderCall): Promise<ProviderResult> {
      const response = await signedFetch(gatewayUrl, '/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify(requestBody(call, false)),
        signal: call.signal,
      });
      if (!response.ok) throw await failure(response);
      const data = (await response.json()) as { model?: string; choices?: { message?: { content?: string } }[]; usage?: Usage };
      return {
        text: data.choices?.[0]?.message?.content ?? '',
        actualModel: typeof data.model === 'string' ? data.model.slice(0, 200) : null,
        usage: usageOf(data.usage),
      };
    },
    async *stream(call: ProviderCall): AsyncIterable<StreamChunk> {
      const response = await signedFetch(gatewayUrl, '/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify(requestBody(call, true)),
        signal: call.signal,
      });
      if (!response.ok || !response.body) throw await failure(response);
      yield* parseSse(response.body);
    },
  };
}

// OpenAI-style server-sent events: `data: {...}` lines, ending with `data: [DONE]`
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncIterable<StreamChunk> {
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;
  let thinking = false;
  for await (const bytes of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(bytes, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        finished = true;
        continue;
      }
      let event: { model?: string; choices?: { delta?: { content?: string } }[]; usage?: Usage; error?: { message?: string; type?: string } };
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }
      if (event.error) throw new LocalGatewayError(502, event.error.type ?? 'runtime_error', event.error.message ?? 'Stream error');
      let text = event.choices?.[0]?.delta?.content ?? '';
      // A <think> block at the start is the model's reasoning, not the answer
      if (text.includes('<think>')) thinking = true;
      if (thinking) {
        const end = text.indexOf('</think>');
        if (end < 0) text = '';
        else {
          text = text.slice(end + '</think>'.length).replace(/^\s+/, '');
          thinking = false;
        }
      }
      yield { text, usage: usageOf(event.usage), actualModel: event.model ?? null };
    }
  }
  if (!finished) throw new LocalGatewayError(502, 'stream_cut', 'The local stream ended early');
}

// A signed GET of the gateway's /health (Test Local Connection, Refresh Available Models)
export async function gatewayHealth(gatewayUrl: string, timeoutMs = 5_000): Promise<{ status: number; body: unknown; latencyMs: number }> {
  const started = performance.now();
  const response = await signedFetch(gatewayUrl, '/health', { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  let body: unknown = text.slice(0, 2000);
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON (Cloudflare)
  }
  return { status: response.status, body, latencyMs: Math.round(performance.now() - started) };
}

export { localAiSecret, localAiSecrets, validGatewayUrl } from '../connection';
