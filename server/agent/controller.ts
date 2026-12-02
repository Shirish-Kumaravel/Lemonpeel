import { randomUUID } from 'node:crypto';
import { AppError, object, requireValue, text } from '../../shared/errors.js';
import { runApprovedNode, type Runner, type Wait } from '../execution/run.js';
import { runModel } from '../execution/runner.js';
import type { CallLlm, ToolCall } from '../llm_provider/types.js';
import { createSession, findSession, sessionView } from '../session.js';
import { PRICES, type Approval, type CanvasNode, type Session, type SessionView } from '../types.js';
import { buildAgentSystem } from './prompts.js';
import { TOOLS } from './tools.js';

interface Dependencies {
  callLlm: CallLlm;
  runNode?: Runner;
  wait?: Wait;
  retryDelays?: readonly [number, number];
}

/** The model owns the conversation and next action; code owns tools, gates and money. */
export class AgentController {
  private sessions = new Map<string, Session>();
  private operations = new Map<string, Promise<SessionView>>();
  private callLlm: CallLlm;
  private runNode: Runner;
  private wait: Wait;
  private retryDelays: readonly [number, number];

  /** External operations are injectable for checks without credentials or real waits. */
  constructor(dependencies: Dependencies) {
    this.callLlm = dependencies.callLlm;
    this.runNode = dependencies.runNode ?? runModel;
    this.wait = dependencies.wait ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
    this.retryDelays = dependencies.retryDelays ?? [2_000, 5_000];
  }

  /** Inspect a copied snapshot without changing the conversation. */
  getSession(id: string): SessionView {
    return sessionView(findSession(this.sessions, id));
  }

  /** Every user message joins the same conversation, with no plan or mode to restore. */
  async chat(input: unknown): Promise<SessionView> {
    const body = object(input);
    this.onlyKeys(body, ['sessionId', 'message']);
    const id = text(body.sessionId, 'sessionId', 128);
    const message = text(body.message, 'message');
    if (!this.sessions.has(id)) this.sessions.set(id, createSession(id));
    const session = findSession(this.sessions, id);

    return this.exclusive(session, async () => {
      requireValue(!session.pendingApprovalId, 'APPROVAL_PENDING', 'Choose 1 or 2 for the pending node before continuing the conversation.', 409);
      // Close an interrupted batch before another user message enters the transcript.
      this.cancelRemainingCalls(session, 'The previous turn ended before this call ran.');
      session.messages.push({ role: 'user', content: message });
      session.status = 'processing';
      await this.advance(session);
    });
  }

  /** A numbered choice directly resolves one paid tool call, never an LLM interpretation. */
  async approve(input: unknown): Promise<SessionView> {
    const body = object(input);
    this.onlyKeys(body, ['sessionId', 'approvalId', 'approve']);
    const session = findSession(this.sessions, text(body.sessionId, 'sessionId', 128));
    const id = text(body.approvalId, 'approvalId', 128);
    requireValue(typeof body.approve === 'boolean', 'INVALID_INPUT', 'approve must be true or false.');
    const approval = session.approvals[id];
    requireValue(approval, 'APPROVAL_NOT_FOUND', 'Approval not found in this session.', 404);

    // Duplicate requests join or inspect the original operation, even while it is busy.
    if (approval.decision !== undefined) {
      requireValue(approval.decision === body.approve, 'DECISION_CONFLICT', 'This approval already has a different decision.', 409);
      await this.operations.get(id)?.catch(() => undefined);
      return { ...sessionView(session), operation: structuredClone(approval) };
    }
    requireValue(approval.status === 'pending' && session.pendingApprovalId === id,
      'STALE_APPROVAL', 'This approval is no longer active.', 409);

    const operation = this.exclusive(session, async () => {
      approval.decision = body.approve as boolean;
      delete session.pendingApprovalId;
      session.status = 'processing';
      if (!approval.decision) {
        approval.status = 'declined';
        this.answer(session, approval.toolCallId, { ok: false, reason: 'declined', nodeId: approval.nodeId });
      } else {
        const result = await runApprovedNode(session, approval, this.runNode, this.wait, this.retryDelays);
        this.answer(session, approval.toolCallId, result);
      }
      // Let the model reconsider after decline/failure instead of draining an obsolete batch.
      if (approval.status !== 'succeeded') this.cancelRemainingCalls(session, 'The preceding run was declined or failed.');
      await this.advance(session);
    });
    this.operations.set(id, operation);
    try {
      return { ...await operation, operation: structuredClone(approval) };
    } finally {
      this.operations.delete(id);
    }
  }

  /** Serialize writes across model/runner waits; inspection and duplicate approvals remain safe. */
  private async exclusive(session: Session, work: () => Promise<void>): Promise<SessionView> {
    requireValue(!session.busy, 'SESSION_BUSY', 'This session is already processing a request.', 409);
    session.busy = true;
    try {
      await work();
    } catch (error) {
      const safe = error instanceof AppError ? error : new AppError('INTERNAL_ERROR', 'The request could not be completed.', 500);
      if (safe.status >= 500) {
        session.status = 'ready';
        session.message = safe.message;
      }
      throw safe;
    } finally {
      session.busy = false;
    }
    return sessionView(session);
  }

  /** Hand-written model → tools → results loop, suspended only at a paid gate. */
  private async advance(session: Session): Promise<void> {
    for (let count = 0; count < 20; count++) {
      while (session.pendingCalls.length) {
        const call = session.pendingCalls[0]!;
        try {
          if (this.handleTool(session, call)) return;
        } catch (error) {
          const safe = error instanceof AppError ? error : new AppError('INVALID_TOOL', 'Invalid tool arguments.');
          this.answer(session, call.id, { ok: false, reason: safe.code, message: safe.message });
        }
      }
      const reply = await this.callLlm({
        messages: [
          { role: 'system', content: buildAgentSystem(session) },
          ...session.messages,
          // Keep the authoritative balance next to the latest request, after historical amounts.
          { role: 'system', content: `Current availableCredits: ${session.credits}. All prior charges and refunds are already reflected. For a current-balance question, report ${session.credits} credits directly; do not deduct earlier runs again.` },
        ],
        tools: TOOLS,
      });
      const calls = reply.message.toolCalls ?? [];
      requireValue(calls.length <= 50 && new Set(calls.map(call => call.id)).size === calls.length,
        'INVALID_MODEL_RESPONSE', 'The model returned an invalid tool-call batch.', 502);
      requireValue(calls.length || reply.message.content?.trim(),
        'INVALID_MODEL_RESPONSE', 'The model returned an empty response.', 502);
      session.messages.push(reply.message);
      if (calls.length) {
        session.pendingCalls = [...calls];
        continue;
      }
      // A text reply is the agent's actual proposal, discussion, or final response.
      session.message = reply.message.content!;
      session.status = 'ready';
      return;
    }
    throw new AppError('AGENT_LIMIT', 'The agent reached its turn limit. You can continue the conversation.', 502);
  }

  /** Validate canvas operations locally; no stored proposal constrains which node is chosen. */
  private handleTool(session: Session, call: ToolCall): boolean {
    let args: Record<string, unknown>;
    try { args = object(JSON.parse(call.arguments)); }
    catch { throw new AppError('INVALID_TOOL', 'Tool arguments must be a JSON object.'); }

    if (call.name === 'list_nodes') {
      this.onlyKeys(args, []);
      this.answer(session, call.id, { nodes: Object.values(session.canvas) });
      return false;
    }
    if (call.name === 'create_node') {
      this.onlyKeys(args, ['type', 'prompt']);
      requireValue(args.type === 'image' || args.type === 'video', 'INVALID_TOOL', 'Node type must be image or video.');
      const node: CanvasNode = { id: randomUUID(), type: args.type, prompt: text(args.prompt, 'prompt', 8_000), status: 'draft' };
      session.canvas[node.id] = node;
      this.answer(session, call.id, { node });
      return false;
    }
    requireValue(call.name === 'run_node', 'UNKNOWN_TOOL', 'This tool is not available.');
    this.onlyKeys(args, ['node_id']);
    const node = session.canvas[text(args.node_id, 'node_id', 128)];
    requireValue(node, 'NODE_NOT_FOUND', 'Node not found in this session.');
    requireValue(node.status === 'draft' || node.status === 'failed', 'NODE_NOT_RUNNABLE', 'Reuse a completed output or create a new draft.');
    const cost = PRICES[node.type];
    requireValue(session.credits >= cost, 'INSUFFICIENT_CREDITS', 'This run exceeds the available credits.');
    const approval: Approval = { id: randomUUID(), nodeId: node.id, toolCallId: call.id,
      cost, status: 'pending', attempts: 0 };
    session.approvals[approval.id] = approval;
    session.pendingApprovalId = approval.id;
    session.status = 'awaiting_approval';
    session.message = `Run this ${node.type}? Cost: ${cost} credits.`;
    return true;
  }

  /** Reject extra fields in model tools and direct HTTP controls. */
  private onlyKeys(args: Record<string, unknown>, names: string[]): void {
    requireValue(Object.keys(args).length === names.length && names.every(name => Object.hasOwn(args, name)),
      'INVALID_INPUT', `Expected only these arguments: ${names.join(', ') || 'none'}.`);
  }

  /** Every result is attached exactly once to its original pending tool call. */
  private answer(session: Session, id: string, result: Record<string, unknown>): void {
    requireValue(session.pendingCalls[0]?.id === id, 'TOOL_STATE_ERROR', 'The pending tool state is inconsistent.', 500);
    session.messages.push({ role: 'tool', toolCallId: id,
      content: JSON.stringify({ ...result, availableCredits: session.credits }) });
    session.pendingCalls.shift();
  }

  /** Complete abandoned calls before returning to the model or accepting a new user turn. */
  private cancelRemainingCalls(session: Session, message: string): void {
    while (session.pendingCalls.length) {
      this.answer(session, session.pendingCalls[0]!.id, { ok: false, reason: 'not_executed', message });
    }
  }
}
