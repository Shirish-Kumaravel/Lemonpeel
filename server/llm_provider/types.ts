/** Provider-neutral messages keep SDK classes out of the rest of the application. */
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface AssistantMessage {
  role: 'assistant';
  content: string | null;
  toolCalls?: ToolCall[];
}

export type Message =
  | { role: 'system' | 'user'; content: string }
  | AssistantMessage
  | { role: 'tool'; content: string; toolCallId: string };

/** A tool schema describes an available operation; it grants no execution permission. */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** Native messages and tools are the application's complete model interface. */
export interface LlmRequest {
  messages: Message[];
  tools?: ToolDefinition[];
}

export interface LlmReply {
  message: AssistantMessage;
  usage?: { inputTokens?: number; outputTokens?: number; model?: string };
}

/** Every model invocation in the application uses this one awaited contract. */
export type CallLlm = (request: LlmRequest) => Promise<LlmReply>;
