import { positiveNumber } from '../shared/config.js';
import { AppError } from '../shared/errors.js';

/** Only the Cisco adapter needs these connection settings. */
export interface CiscoConfig {
  model: string;
  endpoint: string;
  apiVersion: string;
  clientId: string;
  clientSecret: string;
  applicationKey: string;
  timeoutMs: number;
  maxOutputTokens: number;
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
}

/** Configuration errors name the missing setting without printing its value. */
function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new AppError('CONFIGURATION_ERROR', `Fill ${name} in .env before using the LLM.`, 503);
  return value;
}

/** Load Cisco settings only when the first model request actually needs them. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): CiscoConfig {
  if ((env.MODEL_PROVIDER?.trim() || 'cisco') !== 'cisco') {
    throw new AppError('CONFIGURATION_ERROR', 'MODEL_PROVIDER must be cisco.', 503);
  }
  if (env.AZURE_OPENAI_AD_TOKEN) {
    throw new AppError('CONFIGURATION_ERROR', 'Unset AZURE_OPENAI_AD_TOKEN when using Cisco application credentials.', 503);
  }

  const endpoint = env.AZURE_OPENAI_ENDPOINT?.trim() || 'https://chat-ai.cisco.com';
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error();
  } catch {
    throw new AppError('CONFIGURATION_ERROR', 'AZURE_OPENAI_ENDPOINT must be an HTTPS URL without credentials or query parameters.', 503);
  }

  const reasoningEffort = env.MODEL_REASONING_EFFORT?.trim() || undefined;
  const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  if (reasoningEffort && !efforts.includes(reasoningEffort)) {
    throw new AppError('CONFIGURATION_ERROR', 'MODEL_REASONING_EFFORT has an unsupported value.', 503);
  }
  const maxOutputTokens = positiveNumber(env, 'MODEL_MAX_OUTPUT_TOKENS', 4096);
  if (!Number.isInteger(maxOutputTokens)) {
    throw new AppError('CONFIGURATION_ERROR', 'MODEL_MAX_OUTPUT_TOKENS must be a positive integer.', 503);
  }

  return {
    model: required(env, 'MODEL_NAME'),
    endpoint: endpoint.replace(/\/+$/, ''),
    apiVersion: env.AZURE_OPENAI_API_VERSION?.trim() || '2025-01-01-preview',
    clientId: required(env, 'AZURE_CLIENT_ID'),
    clientSecret: required(env, 'AZURE_CLIENT_SECRET'),
    applicationKey: required(env, 'AZURE_OPENAI_API_APP_KEY'),
    timeoutMs: positiveNumber(env, 'MODEL_TIMEOUT_SECONDS', 120) * 1000,
    maxOutputTokens,
    reasoningEffort: reasoningEffort as CiscoConfig['reasoningEffort'],
  };
}
