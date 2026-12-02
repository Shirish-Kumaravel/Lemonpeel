# LemonPeel system design

The LLM owns conversational proposals, go-aheads and tool selection. The backend owns the canvas, the pending native tool calls, numbered paid approvals and credit accounting. It stores no plans or step bindings.

## Flow

```mermaid
flowchart TD
    U[User message] --> A[LLM with conversation and current canvas / credits]
    A --> P[Proposed approach and go-ahead question]
    P --> U
    A --> L[list_nodes]
    A --> C[create_node]
    L --> A
    C --> A
    A --> R[run_node]
    R --> G[Direct numbered approval]
    G -->|Approve| X[Reserve / run / capture or release]
    G -->|Decline| D[Result: declined]
    X --> A
    D --> A
    A --> F[Actual conversational response or output URLs]
```

## Model context and behavior

Every call goes through the one awaited `callLlm` function. It receives current available credits, fixed prices, every canvas node with its prompt/status/output, and the full session history including the latest user message or tool result.

The latest resource snapshot overrides historical balances or outcomes in conversation. Receipts remain outside that snapshot. Completed outputs, unused drafts and failed nodes remain available when the user changes direction.

For a new goal or modification, the agent proposes useful actions, prompts and a budget, then asks for a separate go-ahead. It interprets natural language and tracks that agreement through conversation. No model-facing proposal or approval tool exists. There is no version, approved-step cursor, dependency graph or forced completion of old proposals.

Every agent call includes all three tool definitions with tool_choice=auto. Proposal-first behavior and go-aheads are managed through the prompt and conversation, without a first-turn capability restriction. The model's prompt explicitly describes each tool's arguments, costs, results and approval behavior. Paid execution always meets the separate code-enforced gate.

On one conversational go-ahead, the agent creates and runs one node at a time, continuing after success without another chat confirmation. Each numbered gate displays the current balance, run cost and projected balance after success from backend values. A decline or exhausted failure returns control to conversation; a later resume/retry request uses the unfinished draft or failed node without redoing completed work. Ordinary questions remain ordinary conversation.

Conversational agreement is prompt-guided. The backend independently enforces every paid decision regardless of model behavior.

## Tools

| Tool | Backend responsibility |
| --- | --- |
| `list_nodes()` | Return this session's current nodes and outputs |
| `create_node(type, prompt)` | Validate image/video type and prompt; create a free draft |
| `run_node(node_id)` | Validate ownership, runnable status and affordability; open a numbered gate |

The model may choose any relevant draft or failed node without matching a previous proposal. Completed nodes supply reusable outputs; generating again requires a new draft. There is no edit operation. The assignment's mock runner has no media-input parameter.

## Paid approvals and money

The terminal's `1` / `2` decision maps directly to `/approve` with a boolean, approval ID and session ID. Other input stays local. Conversation never substitutes for this decision.

One approved operation reserves 10 image credits or 40 video credits before asynchronous work. It allows the initial runner attempt plus two retries, waiting 2 seconds and then 5 seconds. Success captures once; final failure releases once. Decline never reserves funds or invokes the runner.

Approval receipts and in-flight promises prevent duplicate runs, charges and model continuations. Reversing a recorded decision conflicts. Foreign-session approval IDs are rejected. Available credits never go negative, and a later LLM failure cannot undo a successful run's captured charge or output.

## Conversation and tool-call integrity

The model/tool loop executes native calls in order until it reaches text or a paid gate. A gate keeps the original call pending. Its decision supplies exactly one result with the original call ID.

After decline or final runner failure, remaining calls from that batch receive explicit `not_executed` results before another model call. The model then sees the outcome and can reconsider. No canned pause/resume dialogue or fixed workflow is imposed.

Only one modifying request per session can run at a time. Duplicate decisions are recognized before the busy check. The bounded loop closes leftover calls before accepting a new user message after an interrupted turn.

## HTTP and terminal

The terminal starts in `client/index.ts`. The backend starts in `server/index.ts`, with HTTP handling in `server/http.ts`, session memory in `server/session.ts` and internal session types in `server/types.ts`. Agent, execution and provider modules live under `server/agent/`, `server/execution/` and `server/llm_provider/`. Public API types, environment helpers and readable errors live in `shared/`; tests remain in `test/`.

- `POST /chat {sessionId, message}` handles every conversational request.
- `POST /approve {sessionId, approvalId, approve}` directly resolves one node gate.
- `GET /session/:id` returns copied canvas, balance, pending approvals and receipts.

Session status describes only activity: ready, processing or awaiting approval. The terminal displays the agent's actual text and numbered gates. Credit and available-output summaries are requested through chat; proposals retain their budgets and completed requests return their result URLs. Questions appear last; a transient `\ Working` indicator is cleared before responses. Input starts after the opening question on a new `> ` line.

All state is in memory. Server restart clears sessions. Background execution remains stretch work; the supplied mock runner is unchanged.

## Verification

Offline checks cover fresh state and shared history, changed goals with unfinished drafts, draft reuse, sequential and batched gates, direct decisions, duplicate/concurrent submissions, all retry outcomes, insufficient funds, foreign nodes and approvals, copied inspection state, tool-call recovery and committed charges across LLM failures.

Live model checks separately exercise conversational proposals, edits, go-aheads, image-to-video continuation and changing direction after a decline. Terminal checks exercise numeric routing, readable replies and the temporary waiting indicator.
