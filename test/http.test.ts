import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createHttpServer } from '../server/http.js';
import { AppError } from '../shared/errors.js';
import type { SessionView } from '../server/types.js';

/** Keep HTTP checks independent of model choices, credentials, and runner timing. */
function snapshot(): SessionView {
  return { sessionId: 'session_1', status: 'ready', message: 'Ready.', credits: 100,
    reserved: 0, canvas: [], pendingApprovals: [], operations: [] };
}

/** Start one isolated real HTTP server and ensure each test closes it. */
async function fixture(overrides: Partial<Parameters<typeof createHttpServer>[0]> = {}) {
  const server = createHttpServer({
    chat: async () => snapshot(), approve: async () => snapshot(), getSession: () => snapshot(), ...overrides,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

test('HTTP routes preserve request bodies and required paid-approval fields', async () => {
  let received: unknown;
  const app = await fixture({
    chat: async (body: unknown) => { received = body; return snapshot(); },
    approve: async () => ({ ...snapshot(), status: 'awaiting_approval',
      approvalId: 'approval_1', nodeId: 'image_1', cost: 10, balance: 100 }),
  });
  try {
    const body = { sessionId: 'session_1', message: 'Make an image.' };
    const chat = await fetch(`${app.url}/chat`, { method: 'POST', body: JSON.stringify(body) });
    assert.equal(chat.status, 200);
    assert.deepEqual(received, body);
    const approval = await fetch(`${app.url}/approve`, { method: 'POST', body: JSON.stringify({ sessionId: 'session_1' }) });
    const result = await approval.json();
    assert.equal(result.approvalId, 'approval_1');
    assert.equal(result.nodeId, 'image_1');
    assert.equal(result.cost, 10);
    assert.equal(result.balance, 100);
    const session = await fetch(`${app.url}/session/session_1`);
    assert.equal((await session.json()).credits, 100);
    assert.equal(session.headers.get('cache-control'), 'no-store');
  } finally { await app.close(); }
});

test('HTTP rejects malformed, oversized, and unknown requests before controller mutation', async () => {
  let calls = 0;
  const app = await fixture({ chat: async () => { calls++; return snapshot(); } });
  try {
    const malformed = await fetch(`${app.url}/chat`, { method: 'POST', body: '{' });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).error.code, 'INVALID_JSON');
    const oversized = await fetch(`${app.url}/chat`, { method: 'POST', body: JSON.stringify({ message: 'x'.repeat(70_000) }) });
    assert.equal(oversized.status, 413);
    assert.equal((await oversized.json()).error.code, 'BODY_TOO_LARGE');
    const missing = await fetch(`${app.url}/missing`);
    assert.equal(missing.status, 404);
    assert.equal(calls, 0);
  } finally { await app.close(); }
});

test('HTTP errors include the current session and never expose unexpected exception text', async () => {
  const app = await fixture({
    chat: async () => { throw new AppError('SESSION_BUSY', 'A step is already running.', 409); },
    approve: async () => { throw new Error('secret upstream credentials'); },
  });
  try {
    const busy = await fetch(`${app.url}/chat`, { method: 'POST', body: JSON.stringify({ sessionId: 'session_1', message: 'Hi' }) });
    assert.equal(busy.status, 409);
    const result = await busy.json();
    assert.equal(result.sessionId, 'session_1');
    assert.equal(result.credits, 100);
    assert.equal(result.error.code, 'SESSION_BUSY');
    const unexpected = await fetch(`${app.url}/approve`, { method: 'POST', body: '{}' });
    assert.equal(unexpected.status, 500);
    assert.doesNotMatch(await unexpected.text(), /secret|credentials/);
  } finally { await app.close(); }
});

test('HTTP preserves the operation receipt when a later model request fails', async () => {
  const operation = { id: 'approval_1', nodeId: 'image_1',
    toolCallId: 'call_1', cost: 10, status: 'failed' as const, decision: true, attempts: 3 };
  const app = await fixture({
    getSession: () => ({ ...snapshot(), status: 'ready', operations: [operation] }),
    approve: async () => { throw new AppError('PROVIDER_ERROR', 'The model request failed.', 502); },
  });
  try {
    const response = await fetch(`${app.url}/approve`, { method: 'POST',
      body: JSON.stringify({ sessionId: 'session_1', approvalId: 'approval_1', approve: true }) });
    const result = await response.json();
    assert.equal(response.status, 502);
    assert.equal(result.status, 'ready');
    assert.equal(result.credits, 100);
    assert.equal(result.operation.status, 'failed');
    assert.equal(result.operation.attempts, 3);
  } finally { await app.close(); }
});
