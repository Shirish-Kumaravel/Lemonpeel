import type { ToolDefinition } from '../llm_provider/types.js';

/** The agent chooses these canvas actions; paid execution always meets the code-owned gate. */
export const TOOLS: ToolDefinition[] = [
  {
    name: 'list_nodes', description: 'Read all current canvas nodes and their available outputs.',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
  {
    name: 'create_node', description: 'Create one free draft for the agreed approach. After its result, call run_node for that node before creating the next; a draft alone is not generated media.',
    parameters: {
      type: 'object', properties: { type: { type: 'string', enum: ['image', 'video'] }, prompt: { type: 'string', minLength: 1, maxLength: 8000 } },
      required: ['type', 'prompt'], additionalProperties: false,
    },
  },
  {
    name: 'run_node', description: 'For each node in the agreed approach, call this directly to present the numbered paid approval and budget. Do not ask for an extra chat confirmation first. Accepts a draft or failed node; the gate authorizes spending.',
    parameters: {
      type: 'object', properties: { node_id: { type: 'string' } },
      required: ['node_id'], additionalProperties: false,
    },
  },
];
