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
test/                  Agent, HTTP and provider tests
```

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
npm test
```

Tests use scripted model replies and runner outcomes. `npm run check:llm` separately checks the live provider's tool calling.

## Current limits

- State lives in memory and is cleared when the backend restarts.
- The mock runner returns fake URLs; existing images provide prompt context, not actual video input files.
- Requests wait for generation and agent continuation; background execution is not implemented.
- Scripted tests verify backend behavior, not reliable adherence to conversational instructions.

See [PLAN.md](PLAN.md) for the detailed design.
