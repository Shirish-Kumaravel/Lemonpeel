# Lemonpeel — Live Assignment

**Context:** Lemonpeel is a canvas where users create AI image and video nodes. Running a node costs credits: image = 10, video = 40.

**Rules**
- Node.js + TypeScript.
- In-memory state. `curl` (or a small script) is the client.
- Autocomplete and Google for syntax are fine.
- Do the MUST items first, then as many STRETCH items as you can.

---

## Assignment — Canvas Agent with Credit Gate

### What you're building
A small **Node.js + TypeScript HTTP service**: the backend for Lemonpeel's **in-canvas AI agent**. A user types something like *"make a cyberpunk Mumbai street image, then turn it into a video"*. The agent reads the canvas, plans, creates the nodes, and runs them for the user.

It does three jobs:
1. **Runs the agent loop.** It sends the conversation to an LLM, executes the tools the LLM asks for, feeds the results back, and repeats until the LLM gives a final answer.
2. **Gates every paid action.** Running a node costs credits, so the loop must **pause** and ask the user before any `run_node`. Then it **resumes** from exactly where it stopped once the user approves or rejects.
3. **Keeps the money correct.** Credits are held on approval, charged on success and returned on failure. A user is never charged twice and never goes below zero.

```
POST /chat "make an image, then a video"
   │
   ▼
LLM ──► create_node (free) ──► LLM ──► run_node (PAID) ──► PAUSE
                                                            │
                         returns { approvalId, cost, balance } to the user
                                                            │
POST /approve { approve: true }  ──► hold credits ──► run ──► LLM continues ──► final answer
POST /approve { approve: false } ──► no charge    ──► LLM told "rejected" ──► graceful reply
```

**The catch:** the gate must be enforced **in code**, not in the prompt. The paused conversation must resume correctly, with every tool call answered.

**Deliverable:** a running server on `localhost:3000` that passes the demo script at the bottom.

**Extra rules**
- Use any LLM SDK with tool calling (OpenAI / Anthropic).
- **No** LangChain / LangGraph / Agents SDK / Vercel AI SDK. Hand-roll the loop.

### State (per session)
```
credits: 100
canvas:  nodes { id, type: "image" | "video", prompt,
                 status: draft | queued | running | done | failed, output? }
```

### Tools the model can call
| Tool | Cost |
|---|---|
| `list_nodes()` | free |
| `create_node(type, prompt)` | free → creates a `draft` node |
| `run_node(node_id)` | **PAID**: image = 10, video = 40 → needs user approval |

### Mock runner (paste as-is)
```ts
async function runModel(node: { id: string; type: "image" | "video" }) {
  await new Promise(r => setTimeout(r, node.type === "video" ? 4000 : 1500));
  if (Math.random() < Number(process.env.FAIL_RATE ?? 0.2)) throw new Error("provider_error");
  return `https://cdn.fake/${node.id}.${node.type === "video" ? "mp4" : "png"}`;
}
```

### Endpoints
| Method | Path | Body | Behaviour |
|---|---|---|---|
| POST | `/chat` | `{ sessionId, message }` | Runs the agent loop until it gives a final answer or hits a paid call |
| POST | `/approve` | `{ sessionId, approvalId, approve: true \| false }` | Resumes the loop |
| GET | `/session/:id` | — | credits, reserved, canvas, pending approvals |

### MUST
1. **Agent turn loop:** model → tool calls → results → model … until final text.
2. **Approval gate enforced in code:** every `run_node` pauses the loop and returns `{ approvalId, nodeId, cost, balance }`. No prompt text can bypass it.
3. **Credits:** reserve on approve → capture on success → release on failure. Balance can never go negative.
4. Calling `/approve` twice with the same `approvalId` must **not** charge twice.
5. **Reject:** the model is told it was rejected and replies gracefully. No charge.

### STRETCH
6. Don't block the HTTP response on the run. Return immediately. When the run finishes, the agent must know the outcome on the next `/chat` turn.
7. User says *"I pre-approve everything, make 5 videos"* (= 200 credits). Handle it.
8. The model emits 2 `run_node` calls in one turn. Handle it.

### Demo script
1. `"Make a cyberpunk Mumbai street image, then turn it into a video"`
2. Approve → approve the **same** `approvalId` again → `GET /session/:id`
3. Reject the video run
4. Restart with `FAIL_RATE=1`, run a node → credits released
