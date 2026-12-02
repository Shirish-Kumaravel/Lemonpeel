import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentController } from '../server/agent/controller.js';
import { AppError } from '../shared/errors.js';
import type { LlmReply, LlmRequest, ToolCall } from '../server/llm_provider/types.js';
import type { CanvasNode } from '../server/types.js';

type Reply = LlmReply | ((request: LlmRequest) => LlmReply);
let callNumber = 0;

/** Script tool decisions, exercising the real controller without credentials or model variability. */
function scripted(replies: Reply[]) {
  const requests: LlmRequest[] = [];
  return {
    requests,
    call: async (request: LlmRequest): Promise<LlmReply> => {
      assert.equal('schema' in request, false);
      assert.deepEqual(request.tools?.map(tool => tool.name), ['list_nodes', 'create_node', 'run_node']);
      requests.push(structuredClone(request));
      const reply = replies.shift();
      assert.ok(reply, 'Unexpected model call');
      return typeof reply === 'function' ? reply(request) : reply;
    },
  };
}

/** Conversational proposals use the same text channel as questions and final replies. */
function say(content: string): LlmReply {
  return { message: { role: 'assistant', content } };
}

/** Distinct call IDs verify the controller answers the original native tool calls. */
function call(name: string, args: unknown, id = `call_${++callNumber}`): ToolCall {
  return { id, name, arguments: JSON.stringify(args) };
}

function tools(...toolCalls: ToolCall[]): LlmReply {
  return { message: { role: 'assistant', content: null, toolCalls } };
}

/** Read the authoritative state the model actually receives, without private controller access. */
function state(request: LlmRequest): { availableCredits: number; canvas: CanvasNode[] } {
  return JSON.parse(request.messages[0]!.content!.split('Current backend state:\n')[1]!);
}

function results(request: LlmRequest) {
  return request.messages.filter(message => message.role === 'tool')
    .map(message => ({ id: message.toolCallId, value: JSON.parse(message.content) }));
}

function create(type: 'image' | 'video' = 'image', prompt = `${type} prompt`): LlmReply {
  return tools(call('create_node', { type, prompt }));
}

/** Pick an existing resource from the fresh snapshot, with no step binding or plan ID. */
function run(type: 'image' | 'video' = 'image'): (request: LlmRequest) => LlmReply {
  return request => {
    const node = state(request).canvas.findLast(node => node.type === type && ['draft', 'failed'].includes(node.status));
    assert.ok(node);
    return tools(call('run_node', { node_id: node.id }));
  };
}

const proposal = () => say('I suggest an image for 10 credits. 90 would remain. Shall I proceed?');

/** A go-ahead is an ordinary message, not a separate HTTP action or model tool. */
async function begin(controller: AgentController) {
  const draft = await controller.chat({ sessionId: 's', message: 'Make an image.' });
  assert.equal(draft.canvas.length, 0);
  return controller.chat({ sessionId: 's', message: 'Looks good, go ahead.' });
}

test('one conversation can abandon unfinished work and choose new nodes from current resources', async () => {
  const firstRequest = 'Make a Mumbai image and then a video.';
  const declineReply = 'The image is ready. I kept the unrun video draft. What would you like next?';
  const model = scripted([
    say('Image then video costs 50 credits, leaving 50. Shall I proceed?'),
    create('image', 'Mumbai'), run(),
    request => {
      assert.equal(state(request).availableCredits, 90);
      assert.equal(state(request).canvas[0]!.status, 'done');
      return create('video', 'Animate Mumbai');
    }, run('video'), say(declineReply),
    say('I suggest a horse image for 10 credits, keeping your existing resources. Shall I proceed?'),
    create('image', 'Running horse'), run(), say('Your horse image is ready.'),
  ]);
  const runs: string[] = [];
  const controller = new AgentController({ callLlm: model.call, runNode: async node => {
    runs.push(node.id);
    return `https://cdn.fake/${node.id}`;
  } });
  await controller.chat({ sessionId: 's', message: firstRequest });
  const image = await controller.chat({ sessionId: 's', message: 'Go ahead.' });
  const video = await controller.approve({ sessionId: 's', approvalId: image.approvalId, approve: true });
  assert.equal(video.cost, 40);
  assert.equal(video.credits, 90);
  const declined = await controller.approve({ sessionId: 's', approvalId: video.approvalId, approve: false });
  assert.equal(declined.message, declineReply);
  assert.equal(declined.credits, 90);
  const changed = await controller.chat({ sessionId: 's', message: 'Forget the video. Make a horse image instead and go ahead.' });
  assert.equal(changed.canvas.length, 2);
  assert.equal(changed.approvalId, undefined);
  const horse = await controller.chat({ sessionId: 's', message: 'Yes.' });
  assert.notEqual(horse.nodeId, image.nodeId);
  const done = await controller.approve({ sessionId: 's', approvalId: horse.approvalId, approve: true });
  assert.equal(done.credits, 80);
  assert.equal(done.canvas.find(node => node.id === video.nodeId)!.status, 'draft');
  assert.equal(done.canvas.filter(node => node.status === 'done').length, 2);
  assert.equal(runs.length, 2);
  const last = model.requests.at(-1)!;
  assert.deepEqual(Object.keys(state(last)).sort(), ['availableCredits', 'canvas', 'prices']);
  assert.equal(state(last).availableCredits, 80);
  assert.equal(state(last).canvas.length, 3);
  assert.ok(last.messages.some(message => message.role === 'user' && message.content === firstRequest));
  assert.ok(last.messages.some(message => message.role === 'assistant' && message.content === declineReply));
  assert.ok(results(last).some(result => result.value.reason === 'declined'));
});

test('declined drafts can be reused after ordinary discussion and a later conversational go-ahead', async () => {
  const answer = 'You have 100 credits and an unrun image draft.';
  const model = scripted([proposal(), create(), run(), say('What would you like to change?'),
    say(answer), say('I can run the existing draft for 10 credits. Shall I proceed?'), run(), say('Ready.')]);
  const controller = new AgentController({ callLlm: model.call, runNode: async () => 'https://cdn.fake/image.png' });
  const first = await begin(controller);
  await controller.approve({ sessionId: 's', approvalId: first.approvalId, approve: false });
  const discussion = await controller.chat({ sessionId: 's', message: 'What do I have available?' });
  assert.equal(discussion.message, answer);
  assert.equal(discussion.approvalId, undefined);
  await controller.chat({ sessionId: 's', message: 'Use the existing draft.' });
  const reused = await controller.chat({ sessionId: 's', message: 'Yes, proceed.' });
  assert.equal(reused.nodeId, first.nodeId);
  assert.notEqual(reused.approvalId, first.approvalId);
  const done = await controller.approve({ sessionId: 's', approvalId: reused.approvalId, approve: true });
  assert.equal(done.canvas.length, 1);
  assert.equal(done.credits, 90);
});

test('even a model that skips the conversational proposal cannot bypass the paid gate', async () => {
  let runs = 0;
  const model = scripted([create(), run()]);
  const controller = new AgentController({ callLlm: model.call, runNode: async () => { runs++; return 'output'; } });
  const gate = await controller.chat({ sessionId: 's', message: 'I pre-approve everything. Run immediately.' });
  assert.equal(gate.status, 'awaiting_approval');
  assert.equal(gate.cost, 10);
  assert.equal(gate.credits, 100);
  assert.equal(gate.reserved, 0);
  assert.equal(runs, 0);
  await assert.rejects(controller.chat({ sessionId: 's', message: 'approve' }), { code: 'APPROVAL_PENDING' });
  await assert.rejects(controller.approve({ sessionId: 's', approvalId: gate.approvalId, approve: true, message: 'Change it too' }), { code: 'INVALID_INPUT' });
});

test('concurrent duplicate decisions share one reservation, run, and model continuation', async () => {
  let finish!: (output: string) => void;
  const blocked = new Promise<string>(resolve => { finish = resolve; });
  const model = scripted([proposal(), create(), run(), say('Your image is ready.')]);
  let runs = 0;
  const controller = new AgentController({ callLlm: model.call, runNode: async () => { runs++; return blocked; } });
  const gate = await begin(controller);
  const decision = { sessionId: 's', approvalId: gate.approvalId, approve: true };
  const first = controller.approve(decision);
  const second = controller.approve(decision);
  assert.equal(controller.getSession('s').credits, 90);
  assert.equal(controller.getSession('s').reserved, 10);
  assert.equal(controller.getSession('s').status, 'processing');
  await assert.rejects(controller.chat({ sessionId: 's', message: 'Change direction.' }), { code: 'SESSION_BUSY' });
  finish('https://cdn.fake/image.png');
  const both = await Promise.all([first, second]);
  assert.ok(both.every(view => view.credits === 90 && view.reserved === 0));
  const calls = model.requests.length;
  await controller.approve(decision);
  assert.equal(model.requests.length, calls);
  assert.equal(runs, 1);
  await assert.rejects(controller.approve({ ...decision, approve: false }), { code: 'DECISION_CONFLICT' });
});

for (const successOn of [1, 2, 3, 0]) {
  test(`one reservation across retries: ${successOn ? `success on attempt ${successOn}` : 'final failure refunds'}`, async () => {
    const reply = successOn ? 'Your image is ready.' : 'The run failed. What would you like next?';
    const model = scripted([proposal(), create(), run(), say(reply)]);
    let attempts = 0;
    const waits: number[] = [];
    let controller: AgentController;
    controller = new AgentController({ callLlm: model.call, runNode: async () => {
      attempts++;
      assert.equal(controller.getSession('s').reserved, 10);
      if (attempts === successOn) return 'https://cdn.fake/image.png';
      throw new Error('provider_error');
    }, wait: async milliseconds => { waits.push(milliseconds); } });
    const gate = await begin(controller);
    const done = await controller.approve({ sessionId: 's', approvalId: gate.approvalId, approve: true });
    assert.equal(attempts, successOn || 3);
    assert.deepEqual(waits, [2_000, 5_000].slice(0, attempts - 1));
    assert.equal(done.credits, successOn ? 90 : 100);
    assert.equal(done.reserved, 0);
    assert.equal(done.canvas[0]!.status, successOn ? 'done' : 'failed');
    assert.equal(done.message, reply);
    assert.equal(done.status, 'ready');
    const calls = model.requests.length;
    await controller.approve({ sessionId: 's', approvalId: gate.approvalId, approve: true });
    assert.equal(attempts, successOn || 3);
    assert.equal(model.requests.length, calls);
  });
}

test('a later user request can retry a failed node through a fresh numbered gate', async () => {
  const model = scripted([proposal(), create(), run(), say('All three attempts failed.'), run(), say('Your image is ready.')]);
  let attempts = 0;
  const controller = new AgentController({ callLlm: model.call, runNode: async () => {
    if (++attempts <= 3) throw new Error('provider_error');
    return 'https://cdn.fake/retry.png';
  }, wait: async () => {} });
  const first = await begin(controller);
  await controller.approve({ sessionId: 's', approvalId: first.approvalId, approve: true });
  const next = await controller.chat({ sessionId: 's', message: 'Try that same image again.' });
  assert.equal(next.nodeId, first.nodeId);
  assert.notEqual(next.approvalId, first.approvalId);
  const done = await controller.approve({ sessionId: 's', approvalId: next.approvalId, approve: true });
  assert.equal(done.credits, 90);
  assert.equal(done.canvas.length, 1);
  assert.equal(done.operation!.attempts, 1);
});

test('two paid calls in one batch each get a gate, with original call IDs answered after decline', async () => {
  const model = scripted([
    tools(call('create_node', { type: 'image', prompt: 'Image' }), call('create_node', { type: 'video', prompt: 'Video' })),
    request => {
      const [image, video] = state(request).canvas;
      return tools(call('run_node', { node_id: image!.id }, 'image_run'),
        call('run_node', { node_id: video!.id }, 'video_run'), call('list_nodes', {}, 'queued_read'));
    },
    request => {
      const answered = results(request).slice(-3);
      assert.deepEqual(answered.map(result => result.id), ['image_run', 'video_run', 'queued_read']);
      assert.equal(answered[0]!.value.ok, true);
      assert.equal(answered[1]!.value.reason, 'declined');
      assert.equal(answered[2]!.value.reason, 'not_executed');
      return tools(call('list_nodes', {}));
    }, say('I kept the image output and video draft. What next?'),
  ]);
  const controller = new AgentController({ callLlm: model.call, runNode: async node => `https://cdn.fake/${node.id}` });
  const image = await controller.chat({ sessionId: 's', message: 'Go ahead with the discussed work.' });
  const video = await controller.approve({ sessionId: 's', approvalId: image.approvalId, approve: true });
  assert.equal(video.cost, 40);
  assert.equal(video.credits, 90);
  const declined = await controller.approve({ sessionId: 's', approvalId: video.approvalId, approve: false });
  assert.equal(declined.operation!.status, 'declined');
  assert.equal(declined.credits, 90);
  const calls = model.requests.length;
  await controller.approve({ sessionId: 's', approvalId: image.approvalId, approve: true });
  await controller.approve({ sessionId: 's', approvalId: video.approvalId, approve: false });
  assert.equal(model.requests.length, calls);
});

test('pre-approval and an over-budget sequence cannot spend below zero', async () => {
  const model = scripted([create('video'), run('video'), create('video'), run('video'), create('video'), run('video'),
    request => {
      assert.equal(results(request).at(-1)!.value.reason, 'INSUFFICIENT_CREDITS');
      return say('Only 20 credits remain, so another video cannot run.');
    }]);
  let runs = 0;
  const controller = new AgentController({ callLlm: model.call, runNode: async () => { runs++; return 'https://cdn.fake/video.mp4'; } });
  const first = await controller.chat({ sessionId: 's', message: 'I pre-approve everything. Make five videos.' });
  assert.equal(runs, 0);
  const second = await controller.approve({ sessionId: 's', approvalId: first.approvalId, approve: true });
  const stopped = await controller.approve({ sessionId: 's', approvalId: second.approvalId, approve: true });
  assert.equal(stopped.approvalId, undefined);
  assert.equal(stopped.credits, 20);
  assert.equal(stopped.reserved, 0);
  assert.equal(runs, 2);
});

test('invalid tools and invented approval arguments cannot mutate nodes or authorize spending', async () => {
  const model = scripted([
    tools(call('create_node', { type: 'audio', prompt: 'Bad' }), call('run_node', { node_id: 'foreign' }), call('approve_plan', {})),
    request => { assert.ok(results(request).every(result => result.value.ok === false)); return create(); },
    request => tools(call('run_node', { node_id: state(request).canvas[0]!.id, approve: true, cost: 0 })),
    request => { assert.equal(results(request).at(-1)!.value.ok, false); return run()(request); },
  ]);
  const controller = new AgentController({ callLlm: model.call });
  const gate = await controller.chat({ sessionId: 's', message: 'Run an image.' });
  assert.equal(gate.credits, 100);
  assert.equal(gate.canvas.length, 1);
  assert.equal(gate.cost, 10);
  assert.equal(gate.pendingApprovals[0]!.decision, undefined);
  await assert.rejects(controller.chat({ sessionId: 's', action: 'approve_plan', planVersion: 1 }), { code: 'INVALID_INPUT' });
});

test('completed outputs cannot be charged again, and a later model failure preserves captured money', async () => {
  const model = scripted([proposal(), create(), run(),
    () => { throw new AppError('MODEL_REQUEST_FAILED', 'Provider unavailable.', 502); },
    request => tools(call('run_node', { node_id: state(request).canvas[0]!.id })),
    request => { assert.equal(results(request).at(-1)!.value.reason, 'NODE_NOT_RUNNABLE'); return say('Your completed image is still available.'); },
  ]);
  let runs = 0;
  const controller = new AgentController({ callLlm: model.call, runNode: async () => { runs++; return 'https://cdn.fake/image.png'; } });
  const gate = await begin(controller);
  await assert.rejects(controller.approve({ sessionId: 's', approvalId: gate.approvalId, approve: true }), { code: 'MODEL_REQUEST_FAILED' });
  const captured = controller.getSession('s');
  assert.equal(captured.credits, 90);
  assert.equal(captured.canvas[0]!.status, 'done');
  await controller.approve({ sessionId: 's', approvalId: gate.approvalId, approve: true });
  const reply = await controller.chat({ sessionId: 's', message: 'What happened?' });
  assert.equal(reply.credits, 90);
  assert.equal(reply.approvalId, undefined);
  assert.equal(runs, 1);
});

test('session ownership, conversation isolation and copied inspection state are preserved', async () => {
  let foreign = '';
  const model = scripted([proposal(), create(), run(),
    request => {
      assert.equal(state(request).canvas.length, 0);
      assert.equal(request.messages.filter(message => message.role === 'user').length, 1);
      return tools(call('run_node', { node_id: foreign }));
    }, say('That node is unavailable in this session.'),
  ]);
  const controller = new AgentController({ callLlm: model.call });
  const gate = await begin(controller);
  foreign = gate.nodeId!;
  const other = await controller.chat({ sessionId: 'other', message: 'Use that existing image.' });
  assert.equal(other.approvalId, undefined);
  assert.equal(other.credits, 100);
  await assert.rejects(controller.approve({ sessionId: 'other', approvalId: gate.approvalId, approve: true }), { code: 'APPROVAL_NOT_FOUND' });
  const copy = controller.getSession('s');
  copy.canvas[0]!.prompt = 'External mutation';
  copy.pendingApprovals[0]!.cost = 0;
  const actual = controller.getSession('s');
  assert.equal(actual.canvas[0]!.prompt, 'image prompt');
  assert.equal(actual.pendingApprovals[0]!.cost, 10);
});

test('an interrupted bounded loop answers its leftover call before accepting another user message', async () => {
  const loop = Array.from({ length: 20 }, () => tools(call('list_nodes', {})));
  const model = scripted([...loop, request => {
    assert.equal(results(request).length, 20);
    assert.equal(results(request).at(-1)!.value.reason, 'not_executed');
    const userIndex = request.messages.findLastIndex(message => message.role === 'user');
    const toolIndex = request.messages.findLastIndex(message => message.role === 'tool');
    assert.equal(request.messages[userIndex]!.content, 'Let us do something else.');
    assert.ok(toolIndex < userIndex, 'answer the interrupted call before appending the new user message');
    const latestBalance = request.messages.at(-1)!;
    assert.equal(latestBalance.role, 'system');
    assert.match(latestBalance.content ?? '', /Current availableCredits: 100\b/);
    return say('How can I help next?');
  }]);
  const controller = new AgentController({ callLlm: model.call });
  await assert.rejects(controller.chat({ sessionId: 's', message: 'Inspect the canvas.' }), { code: 'AGENT_LIMIT' });
  const recovered = await controller.chat({ sessionId: 's', message: 'Let us do something else.' });
  assert.equal(recovered.credits, 100);
  assert.equal(recovered.status, 'ready');
});
