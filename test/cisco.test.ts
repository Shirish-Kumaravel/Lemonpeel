import assert from 'node:assert/strict';
import test from 'node:test';
import { TOOLS } from '../server/agent/tools.js';
import { loadConfig, type CiscoConfig } from '../server/config.js';
import { loadPort } from '../shared/config.js';
import { AppError } from '../shared/errors.js';
import { createCiscoLlm } from '../server/llm_provider/cisco.js';
import type { LlmRequest } from '../server/llm_provider/types.js';

// All credentials and network responses here are fake; no real API is contacted.
const config: CiscoConfig = {
  model: 'allocated-deployment', endpoint: 'https://chat-ai.cisco.com',
  apiVersion: '2025-01-01-preview', clientId: 'fake-id', clientSecret: 'fake-secret',
  applicationKey: 'fake-app-key', timeoutMs: 1000, maxOutputTokens: 512,
};
const request: LlmRequest = { messages: [{ role: 'user', content: 'Hello.' }] };

/** Return one complete chat response in the shape expected by the actual SDK. */
function chat(message: Record<string, unknown> = { role: 'assistant', content: 'Done.' }, finish = 'stop') {
  return {
    id: 'chat_test', model: 'model-snapshot', object: 'chat.completion', created: 0,
    choices: [{ index: 0, finish_reason: finish, message }],
    usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
  };
}

/** Record actual SDK HTTP requests while replacing both Cisco endpoints with local responses. */
function fixture(options: {
  response?: ReturnType<typeof chat>;
  tokenStatus?: number;
  modelStatus?: number;
  modelError?: Record<string, unknown>;
  lifetime?: number;
  settings?: Partial<CiscoConfig>;
} = {}) {
  const requests: Request[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const incoming = new Request(input, init);
    requests.push(incoming);
    if (new URL(incoming.url).host === 'id.cisco.com') {
      return Response.json({ access_token: 'fake-access-token', expires_in: options.lifetime ?? 3600 },
        { status: options.tokenStatus ?? 200 });
    }
    return Response.json(options.modelStatus ? { error: options.modelError ?? { message: 'fake-secret MUST NOT ESCAPE' } }
      : options.response ?? chat(), { status: options.modelStatus ?? 200 });
  };
  return { callLlm: createCiscoLlm({ ...config, ...options.settings }, fetcher), requests };
}

test('Cisco SDK sends application-token auth, exact deployment path, and messages', async () => {
  const { callLlm, requests } = fixture();
  const result = await callLlm(request);
  assert.equal(requests.length, 2);
  const [token, inference] = requests as [Request, Request];
  assert.equal(token.url, 'https://id.cisco.com/oauth2/default/v1/token');
  assert.equal(token.headers.get('authorization'), `Basic ${Buffer.from('fake-id:fake-secret').toString('base64')}`);
  assert.equal(await token.text(), 'grant_type=client_credentials');
  assert.equal(token.redirect, 'error');

  const url = new URL(inference.url);
  assert.equal(url.pathname, '/openai/deployments/allocated-deployment/chat/completions');
  assert.equal(url.searchParams.get('api-version'), config.apiVersion);
  assert.equal(inference.headers.get('api-key'), 'fake-access-token');
  assert.equal(inference.headers.has('authorization'), false);
  assert.equal(inference.redirect, 'error');
  const body = await inference.json();
  assert.deepEqual(body.messages, request.messages);
  assert.equal(body.response_format, undefined);
  assert.deepEqual(JSON.parse(body.user), { appkey: 'fake-app-key', prompt_truncate: 'no' });
  assert.equal(body.max_completion_tokens, 512);
  assert.equal(body.tools, undefined);
  assert.deepEqual(result, { message: { role: 'assistant', content: 'Done.' },
    usage: { inputTokens: 12, outputTokens: 5, model: 'model-snapshot' } });
});

test('tool conversations preserve call IDs, argument JSON, and all requested tools', async () => {
  const calls = [
    { id: 'call_1', type: 'function', function: { name: 'run_node', arguments: '{"node_id":"image_1"}' } },
    { id: 'call_2', type: 'function', function: { name: 'list_nodes', arguments: '{}' } },
  ];
  const { callLlm, requests } = fixture({ response: chat({ role: 'assistant', content: null, tool_calls: calls }, 'tool_calls') });
  const result = await callLlm({
    messages: [
      { role: 'user', content: 'Continue.' },
      { role: 'assistant', content: null, toolCalls: [{ id: 'previous', name: 'list_nodes', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'previous', content: '[]' },
    ],
    tools: [{ name: 'run_node', description: 'Run a node.', parameters: { type: 'object' } }],
  });
  const body = await requests[1]!.json();
  assert.equal(body.messages[1].tool_calls[0].id, 'previous');
  assert.equal(body.messages[2].tool_call_id, 'previous');
  assert.equal(body.tools[0].function.name, 'run_node');
  assert.equal(body.response_format, undefined);
  assert.deepEqual(result.message.toolCalls, calls.map(call => ({ id: call.id, ...call.function })));
});

test('configured non-reasoning execution sends every actual tool schema unchanged', async () => {
  const { callLlm, requests } = fixture({ settings: { reasoningEffort: 'none' } });
  const messages: LlmRequest['messages'] = [
    { role: 'system', content: 'Use the conversation and current canvas to choose tools.' },
    { role: 'user', content: 'Go ahead with that image.' },
  ];
  await callLlm({ messages, tools: TOOLS });
  const body = await requests[1]!.json();
  assert.equal(body.reasoning_effort, 'none');
  assert.equal(body.tool_choice, 'auto');
  assert.deepEqual(body.tools, TOOLS.map(tool => ({ type: 'function', function: tool })));
  assert.deepEqual(body.messages, messages);
  assert.equal(body.response_format, undefined);
});

test('unsupported reasoning with tools gives a safe actionable error without retrying', async () => {
  const { callLlm, requests } = fixture({
    modelStatus: 400,
    modelError: {
      type: 'invalid_request_error', param: 'reasoning_effort',
      message: 'Function tools with reasoning_effort are not supported for this model. Set reasoning_effort to none. fake-secret MUST NOT ESCAPE',
    },
  });
  await assert.rejects(callLlm({ ...request, tools: TOOLS }), error => error instanceof AppError
    && error.code === 'TOOL_REASONING_UNSUPPORTED' && error.status === 502
    && error.message.includes('none') && !error.message.includes('fake-secret'));
  assert.equal(requests.length, 2, 'one authentication request and one model request; no automatic retry');
});

test('simultaneous requests share one token refresh without sharing conversation data', async () => {
  const { callLlm, requests } = fixture();
  await Promise.all([
    callLlm({ messages: [{ role: 'user', content: 'First session.' }] }),
    callLlm({ messages: [{ role: 'user', content: 'Second session.' }] }),
  ]);
  assert.equal(requests.filter(value => new URL(value.url).host === 'id.cisco.com').length, 1);
  const inference = requests.filter(value => new URL(value.url).host !== 'id.cisco.com');
  const messages = await Promise.all(inference.map(async value => (await value.json()).messages[0].content));
  assert.deepEqual(messages.sort(), ['First session.', 'Second session.']);
});

test('token cache refreshes before the actual expiry instead of assuming a fixed lifetime', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const { callLlm, requests } = fixture({ lifetime: 30 });
  await callLlm(request);
  now = 26_000;
  await callLlm(request);
  now = 28_000;
  await callLlm(request);
  assert.equal(requests.filter(value => new URL(value.url).host === 'id.cisco.com').length, 2);
});

test('authentication and model failures are sanitized and are never automatically retried', async () => {
  for (const options of [{ tokenStatus: 403 }, { modelStatus: 401 }]) {
    const { callLlm, requests } = fixture(options);
    await assert.rejects(callLlm(request), error => error instanceof AppError && error.status === 502
      && !error.message.includes('fake-secret'));
    assert.equal(requests.length, options.tokenStatus ? 1 : 2);
  }
});

test('truncation, refusal, and malformed tool responses cannot become accepted actions', async () => {
  const responses = [
    chat({ role: 'assistant', content: '{"steps":[' }, 'length'),
    chat({ role: 'assistant', content: null, refusal: 'No.' }),
    chat({ role: 'assistant', content: null, tool_calls: [] }, 'tool_calls'),
    chat({ role: 'assistant', content: null, tool_calls: [
      { id: 'same', type: 'function', function: { name: 'list_nodes', arguments: '{}' } },
      { id: 'same', type: 'function', function: { name: 'list_nodes', arguments: '{}' } },
    ] }, 'tool_calls'),
  ];
  for (const response of responses) {
    const { callLlm } = fixture({ response });
    await assert.rejects(callLlm(request), error => error instanceof AppError && error.status === 502);
  }
});

test('a response cannot invent tool calling when no tools were supplied', async () => {
  const { callLlm } = fixture({ response: chat({ role: 'assistant', content: null, tool_calls: [
    { id: 'invented', type: 'function', function: { name: 'list_nodes', arguments: '{}' } },
  ] }, 'tool_calls') });
  await assert.rejects(callLlm(request), error => error instanceof AppError
    && error.code === 'INVALID_MODEL_RESPONSE');
});

test('configuration validates names without exposing credentials and permits a server-only port', () => {
  assert.equal(loadPort({ PORT: '3000' }), 3000);
  assert.throws(() => loadConfig({ MODEL_PROVIDER: 'cisco' }), /MODEL_NAME/);
  assert.throws(() => loadConfig({ AZURE_CLIENT_SECRET: 'never-print-this' }), error => error instanceof AppError
    && !error.message.includes('never-print-this'));
  assert.throws(() => loadPort({ PORT: '65536' }), /PORT/);
});
