/** Prices are enforced by code, independently of what the model says. */
export const PRICES = { image: 10, video: 40 } as const;
export type NodeType = keyof typeof PRICES;

/** The canvas is the durable resource within an in-memory session. */
export interface CanvasNode {
  id: string;
  type: NodeType;
  prompt: string;
  status: 'draft' | 'queued' | 'running' | 'done' | 'failed';
  output?: string;
}

/** One numbered decision owns one run, including retries and duplicate HTTP requests. */
export interface Approval {
  id: string;
  nodeId: string;
  toolCallId: string;
  cost: number;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'declined' | 'insufficient_funds';
  decision?: boolean;
  attempts: number;
  output?: string;
}

/** Public snapshots exclude the internal conversation and unfinished tool-call queue. */
export interface SessionView {
  sessionId: string;
  status: 'ready' | 'processing' | 'awaiting_approval';
  message: string;
  credits: number;
  reserved: number;
  canvas: CanvasNode[];
  pendingApprovals: Approval[];
  operations: Approval[];
  approvalId?: string;
  nodeId?: string;
  cost?: number;
  balance?: number;
  operation?: Approval;
  error?: { code: string; message: string };
}
