import type { Message, ToolCall } from './llm_provider/types.js';
import type { Approval, CanvasNode, SessionView } from '../shared/types.js';

// Public API types are shared; internal conversation memory stays on the server.
export { PRICES } from '../shared/types.js';
export type { Approval, CanvasNode, NodeType, SessionView } from '../shared/types.js';

/** Proposals and conversational go-aheads live in messages, not a separate workflow. */
export interface Session {
  id: string;
  status: SessionView['status'];
  message: string;
  credits: number;
  reserved: number;
  canvas: Record<string, CanvasNode>;
  messages: Message[];
  pendingCalls: ToolCall[];
  approvals: Record<string, Approval>;
  pendingApprovalId?: string;
  busy: boolean;
}

