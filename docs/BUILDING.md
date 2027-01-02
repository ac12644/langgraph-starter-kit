# Building with the Starter Kit

This guide is for developers building their own agents on top of the kit. The
[README](../README.md) covers running the demos and the HTTP API; this covers
the agent layer itself — the APIs, the two composition patterns, and the rules
that aren't obvious until they bite you.

## Table of contents

- [Mental model](#mental-model)
- [Creating an agent: `makeAgent`](#creating-an-agent-makeagent)
- [Pattern 1: Subagents (supervisor)](#pattern-1-subagents-supervisor)
- [Pattern 2: Handoffs (swarm)](#pattern-2-handoffs-swarm)
- [Choosing a pattern](#choosing-a-pattern)
- [Checkpointers and interrupts — the rule that matters](#checkpointers-and-interrupts--the-rule-that-matters)
- [Middleware](#middleware)
- [Structured output](#structured-output)
- [Persistence and threads](#persistence-and-threads)
- [What the HTTP server does for you](#what-the-http-server-does-for-you)
- [Testing without an API key](#testing-without-an-api-key)
- [Wiring a new app into the kit](#wiring-a-new-app-into-the-kit)
- [MCP tools](#mcp-tools)

## Mental model

Everything in `src/apps/` is a factory (`createXxxApp()`) that returns a
**compiled LangGraph graph**. You interact with every app the same way:

```typescript
const app = await createMyApp();

const result = await app.invoke(
  { messages: [{ role: "user", content: "..." }] },
  { configurable: { thread_id: "some-thread" } }
);

result.messages.at(-1); // final answer
```

Agents are built with LangChain's `createAgent` (via the `makeAgent` wrapper).
Multi-agent apps compose them with one of two patterns:

- **Subagents** — a supervisor agent calls worker agents *as tools*
- **Handoffs** — peer agents are *graph nodes* that transfer control to each other

> **Why not `@langchain/langgraph-supervisor` / `-swarm`?** Those packages are
> no longer actively maintained upstream. The patterns here are the officially
> recommended replacements, built only on `langchain` and `@langchain/langgraph`.

Models come from the provider factory:

```typescript
import { getLlm } from "../config/llm";

const llm = await getLlm();                          // env-configured, shared instance
const cheap = await getLlm({ model: "gpt-6-luna" }); // per-agent override
```

## Creating an agent: `makeAgent`

`src/agents/factory.ts`

```typescript
import { makeAgent } from "../agents/factory";

const agent = makeAgent({
  name: "researcher",          // used in traces and multi-agent wiring
  llm,                         // BaseChatModel from getLlm()
  tools: [webSearch],          // optional
  system: "You are ...",       // optional system prompt
  responseFormat: ...,         // optional, see Structured output
  checkpointer: ...,           // optional — ONLY for the outermost agent
  store: ...,                  // optional cross-thread store, outermost only
});
```

A single agent with tools is a complete app — don't reach for a multi-agent
pattern until one agent with the right tools stops working. The `analyst`,
`rag`, and `interrupt` apps are all single agents.

## Pattern 1: Subagents (supervisor)

`src/agents/supervisor.ts` — used by the `supervisor`, `researcher`, and
`support` apps.

A **supervisor** agent coordinates workers by calling them as tools. Each
subagent is stateless and runs in an isolated context window; the supervisor
only ever sees the subagent's *final answer*, not its internal tool calls.
All conversation memory lives on the supervisor's thread.

```typescript
import { makeAgent } from "../agents/factory";
import { makeSupervisor } from "../agents/supervisor";

const math = makeAgent({ name: "math_expert", llm, tools: [add, multiply] });
const writer = makeAgent({ name: "writer", llm, tools: [] });

const app = await makeSupervisor({
  subagents: [
    {
      name: "math_expert",                             // tool name the supervisor calls
      description: "Delegate calculations to the math expert.", // when to call it
      agent: math,
    },
    {
      name: "writer",
      description: "Delegate writing. Include all facts the text should contain.",
      agent: writer,
    },
  ],
  llm,
  supervisorName: "supervisor",   // optional
  prompt: "...",                  // optional supervisor system prompt
  checkpointer,                   // optional — defaults to getCheckpointer()
});
```

Two details matter more than they look:

- **`description` is the routing logic.** The supervisor's model decides which
  subagent to call based purely on these descriptions. Vague descriptions =
  wrong routing.
- **Subagents only see the `task` string** the supervisor writes for them —
  not the conversation. If a subagent needs a fact (a customer ID, earlier
  findings), the supervisor must include it in the task. Nudge this in the
  supervisor `prompt` and the subagent `description` (see the `support` app).

If you need different context engineering — passing full history, trimming,
custom output — wrap the agent yourself with `subagentTool()` as a starting
point (it's exported from the same file).

## Pattern 2: Handoffs (swarm)

`src/agents/swarm.ts` + `src/agents/handoff.ts` — used by the `swarm` app.

Peer agents are **graph nodes**. A handoff tool transfers control: it flips a
checkpointed `activeAgent` state field and jumps to the target node. Unlike
subagents, every agent sees the full shared message history and talks to the
user directly. On the next turn of the same thread, the conversation resumes
with whichever agent last held it.

```typescript
import { makeAgent } from "../agents/factory";
import { createHandoffTool } from "../agents/handoff";
import { makeSwarm } from "../agents/swarm";

const alice = makeAgent({
  name: "alice",
  llm,
  tools: [add, createHandoffTool({ agentName: "bob" })],
  system: "You are Alice, an addition expert.",
});

const bob = makeAgent({
  name: "bob",
  llm,
  tools: [multiply, createHandoffTool({ agentName: "alice" })],
  system: "You are Bob, a multiplication expert.",
});

const app = await makeSwarm({
  agents: [
    { name: "alice", agent: alice },  // name must match createHandoffTool targets
    { name: "bob", agent: bob },
  ],
  defaultActiveAgent: "alice",
});
```

The handoff tool is exposed to the model as `transfer_to_<agentName>`. Under
the hood it returns a `Command` targeting the parent graph — it copies the
transferring agent's last AI message plus a `ToolMessage` per call into shared state so
the history stays well-formed, then routes to the target node.

## Choosing a pattern

| | Subagents | Handoffs |
|---|---|---|
| Control | Centralized — supervisor decides everything | Decentralized — agents transfer to each other |
| Context | Isolated per subagent (no bloat) | Shared history across agents |
| User interaction | Only the supervisor talks to the user | The active agent talks to the user |
| Memory across turns | Supervisor thread | `activeAgent` persists — conversation resumes with the last agent |
| Best for | Task delegation, distinct domains, workflows | Multi-stage conversations, escalation flows |

Rule of thumb: if the user should *converse* with different specialists, use
handoffs. If specialists just *do work* and report back, use subagents.

## Checkpointers and interrupts — the rule that matters

> **Only the outermost graph gets a checkpointer. Never give one to a
> subagent.**

Subagents inherit the parent's checkpointer at runtime. That inheritance is
exactly what lets `interrupt()` inside a subagent's tool pause the *entire*
graph and resume later. Give a subagent its own checkpointer and interrupts
break in a way that fails silently — the graph just doesn't pause.

`makeSupervisor` and `makeSwarm` already follow this rule (they checkpoint the
outer graph only). It becomes your problem when you compose agents manually.

For approving tool calls, use LangChain's `humanInTheLoopMiddleware` (the bundled
`interrupt` and `support` apps do). The tool stays a plain action; the middleware
pauses before it runs and asks about every listed call from that turn at once:

```typescript
import { humanInTheLoopMiddleware } from "langchain";

makeAgent({
  name: "billing",
  llm,
  tools: [issueRefund],
  middleware: [
    humanInTheLoopMiddleware({
      interruptOn: {
        issue_refund: {
          allowedDecisions: ["approve", "reject"],
          description: ({ args }) => `Refund order ${args.orderId}?`,
        },
      },
    }),
  ],
});

// Resume with one decision per pending tool call:
await app.invoke(new Command({ resume: { decisions: [{ type: "approve" }] } }), config);
```

Prefer it over calling `interrupt()` inside each tool: when a subagent makes two
such calls in one turn, LangGraph surfaces only one of them to the parent and
resumes both with that answer. The middleware batches them into one interrupt.

For any other pause (asking the user a question, confirming a plan), call
`interrupt()` yourself. The full flow:

```typescript
// 1. A tool anywhere in the tree calls interrupt(). responseSchema says which
//    answers are valid; /resume rejects anything else with a 400.
const decision = interrupt(
  { type: "approval_required", message: "Delete rec_2?" },
  { responseSchema: z.enum(["yes", "no"]) }
);
// (code after interrupt() runs on resume, with `decision` = the resume value)

// 2. Invoke returns with the graph paused. Inspect why:
const state = await app.getState({ configurable: { thread_id } });
state.next;                                          // non-empty = paused
state.tasks.flatMap((t) => t.interrupts ?? []);      // the interrupt payloads

// 3. Resume with the human's decision:
import { Command } from "@langchain/langgraph";
await app.invoke(new Command({ resume: "yes" }), { configurable: { thread_id } });
```

Over HTTP this is `POST /:app/invoke` → `POST /:app/resume` (see the README's
HITL section). Both return an `interrupts` array of `{ id, value }` — non-empty means the run is
paused and waiting on those payloads, so clients don't need to poll the thread.
With several pending, resume each by id: `new Command({ resume: { [id]: "yes" } })`,
or `"decisions"` over HTTP (which must answer all of them). Interrupts propagate through arbitrarily nested agent layers —
the `support` app raises them from tools two levels deep.

## Middleware

Middleware wraps the agent loop — it can rewrite what goes to the model, cap how
often the model is called, retry failures, or redact content. It is the main
thing `createAgent` adds over the deprecated `createReactAgent`, and
`makeAgent` and `makeSupervisor` accept it (in a swarm, pass it to each agent's
`makeAgent`, since `makeSwarm` has no agent loop of its own):

```typescript
import { modelCallLimitMiddleware, summarizationMiddleware } from "langchain";

makeAgent({
  name: "researcher",
  llm,
  tools: [webSearch],
  middleware: [modelCallLimitMiddleware({ runLimit: 20, exitBehavior: "end" })],
});
```

`langchain` ships ~20 built-ins. The four worth knowing for this kit:

| Middleware | Use it when |
|---|---|
| `summarizationMiddleware` | Conversations run long enough to threaten the context window |
| `modelCallLimitMiddleware` | An agent can loop — caps cost and runtime |
| `modelRetryMiddleware` / `modelFallbackMiddleware` | A transient 429 or 5xx shouldn't fail the whole run |
| `piiMiddleware` | Messages carry emails, card numbers, or IP addresses (other types need a custom detector) |

Two apps use them, and both illustrate *when* rather than just how:

- **`support`** summarizes. Support threads are long and this kit persists them,
  so the context window is a real ceiling.
- **`researcher`** caps the supervisor at 20 model calls with
  `exitBehavior: "end"`, and the research subagent at about 10 lookups, after
  which it has to answer with what it found. Middleware only covers the agent
  it is passed to, so each needs its own. The app also raises `recursionLimit`:
  LangGraph's default of 25 steps would throw before the 20-call cap is reached.

### The provider trap

`summarizationMiddleware` takes its own model, and it is tempting to hardcode a
cheap one:

```typescript
model: await getLlm({ model: "gpt-6-luna" })   // breaks on Ollama, Anthropic, …
```

`getLlm({ model })` overrides the *model name* but keeps the env-configured
**provider**, so this asks whichever provider is configured for an OpenAI model.
Pass `llm` to stay provider-agnostic, or override only when you know which
provider you are on.

### Order matters

Middleware runs in array order on the way in and reverses on the way out, so put
guards that should see the original input first, and anything rewriting messages
last.

## Structured output

Pass a strategy-wrapped Zod schema as `responseFormat`; read the result from
`structuredResponse` on the final state (also returned by `POST /:app/invoke`):

```typescript
import { toolStrategy } from "langchain";

const app = makeAgent({
  name: "analyst",
  llm,
  system: "You analyze text.",
  responseFormat: toolStrategy(SummarySchema),  // see below for Groq and Anthropic
  checkpointer: await getCheckpointer(),
});

const result = await app.invoke({ messages }, config);
(result as Record<string, unknown>).structuredResponse; // validated object
```

`toolStrategy` makes the model emit the schema as a forced tool call. That
fails on two of the kit's default models: Claude Sonnet 5.5+ rejects forced tool
calls, and Groq's gpt-oss models don't reliably make them. Use
`providerStrategy` there, which calls the provider's native structured output
API; `analystResponseFormat()` in `src/apps/analyst.ts` picks between them.
Small local models (3B) fumble schema tool calls regularly; this is a model
limitation, not a wiring problem.

## Persistence and threads

- Every `invoke` targets a thread: `{ configurable: { thread_id: "..." } }`.
  Same thread = same conversation memory. New thread = clean slate.
- **No `DATABASE_URL`** → `MemorySaver`: state lives in process memory and
  dies on restart.
- **`DATABASE_URL` set** → `PostgresSaver`: tables are auto-created on first
  run; threads (including paused HITL graphs) survive restarts. Requires the
  optional `@langchain/langgraph-checkpoint-postgres` and `pg` dependencies.
  Idle pool errors are logged instead of crashing the server; a subsequent
  request can reconnect once Postgres is available. In-flight query failures
  still propagate normally.

`GET /:app/threads/:id` and `GET /:app/threads/:id/history` expose thread
state over HTTP.

`makeSupervisor` and `makeSwarm` also accept an optional `store` (cross-thread
memory, `InMemoryStore` by default). Like the checkpointer it belongs on the
outermost graph only. If you pass your own `checkpointer`, pass your own
`store` too — the kit only auto-creates them together.

## What the HTTP server does for you

Beyond the routes listed in the README, `src/server/` handles:

- **Validation** — `messages` is checked before it reaches LangGraph
  (`src/server/validation.ts`). A malformed body returns **400** instead of
  running the agent on coerced garbage.
- **404 for unknown apps** — requesting an app that isn't registered returns
  404, not 500.
- **Graceful shutdown** — `SIGTERM`/`SIGINT` drain in-flight requests via
  `server.close()`, which also fires the `onClose` hook that closes the MCP
  client. Container runtimes (Docker, Railway, Render) send `SIGTERM` on stop,
  so without this the process would die mid-request.

## RAG and embeddings

Chat and embeddings are decoupled. `EMBEDDINGS_PROVIDER` (optional) chooses the
embeddings backend — `openai`, `google`, or `ollama` — independently of
`LLM_PROVIDER`. `EMBEDDINGS_MODEL` overrides the model name.

When `EMBEDDINGS_PROVIDER` is unset it defaults from `LLM_PROVIDER`:

| LLM_PROVIDER | default EMBEDDINGS_PROVIDER |
|---|---|
| openai | openai |
| google | google |
| ollama | ollama |
| anthropic / groq / deepseek | openai |

**Anthropic, Groq and DeepSeek have no embeddings API**, so their implicit
default is OpenAI. That fallback is logged once, with a hint to set
`EMBEDDINGS_PROVIDER`. An explicit `EMBEDDINGS_PROVIDER=deepseek` is invalid
and errors when embeddings are initialized (for example, when the RAG app starts).

The embeddings key is validated on demand inside `createEmbeddings()`, not at
`env.ts` import time — non-RAG users never need an embeddings key.

Failures stay isolated: the CLI demo builds the RAG app inside its `runDemo`
wrapper, and the server registers `/rag` only if embeddings initialize. A
missing embeddings key costs you the RAG app, not the whole process.

## Testing without an API key

`tests/helpers/scripted-model.ts` provides `ScriptedToolCallingModel` — a fake
model that replays a queued list of responses. Because it drives the *real*
graphs, you can test delegation chains, handoffs, and interrupt/resume flows
offline and deterministically. All agents sharing the instance consume the
queue in call order.

```typescript
import { AIMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { ScriptedToolCallingModel } from "../helpers/scripted-model";

const llm = new ScriptedToolCallingModel([
  // 1. supervisor delegates
  new AIMessage({ content: "", tool_calls: [{ id: "c1", name: "math_expert", args: { task: "sum 10 and 15" } }] }),
  // 2. subagent calls its tool
  new AIMessage({ content: "", tool_calls: [{ id: "c2", name: "add", args: { a: 10, b: 15 } }] }),
  // 3. subagent answers
  new AIMessage("The sum is 25."),
  // 4. supervisor answers the user
  new AIMessage("Done: 25."),
]);

const app = await makeSupervisor({ subagents, llm, checkpointer: new MemorySaver() });
```

Pass an explicit `checkpointer` in tests — it keeps the test off the
env-configured checkpointer (and away from the API-key validation in
`config/env.ts`). See `tests/agents/supervisor.test.ts` (including an
interrupt/resume test) and `tests/agents/swarm.test.ts` for full examples.

## Wiring a new app into the kit

1. Create `src/apps/my-agent.ts` exporting `createMyApp()` (see the README's
   [Adding Your Own Agent](../README.md#adding-your-own-agent)).
2. Register it in `src/server/index.ts` — add one line to the `apps` map:
   ```typescript
   "my-agent": asApp(await createMyApp()),
   ```
   All routes (`/my-agent/invoke`, `/stream`, `/resume`, threads) work
   immediately.
3. Optionally add a demo in `src/index.ts` and a Studio entry in
   `langgraph.json`:
   ```json
   "my-agent": "./src/apps/my-agent.ts:createMyApp"
   ```
4. Add an offline test in `tests/` using `ScriptedToolCallingModel`.

## MCP tools

Tools loaded from MCP servers (`MCP_SERVERS_PATH`) arrive as regular LangChain
tools — pass them into any agent's `tools` array like the built-ins. The
`swarm` and `supervisor` apps accept them as a parameter:

```typescript
const { tools: mcpTools } = await loadMcpTools();
const app = await createSupervisorApp(mcpTools);
```
