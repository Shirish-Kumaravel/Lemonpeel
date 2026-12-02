import { AppError } from '../shared/errors.js';
import type { Session, SessionView } from './types.js';

/** Start an isolated conversation and canvas. Server restart clears all sessions. */
export function createSession(id: string): Session {
  return {
    id, status: 'ready', message: 'Describe what you want to create.',
    credits: 100, reserved: 0, canvas: Object.create(null),
    messages: [], pendingCalls: [], approvals: Object.create(null), busy: false,
  };
}

/** Copy state so clients cannot mutate memory; an active gate exposes its direct controls. */
export function sessionView(session: Session): SessionView {
  const pending = session.pendingApprovalId ? session.approvals[session.pendingApprovalId] : undefined;
  const view: SessionView = {
    sessionId: session.id, status: session.busy ? 'processing' : session.status,
    message: session.message, credits: session.credits, reserved: session.reserved,
    canvas: Object.values(session.canvas),
    pendingApprovals: pending?.status === 'pending' ? [pending] : [],
    operations: Object.values(session.approvals),
  };
  if (pending?.status === 'pending') {
    Object.assign(view, { approvalId: pending.id, nodeId: pending.nodeId, cost: pending.cost, balance: session.credits });
  }
  return structuredClone(view);
}

/** Read-only inspection never creates a missing session. */
export function findSession(sessions: Map<string, Session>, id: string): Session {
  const session = sessions.get(id);
  if (!session) throw new AppError('SESSION_NOT_FOUND', 'Session not found. Start with a chat message.', 404);
  return session;
}
