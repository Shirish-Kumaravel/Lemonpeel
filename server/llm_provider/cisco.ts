import { AzureOpenAI } from 'openai';
import type { ChatCompletionCreateParamsNonStreaming, ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { CiscoConfig } from '../config.js';
import { AppError } from '../../shared/errors.js';
import type { CallLlm, LlmReply, Message, ToolCall } from './types.js';

const TOKEN_URL = 'https://id.cisco.com/oauth2/default/v1/token';

/** Inspect untrusted provider JSON without leaking it into application types. */
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** SDK objects and provider error bodies never leave this module. */
function providerError(error: unknown, authentication = false): AppError {
  if (error instanceof AppError) return error;
  const details = record(error);
  const cause = record(details?.cause);
  const upstream = record(details?.error);
  // Translate this known compatibility error without exposing the raw provider body.
  if (details?.status === 400 && details.param === 'reasoning_effort'
    && typeof upstream?.message === 'string' && upstream.message.includes('Function tools')
    && upstream.message.includes('none')) {
    return new AppError('TOOL_REASONING_UNSUPPORTED',
      'This deployment requires MODEL_REASONING_EFFORT=none for tool calling. Set it in .env and restart the backend.', 502);
  }
  const timedOut = details?.name === 'AbortError' || details?.name === 'TimeoutError'
    || details?.name === 'APIConnectionTimeoutError' || cause?.name === 'TimeoutError'
    || cause?.name === 'AbortError';
  if (timedOut) return new AppError('MODEL_TIMEOUT', 'The Cisco request timed out. You can try again.', 504);
  const status = typeof details?.status === 'number' ? ` (HTTP ${details.status})` : '';
  return new AppError(authentication ? 'AUTHENTICATION_FAILED' : 'MODEL_REQUEST_FAILED',
    authentication ? `Cisco authentication failed${status}. Check the credentials in .env.`
      : `The Cisco model request failed${status}. Check the deployment and connection settings.`, 502);
}

/** Translate neutral messages at the provider boundary, retaining every tool-call ID. */
function toWire(message: Message): ChatCompletionMessageParam {
  if (message.role === 'tool') {
    return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
  }
  if (message.role === 'assistant') {
    return {
      role: 'assistant', content: message.content,
      ...(message.toolCalls?.length ? {
        tool_calls: message.toolCalls.map(call => ({
          id: call.id, type: 'function' as const,
          function: { name: call.name, arguments: call.arguments },
        })),
      } : {}),
    };
  }
  return { role: message.role, content: message.content };
}

/** Validate a complete assistant response before the agent can act on it. */
function normalize(value: unknown): LlmReply {
  const reply = record(value);
  const choices = reply?.choices;
  const choice = Array.isArray(choices) && choices.length === 1 ? record(choices[0]) : undefined;
  const message = record(choice?.message);
  const invalid = () => new AppError('INVALID_MODEL_RESPONSE', 'Cisco returned an invalid response. No new model actions were accepted.', 502);
  if (!choice || choice.index !== 0 || !message || message.role !== 'assistant') throw invalid();
  if (choice.finish_reason === 'length') {
    throw new AppError('MODEL_OUTPUT_LIMIT', 'The model response was incomplete. Try a smaller request or increase MODEL_MAX_OUTPUT_TOKENS.', 502);
  }
  if (message.refusal || choice.finish_reason === 'content_filter') {
    throw new AppError('MODEL_REFUSAL', 'The model declined this request. Please revise it.', 502);
  }
  if (choice.finish_reason !== 'stop' && choice.finish_reason !== 'tool_calls') throw invalid();
  if (message.content !== null && typeof message.content !== 'string') throw invalid();
  if (message.function_call !== undefined && message.function_call !== null) throw invalid();

  const calls: ToolCall[] = [];
  if (message.tool_calls !== undefined && message.tool_calls !== null) {
    if (!Array.isArray(message.tool_calls)) throw invalid();
    for (const value of message.tool_calls) {
      const call = record(value);
      const fn = record(call?.function);
      if (!call || call.type !== 'function' || typeof call.id !== 'string' || !call.id.trim()
        || !fn || typeof fn.name !== 'string' || !fn.name.trim() || typeof fn.arguments !== 'string'
        || calls.some(previous => previous.id === call.id)) throw invalid();
      calls.push({ id: call.id, name: fn.name, arguments: fn.arguments });
    }
  }
  if ((choice.finish_reason === 'tool_calls') !== (calls.length > 0)) throw invalid();
  if (!calls.length && (typeof message.content !== 'string' || !message.content.trim())) throw invalid();

  const usage = record(reply?.usage);
  for (const key of ['prompt_tokens', 'completion_tokens']) {
    if (usage?.[key] !== undefined && (!Number.isInteger(usage[key]) || Number(usage[key]) < 0)) throw invalid();
  }
  return {
    message: {
      role: 'assistant', content: message.content as string | null,
      ...(calls.length ? { toolCalls: calls } : {}),
    },
    usage: {
      ...(typeof usage?.prompt_tokens === 'number' ? { inputTokens: usage.prompt_tokens } : {}),
      ...(typeof usage?.completion_tokens === 'number' ? { outputTokens: usage.completion_tokens } : {}),
      ...(typeof reply?.model === 'string' ? { model: reply.model } : {}),
    },
  };
}

/** Build the Cisco transport once; token refresh is shared across simultaneous sessions. */
export function createCiscoLlm(config: CiscoConfig, fetcher: typeof fetch = fetch): CallLlm {
  let token: { value: string; expiresAt: number } | undefined;
  let refreshing: Promise<string> | undefined;

  /** Fetch an application token once and honor the lifetime returned by Cisco. */
  async function refreshToken(): Promise<string> {
    try {
      const response = await fetcher(TOKEN_URL, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(config.timeoutMs),
        headers: {
          Authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
      });
      if (!response.ok) throw { status: response.status };
      const data = record(await response.json());
      if (typeof data?.access_token !== 'string' || !data.access_token
        || (typeof data.expires_in !== 'number' && typeof data.expires_in !== 'string')
        || !Number.isFinite(Number(data.expires_in)) || Number(data.expires_in) <= 0) {
        throw new AppError('INVALID_TOKEN_RESPONSE', 'Cisco returned an invalid authentication response.', 502);
      }
      const lifetime = Number(data.expires_in) * 1000;
      token = { value: data.access_token, expiresAt: Date.now() + lifetime - Math.min(60_000, lifetime * 0.1) };
      return token.value;
    } catch (error) {
      throw providerError(error, true);
    }
  }

  /** Share an in-flight refresh instead of sending duplicate authentication requests. */
  async function accessToken(): Promise<string> {
    if (token && Date.now() < token.expiresAt) return token.value;
    refreshing ??= refreshToken().finally(() => { refreshing = undefined; });
    return refreshing;
  }

  // An explicit base URL prevents unrelated ambient OpenAI settings overriding Cisco.
  // Each request replaces this placeholder with its own cached application token.
  const client = new AzureOpenAI({
    apiKey: 'application-token',
    baseURL: `${config.endpoint}/openai`,
    apiVersion: config.apiVersion,
    timeout: config.timeoutMs,
    maxRetries: 0,
    fetch: (url, options) => fetcher(url, { ...options, redirect: 'error' }),
  });

  /** One application call means one model request; no tools run inside this function. */
  return async request => {
    try {
      const body: ChatCompletionCreateParamsNonStreaming = {
        model: config.model,
        messages: request.messages.map(toWire),
        max_completion_tokens: config.maxOutputTokens,
        user: JSON.stringify({ appkey: config.applicationKey, prompt_truncate: 'no' }),
      };
      if (config.reasoningEffort) body.reasoning_effort = config.reasoningEffort;
      if (request.tools?.length) {
        body.tools = request.tools.map(tool => ({ type: 'function', function: tool }));
        body.tool_choice = 'auto';
      }
      const reply = normalize(await client.chat.completions.create(body, {
        headers: { 'api-key': await accessToken() },
      }));
      if (!request.tools?.length && reply.message.toolCalls?.length) {
        throw new AppError('INVALID_MODEL_RESPONSE', 'The model returned tools when none were available.', 502);
      }
      return reply;
    } catch (error) {
      throw providerError(error);
    }
  };
}
