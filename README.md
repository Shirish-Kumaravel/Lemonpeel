# LemonPeel canvas agent

A small Node.js and TypeScript HTTP backend with a terminal client. The LLM manages one conversation and chooses canvas tools. Code handles node validation, direct paid approvals, credit accounting and retries. All state stays in memory.

## Run

Use Node.js 22 or newer. On a fresh checkout, install dependencies with `npm ci`.

Fill the empty credentials in `.env`:

```dotenv
MODEL_NAME=
AZURE_CLIENT_ID=
AZURE_CLIENT_SECRET=
AZURE_OPENAI_API_APP_KEY=
```

Start the backend:

```sh
npm start
```

In another terminal in this directory:

```sh
npm run chat
```

The backend listens at `http://localhost:3000`. `.env` is ignored by Git; `.env.example` lists the settings without credentials. Restart the backend after changing settings. Restarting clears all sessions.

For GPT-6 Luna, set `MODEL_REASONING_EFFORT=none` for function tools through Chat Completions. The provider reports an actionable error if the deployment rejects reasoning with tools. See the [official model documentation](https://developers.openai.com/api/docs/models/gpt-6-luna).

## Conversation

```text
What would you like to create?
> Make a cyberpunk Mumbai street image, then turn it into a video.
```

The agent proposes an approach with prompts and costs, then asks for a go-ahead. Discuss changes naturally. A changed approach needs a later confirmation; “make it brighter and go ahead” should produce a revised proposal first.

All three canvas tools are available from the first request. The system prompt tells the LLM to present a budgeted proposal first and wait for a conversational go-ahead before using them. There is no stored plan, approval tool, plan version, fixed step order, or plan/execute mode. Each model call receives the full session conversation plus a fresh snapshot of available credits and all canvas nodes, including prompts, statuses and outputs. Earlier proposals never force abandoned work to finish.

After one conversational go-ahead, the agent creates and runs nodes one at a time, continuing after success without another chat confirmation. Existing outputs and suitable drafts can be reused. Every paid request displays a separate direct gate with the backend-owned current balance, run cost and balance after success:

```text
Available: 100 credits
This run: 10 credits
After success: 90 credits

1. Approve
2. Decline

Run this image? Cost: 10 credits.
Enter 1 or 2:
```

The number calls the gate directly. Invalid input stays local. The model never interprets the paid decision. A decline returns `{ok:false, reason:"declined", nodeId}` to the original tool call; the agent then responds naturally. You can change direction while retaining existing outputs and drafts.

Conversational review is the LLM's responsibility. **Paid approval and accounting are enforced in code**, even if the model skips its proposed approach or misreads a chat reply. A conversational go-ahead cannot spend credits by itself.

The terminal displays the actual agent reply, wraps long lines, puts the paid question last, and shows a temporary rotating `\ Working` indicator while waiting. Credits and available-output summaries appear when requested through chat, rather than after every response. Proposals retain their budgets and completed requests return their result URLs. Type `exit` to leave. Reconnect to a session while its backend is still running with `npm run chat -- <sessionId>`.

## Code map

```text
client/
  index.ts              Terminal chat, numbered run decisions and waiting indicator
server/
  index.ts              Start the localhost server
  http.ts               Three HTTP endpoints and readable errors
  config.ts             Cisco connection settings
  session.ts            Isolated memory and copied public snapshots
  types.ts              Backend session state and shared type reexports
  agent/
    controller.ts       Model → tools → results loop and paid gates
    prompts.ts          Conversation instructions and current resource snapshot
    tools.ts            list_nodes, create_node and run_node
  execution/
    runner.ts           Assignment's supplied mock generation function
    run.ts              Reserve, retry, capture or release one paid operation
  llm_provider/
    types.ts            Provider-neutral messages and model-call contract
    index.ts            The one awaited callLlm function
    cisco.ts            Authentication, SDK requests and normalized responses
    check.ts            Explicit live capability check
shared/
  config.ts             Load .env, read the port and validate numeric settings
  errors.ts             Shared validation and readable errors
  types.ts              Nodes, prices, approval receipts and public HTTP responses
test/                   Agent, credit, HTTP and provider checks
```

## Credits and execution

Each session starts with 100 available credits. An image costs 10 and a video costs 40. Draft creation and reading nodes are free. Completed outputs are reusable; generating again requires a new draft. Prompts cannot be edited through the supplied tools.

Approving a run reserves its price once. The initial attempt and two retries share that reservation, waiting 2 seconds before retry 1 and 5 seconds before retry 2. The first success captures the price once. Final failure releases it in full and reports `reason:"provider_error"` to the model.

Duplicate approval requests join or inspect the same operation, without another run, charge or model continuation. Conflicting decisions and approvals from another session are rejected. Insufficient credits prevent a paid gate from opening. An LLM error after successful generation preserves the output and captured charge.

Each assistant tool-call batch gets one result per call. Decline or runner failure closes the rest of that batch with non-execution results before the model reconsiders. This avoids carrying queued work into a changed conversation.

The supplied runner returns fake URLs. It accepts no actual input-media parameter, so existing images can supply conversational context but are not passed as image attachments to a video provider. Requests wait for generation and agent continuation; background execution remains stretch work.

## HTTP

All discussion and conversational go-aheads use the same endpoint:

```sh
curl -s http://localhost:3000/chat \
  -H 'Content-Type: application/json' \
  -d '{"sessionId":"demo","message":"Make a cyberpunk Mumbai street image, then turn it into a video"}'

curl -s http://localhost:3000/chat \
  -H 'Content-Type: application/json' \
  -d '{"sessionId":"demo","message":"Looks good, go ahead"}'
```

Use the returned `approvalId` for the direct node decision:

```sh
curl -s http://localhost:3000/approve \
  -H 'Content-Type: application/json' \
  -d '{"sessionId":"demo","approvalId":"COPY_APPROVAL_ID","approve":true}'
```

Repeat that request to verify idempotency. Use `"approve":false` to decline. Inspect current resources and receipts with:

```sh
curl -s http://localhost:3000/session/demo
```

There are no plan-approval or mode-switch actions. `/chat` takes only `{sessionId, message}`; `/approve` takes only `{sessionId, approvalId, approve}`. Pending paid decisions must be resolved before another chat message. Gate responses expose `approvalId`, `nodeId`, `cost` and `balance` directly.

## Checks

```sh
npm run check
npm test
```

Offline checks use scripted model replies and runner outcomes; they need no credentials. They verify real controller behavior and the SDK wire format. Scripted replies do not establish whether a live model will interpret a particular sentence correctly.

Live Cisco verification covered proposal → go-ahead → image success → video gate → decline → a new request, preserving the completed image and unused draft. Other live checks exposed occasional conversational mistakes: the model can combine a proposal question with a tool request, or treat an edit containing “go ahead” as permission. Those decisions now belong to the model; every paid run still requires the separate direct gate.

After filling `.env`, check the Cisco connection explicitly:

```sh
npm run check:llm
```

This checks native tool calling and tool-result continuation. The agent uses ordinary conversation and the three canvas tools. There is no provider or model fallback.

For deterministic manual demos, use `FAIL_RATE=0 npm start` for mock successes or `FAIL_RATE=1 npm start` for three failed attempts and a full release in a fresh session.

The design is recorded in [PLAN.md](PLAN.md).
