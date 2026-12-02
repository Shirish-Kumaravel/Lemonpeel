import type { Approval, CanvasNode, Session } from '../types.js';

export type Runner = (node: CanvasNode) => Promise<string>;
export type Wait = (milliseconds: number) => Promise<void>;

/** One approved operation owns one reservation across all three runner attempts. */
export async function runApprovedNode(
  session: Session,
  approval: Approval,
  runner: Runner,
  wait: Wait,
  delays: readonly [number, number],
): Promise<Record<string, unknown>> {
  const node = session.canvas[approval.nodeId]!;
  if (session.credits < approval.cost) {
    approval.status = 'insufficient_funds';
    return { ok: false, reason: 'insufficient_credits', nodeId: node.id, attempts: 0 };
  }

  // Reserve synchronously, before the first asynchronous runner or wait.
  session.credits -= approval.cost;
  session.reserved += approval.cost;
  approval.status = 'running';
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        node.status = 'queued';
        await wait(delays[attempt - 1]!);
      }
      node.status = 'running';
      approval.attempts++;
      try {
        const output = await runner(node);
        if (!output) throw new Error('missing_output');
        node.output = output;
        node.status = 'done';
        approval.output = output;
        approval.status = 'succeeded';
        session.reserved -= approval.cost;
        return { ok: true, node: { ...node }, attempts: approval.attempts };
      } catch {
        // Provider failures consume an attempt, never another approval or charge.
      }
    }
  } catch {
    // A failed wait is also a terminal operation failure; return its result after releasing.
  } finally {
    // Also release if a wait unexpectedly fails: no abandoned reservation.
    if (approval.status !== 'succeeded') {
      session.reserved -= approval.cost;
      session.credits += approval.cost;
      node.status = 'failed';
      approval.status = 'failed';
    }
  }
  return { ok: false, reason: 'provider_error', nodeId: node.id, attempts: approval.attempts };
}
