import { AppError, requireValue } from '../../shared/errors.js';
import { callLlm } from './index.js';
import type { Message } from './types.js';

/** Check native tool calling and continuation without creating nodes or paid actions. */
async function main(): Promise<void> {
  const messages: Message[] = [{ role: 'user', content: 'Call list_nodes with {} before answering. This checks native tool calling.' }];
  const reply = await callLlm({
    messages,
    tools: [{
      name: 'list_nodes', description: 'List the nodes in a test canvas.',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    }],
  });
  const calls = reply.message.toolCalls ?? [];
  requireValue(calls.length > 0, 'CAPABILITY_CHECK_FAILED', 'The model did not request a native tool call.', 502);
  messages.push(reply.message);
  for (const call of calls) {
    const args: unknown = JSON.parse(call.arguments);
    requireValue(call.name === 'list_nodes' && args !== null && typeof args === 'object'
      && !Array.isArray(args) && Object.keys(args).length === 0,
    'CAPABILITY_CHECK_FAILED', 'The model requested an unexpected tool or arguments.', 502);
    // A local empty result tests the transcript only; no application tool is executed.
    messages.push({ role: 'tool', toolCallId: call.id, content: '{"nodes":[]}' });
  }
  const final = await callLlm({ messages });
  requireValue(final.message.content?.trim() && !final.message.toolCalls?.length,
    'CAPABILITY_CHECK_FAILED', 'The model did not finish after receiving its tool result.', 502);
  console.log('Native tool call and tool-result continuation: passed.');
}

// Print only sanitized errors; the check is run explicitly after credentials are filled.
main().catch(error => {
  console.error(error instanceof AppError ? `${error.code}: ${error.message}`
    : 'CAPABILITY_CHECK_FAILED: The model returned invalid capability-check data.');
  process.exitCode = 1;
});
