# LemonPeel Canvas Agent

A Node.js and TypeScript HTTP backend with a terminal client. An LLM uses canvas tools to create and run image/video nodes, while the backend enforces paid approvals and credit accounting. Media generation uses the assignment's mock runner.

## Run

Requires Node.js 22 or newer.

```sh
npm ci
npm start
```

In another terminal:

```sh
npm run chat
```

The backend runs at `http://localhost:3000`. Type `exit` to leave the client. Reconnect to an existing session with `npm run chat -- <sessionId>`.

## How it works

1. Describe what you want. The agent is instructed to propose the full approach, prompts and budget before using tools.
2. Discuss changes or give a conversational go-ahead.
3. The agent creates and runs nodes using `list_nodes`, `create_node` and `run_node`.
4. Every paid run pauses at a separate numbered approval showing the prompt, cost and remaining budget. Enter `1` to approve or `2` to decline.
5. Results return to the agent so it can continue the request or discuss a decline/failure.

Each model call receives the conversation, current canvas and available credits. Conversational planning is prompt-guided; paid approval and accounting are enforced in code.

## Credits

Each session starts with **100 credits**. Images cost **10** and videos cost **40**; listing nodes and creating drafts are free.

- Approval reserves the cost; success captures it; final failure refunds it.
- Up to two automatic retries share the same reservation.
- Declines cost nothing. Duplicate approvals cannot run or charge twice.
- Unaffordable runs are blocked, and completed outputs remain available for reuse.

## Project structure

```text
client/                Terminal chat and numbered approvals
server/
  agent/               Model/tool loop, instructions and tool definitions
  execution/           Mock runner, retries and credit accounting
  llm_provider/        Shared callLlm interface and Cisco adapter
  http.ts              HTTP routes
  session.ts           In-memory session state
shared/                Public types, configuration helpers and errors
```

## Controller and state

`AgentController` coordinates HTTP requests, the LLM, canvas tools, and paid approvals. Each conversation has its own session in memory.

**What it stores**

```text
AgentController
├── sessions: session ID → Session
│   └── Session
│       ├── credits / reserved       Available and held credits
│       ├── canvas                   Nodes, prompts, statuses, outputs
│       ├── messages                 Conversation and tool results
│       ├── pendingCalls             Tool calls waiting to be handled
│       ├── approvals                Recorded decisions and run outcomes
│       ├── pendingApprovalId        Current paid gate, if any
│       └── status / message / busy  Activity, displayed reply, write lock
│
└── operations: approval ID → in-flight request
    Allows duplicate approvals to await the same operation
```

Proposals and conversational go-aheads live in `messages`. The controller stores no separate plan or execution phase.

**How requests flow**

```mermaid
flowchart TD
    Chat["POST /chat → chat()"] --> Loop["advance(): call LLM with history and current state"]
    Loop --> Response{"Model response"}

    Response -->|Text| Reply["Return assistant reply"]

    Response -->|list_nodes or create_node| Free["Execute tool and record its result"]
    Free --> Loop

    Response -->|run_node| Gate["Keep tool call pending<br/>Create approval and return gate"]

    Gate --> Approve["POST /approve → approve()"]
    Approve --> Decision{"User decision"}
    Decision -->|Approve| Run["Reserve credits → run<br/>Capture on success or refund on failure"]
    Decision -->|Decline| Decline["Record decline; no charge"]

    Run --> Result["Answer the original tool call"]
    Decline --> Result
    Result --> Loop
```

At a paid gate, the original `run_node` call stays pending. Approval or decline supplies its result using the same tool-call ID, allowing the conversation to continue correctly.

After a decline or final runner failure, remaining queued calls receive `not_executed` results before the LLM reconsiders.

Only one modifying request runs per session at a time. Recorded decisions and in-flight operations prevent duplicate execution and charges.

`GET /session/:id` returns a copied public snapshot without calling the LLM. Its `operations` field contains approval receipts; the controller's private `operations` map tracks in-flight requests.

## HTTP API

| Method | Endpoint | Input / purpose |
| --- | --- | --- |
| POST | `/chat` | `{sessionId, message}` — conversation and tool execution |
| POST | `/approve` | `{sessionId, approvalId, approve}` — direct boolean run decision |
| GET | `/session/:id` | Inspect credits, reservations, nodes and approvals |

A paid gate returns `approvalId`, `nodeId`, `cost` and `balance`. Resolve it before sending another chat message.

## Checks

```sh
npm run check
```

`npm run check:llm` separately checks the live provider's tool calling.

## Current limits

- State lives in memory and is cleared when the backend restarts.
- The mock runner returns fake URLs; existing images provide prompt context, not actual video input files.
- Requests wait for generation and agent continuation; background execution is not implemented.
