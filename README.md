<p align="center">
  <h1 align="center">LangGraph Starter Kit</h1>
  <p align="center">
    The fastest way to build production-ready multi-agent apps with LangGraph.
    <br />
    <strong>7 patterns. 6 providers. One command.</strong>
  </p>
</p>

<p align="center">
  <a href="https://github.com/ac12644/langgraph-starter-kit/actions/workflows/ci.yml"><img src="https://github.com/ac12644/langgraph-starter-kit/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://opensource.org/licenses/Apache-2.0"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-7-3178C6.svg" alt="TypeScript" /></a>
  <a href="https://langchain-ai.github.io/langgraphjs/"><img src="https://img.shields.io/badge/LangGraph-1.5+-7C3AED.svg" alt="LangGraph" /></a>
  <a href="https://github.com/ac12644/langgraph-starter-kit/stargazers"><img src="https://img.shields.io/github/stars/ac12644/langgraph-starter-kit?style=social" alt="Stars" /></a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> &bull;
  <a href="#agent-patterns">Patterns</a> &bull;
  <a href="#llm-providers">Providers</a> &bull;
  <a href="#examples">Examples</a> &bull;
  <a href="#api-reference">API</a> &bull;
  <a href="docs/BUILDING.md">Building Guide</a> &bull;
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

---

## Why This Exists

Building multi-agent systems with LangGraph means writing the same boilerplate over and over — setting up supervisors, wiring handoff tools, configuring providers, adding persistence. This starter kit gives you all of that out of the box so you can focus on your agent logic, not infrastructure.

```bash
npx create-langgraph-app
```

**What you get:**
- Pick your LLM provider (OpenAI, Anthropic, Google, Groq, DeepSeek, or local Ollama)
- Choose which agent patterns you need
- Get a ready-to-run project with tests, types, and a Fastify server

Or clone the full kit with all 7 patterns included.

## Architecture

```mermaid
graph TD
    A[LangGraph Starter Kit] --> B["CLI Demo · npm run dev"]
    A --> C["HTTP Server · npm run dev:http"]
    A --> D[LangGraph Studio]

    B --> P
    C --> P
    D --> P

    subgraph P["7 Agent Patterns"]
        P1[Supervisor]
        P2[Swarm]
        P3[HITL]
        P4[Structured Output]
        P5[Research Agent]
        P6[RAG]
        P7[Customer Support]
    end

    subgraph F["Agent Factory"]
        F1["makeAgent()"]
        F2["makeSupervisor()"]
        F3["makeSwarm()"]
    end

    subgraph T["Tools"]
        T1[Local]
        T2[Web Search]
        T3[RAG]
        T4[Support]
        T5[MCP]
    end

    P --> L
    F --> L
    T --> L

    subgraph L["6 LLM Providers"]
        L1[OpenAI]
        L2[Anthropic]
        L3[Google]
        L4[Groq]
        L5["Ollama · local"]
        L6[DeepSeek]
    end
```

## Features

| | Feature | Description |
|---|---|---|
| **Patterns** | 7 Agent Patterns | Swarm, Supervisor, HITL, Structured Output, Research, RAG, Customer Support |
| **Modern** | v1 Agent APIs | Built on LangChain's `createAgent` with the subagents & handoffs patterns — no deprecated packages |
| **CLI** | Scaffolder | `npx create-langgraph-app` — interactive project generator |
| **Providers** | 6 LLM Providers | OpenAI, Anthropic, Google, Groq, DeepSeek, Ollama — switch with one env var |
| **Tools** | MCP Integration | Connect external tools via Model Context Protocol |
| **Server** | HTTP + SSE | Fastify server with invoke, streaming, resume, and thread history |
| **Debug** | LangGraph Studio | `langgraph.json` included for visual graph debugging |
| **Observe** | LangSmith Tracing | Full observability with one env var |
| **Persist** | Memory + Postgres | In-memory for dev, PostgreSQL-ready for production |
| **Deploy** | Docker + CI | Docker Compose with Postgres, GitHub Actions CI |
| **Test** | Offline Tests | No API key needed: tools, config, agents, request validation, offline multi-agent flows, and generated-project compilation — all with vitest |

## Quick Start

### Option A: Scaffold a new project (recommended)

```bash
npx create-langgraph-app
```

Interactive CLI — pick your provider, choose your patterns, get a project:

```
  ╔═══════════════════════════════════════╗
  ║     create-langgraph-app              ║
  ╚═══════════════════════════════════════╝

  Project name (my-langgraph-app): my-agents
  
  LLM provider?
    1. OpenAI (gpt-6-luna)
    2. Anthropic (Claude Sonnet)
    3. Google (Gemini 3.6 Flash)
    4. Groq (gpt-oss-120b)
    5. DeepSeek (deepseek-v4-flash)
    6. Ollama (local, no API key)

  Which patterns?
    1. Supervisor
    2. Swarm
    3. Human-in-the-Loop
    4. Structured Output
    5. RAG

  Done! cd my-agents && npm run dev
```

### Option B: Clone the full starter kit

```bash
git clone https://github.com/ac12644/langgraph-starter-kit.git
cd langgraph-starter-kit
npm install
cp .env.example .env    # Add your API key
npm run dev             # Run all 7 patterns
npm run dev:http        # Start HTTP server on :3000
```

## LLM Providers

Switch providers with one env var. Each has a sensible default model:

| Provider | `LLM_PROVIDER` | Default Model | API Key |
|---|---|---|---|
| **OpenAI** | `openai` | gpt-6-luna | `OPENAI_API_KEY` |
| **Anthropic** | `anthropic` | claude-sonnet-5-5 | `ANTHROPIC_API_KEY` |
| **Google** | `google` | gemini-3.6-flash | `GOOGLE_API_KEY` |
| **Groq** | `groq` | openai/gpt-oss-120b | `GROQ_API_KEY` |
| **Ollama** | `ollama` | llama3.2 | None (runs locally) |
| **DeepSeek** | `deepseek` | deepseek-v4-flash | `DEEPSEEK_API_KEY` |

```bash
# .env — just two lines to switch
LLM_PROVIDER=anthropic
ANTHROPIC_API_KEY=sk-ant-...
```

## Agent Patterns

> **Architecture note:** The `@langchain/langgraph-supervisor` and `@langchain/langgraph-swarm` packages are no longer actively maintained upstream. This kit implements the officially recommended replacements: the **subagents** pattern (a `createAgent` supervisor calling workers as tools) and the **handoffs** pattern (agents as graph nodes with `Command`-based transfer tools). Same API surface, no deprecated dependencies.

### 1. Supervisor

A central coordinator routes tasks to specialized workers. Best for: **structured workflows with clear task delegation**.

```bash
curl -X POST http://localhost:3000/supervisor/invoke \
  -H "Content-Type: application/json" \
  -d '{"messages": [{"role": "user", "content": "sum 10 and 15, then write a summary"}]}'
```

### 2. Swarm

Agents hand off to each other peer-to-peer using transfer tools. Best for: **open-ended conversations where the right agent depends on context**.

```bash
curl -X POST http://localhost:3000/swarm/invoke \
  -H "Content-Type: application/json" \
  -d '{"messages": [{"role": "user", "content": "talk to bob then add 5 and 7"}]}'
```

### 3. Human-in-the-Loop

Pauses the graph for human approval before dangerous actions. Best for: **high-stakes operations — deletions, payments, emails**.

```bash
# Trigger an action that needs approval
curl -X POST http://localhost:3000/interrupt/invoke \
  -H "Content-Type: application/json" \
  -d '{"messages": [{"role": "user", "content": "delete record rec_2"}], "thread_id": "hitl-1"}'

# Approve it ("reject" to refuse)
curl -X POST http://localhost:3000/interrupt/resume \
  -H "Content-Type: application/json" \
  -d '{"thread_id": "hitl-1", "decision": "approve"}'
```

Approval is handled by LangChain's `humanInTheLoopMiddleware`: the tools just act, and the middleware pauses before the ones listed in `interruptOn` run. When a run pauses, the response's `interrupts` array holds what it's waiting on as `{ "id", "value" }` entries (empty when it finished). Each `value.actionRequests` lists the tool calls awaiting a decision, with a `description` to show the reviewer. `/stream` sends an `{"type": "interrupt"}` event before `done`.

If the model asks for several approvals in one turn, they arrive as one interrupt with several actions. Answer each in order:

```bash
-d '{"thread_id": "hitl-1", "decision": ["approve", "reject"]}'
```

Rejecting any of them sends the model back to re-plan, and the approved ones in that batch don't run either (that's LangChain's rule). An answer can also be an object, e.g. `{"type": "reject", "message": "Not eligible"}`, which the model sees as the reason.

When more than one agent is waiting (a supervisor ran two subagents that both need approval), there is one interrupt per agent. Answer all of them by id:

```bash
-d '{"thread_id": "hitl-1", "decisions": {"<interrupt id>": "approve", "<other id>": ["approve", "reject"]}}'
```

`/resume` returns 404 for an unknown thread, 409 if the thread isn't waiting for a decision, and 400 for an answer the interrupt doesn't accept, a wrong number of answers, or a `decisions` map that skips a pending interrupt. After a 400 the thread is still paused, so you can answer again.

### 4. Structured Output

Returns typed JSON validated by Zod (in the `structuredResponse` field of the response). Best for: **extracting structured data — summaries, classifications, entities**.

```bash
curl -X POST http://localhost:3000/analyst/invoke \
  -H "Content-Type: application/json" \
  -d '{"messages": [{"role": "user", "content": "Analyze: Revenue grew 25% but churn increased 8%"}]}'
```

### 5. Research Agent

Web search + URL scraping coordinated by a supervisor. Best for: **gathering and synthesizing information from the web**.

`scrape_url` reads text, JSON and XML. It strips HTML tags before decoding common
entities and leaves JSON strings intact. HTTP errors and unsupported formats
such as PDFs return a short error message.

```bash
curl -X POST http://localhost:3000/researcher/invoke \
  -H "Content-Type: application/json" \
  -d '{"messages": [{"role": "user", "content": "Research multi-agent AI systems"}]}'
```

### 6. RAG (Retrieval-Augmented Generation)

In-memory vector store with semantic search. Best for: **answering questions about your own documents/knowledge base**.

Embeddings default from `LLM_PROVIDER`; set `EMBEDDINGS_PROVIDER=ollama` to run
RAG without an OpenAI key (e.g. `LLM_PROVIDER=deepseek` + `EMBEDDINGS_PROVIDER=ollama`).

```bash
curl -X POST http://localhost:3000/rag/invoke \
  -H "Content-Type: application/json" \
  -d '{"messages": [{"role": "user", "content": "What is the supervisor pattern?"}]}'
```

### 7. Customer Support Bot

Multi-agent support system with a router that delegates to billing, tech support, and returns specialists. Includes escalation to human operators. Best for: **customer-facing products with different support domains**.

```bash
curl -X POST http://localhost:3000/support/invoke \
  -H "Content-Type: application/json" \
  -H "X-Customer-Id: C-1002" \
  -d '{"messages": [{"role": "user", "content": "I was charged $29.99 but my plan is free. Can you help?"}]}'
```

## Streaming

Every app supports Server-Sent Events (SSE) for real-time streaming:

```bash
curl -N http://localhost:3000/supervisor/stream \
  -H "Content-Type: application/json" \
  -d '{"messages": [{"role": "user", "content": "what is 2+2?"}]}'
```

Each event is emitted as an unnamed SSE `data:` frame containing a JSON object (`data: {...}\n\n`):

| `type` | Fields | When it is sent |
|---|---|---|
| `token` | `type`, `content` (`string`), `node` (`string`), `agent` (optional `string`) | For each non-empty text chunk from an `AIMessageChunk` (empty/reasoning-only chunks are omitted) |
| `message` | `type`, `content` (`unknown`), `node` (`string`), `agent` (optional `string`) | For non-`AIMessageChunk` messages with a `content` field (such as tool outputs) |
| `interrupt` | `type`, `content` (`{ id, value }[]`), `thread_id` (`string`) | Before `done` when the run pauses for human-in-the-loop approval |
| `done` | `type`, `thread_id` (`string`) | Once the run finishes cleanly (including after an `interrupt`) |
| `error` | `type`, `content` (`string`) | When a runtime error or `RUN_TIMEOUT_MS` timeout occurs after streaming has started |

> **Error handling:** Pre-stream failures (invalid body, unknown app, or `409` when a thread already has a run in progress) return normal HTTP `4xx` JSON responses. Once the stream starts, HTTP status `200` and `Content-Type: text/event-stream` have already been sent, so any subsequent failure arrives as an `{"type": "error", "content": "..."}` event over the `200` response.

**Sample output:**

```text
data: {"type":"message","content":"4","node":"tools","agent":"math_expert"}

data: {"type":"token","content":"2 + 2","node":"model_request","agent":"math_expert"}

data: {"type":"token","content":" = 4.","node":"model_request","agent":"math_expert"}

data: {"type":"message","content":"2 + 2 = 4.","node":"tools","agent":"supervisor"}

data: {"type":"token","content":"2 + 2","node":"model_request","agent":"supervisor"}

data: {"type":"token","content":" = 4.","node":"model_request","agent":"supervisor"}

data: {"type":"done","thread_id":"d74ef90b-3254-40ff-91aa-7b636c1aea01"}
```

The exact text and token splits depend on your model. `supervisor` streams its worker's answer as well as its own, both with `node` set to `model_request`. Use `agent` (the originating agent name from LangChain metadata) to distinguish the streams. For custom graphs without that metadata the field is omitted. If you only need the supervisor's text, filter the tokens by `agent === "supervisor"`, or use `lastMessage` from `/:app/invoke` for the final answer.

**Reading the stream in JavaScript/TypeScript:**

Use `fetch` rather than `EventSource` — `EventSource` only supports `GET` requests, while `/:app/stream` is a `POST` route:

```typescript
const res = await fetch("http://localhost:3000/supervisor/stream", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    messages: [{ role: "user", content: "what is 2+2?" }],
  }),
});

if (!res.ok || !res.body) {
  throw new Error(`HTTP ${res.status}: ${await res.text()}`);
}

const reader = res.body.getReader();
const decoder = new TextDecoder();
let buffer = "";

while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });

  const frames = buffer.split("\n\n");
  buffer = frames.pop() ?? "";
  for (const frame of frames) {
    if (!frame.startsWith("data: ")) continue;
    const event = JSON.parse(frame.slice(6));
    if (event.type === "token" && event.agent === "supervisor") process.stdout.write(event.content);
    if (event.type === "error") throw new Error(event.content);
  }
}
```

## MCP Integration

Extend your agents with external tools via [Model Context Protocol](https://modelcontextprotocol.io/):

```bash
cp mcp-servers.example.json mcp-servers.json
# Edit mcp-servers.json with your MCP server configs
# Set MCP_SERVERS_PATH=./mcp-servers.json in .env
```

Supports both `stdio` (local) and `http` (remote) transports. Tools are auto-injected into swarm and supervisor apps. The example starts the official `server-everything` demo server; delete the `remote-api` entry unless you have one.

Tool names are used as-is (`echo`, not `everything_echo`), so two servers can't expose the same tool name; loading fails with an error naming the duplicate. The same goes for a tool named like a built-in one it would sit next to (`add`, `multiply`, `transfer_to_bob`). Unknown options in the config are rejected at startup.

When running in Docker, `mcp-servers.json` is intentionally kept out of the image (via `.dockerignore`) because it can contain secrets. Mount it at runtime instead:

```bash
# Standalone Docker
docker run -p 3000:3000 --env-file .env \
  -e MCP_SERVERS_PATH=/app/mcp-servers.json \
  -v "$(pwd)/mcp-servers.json:/app/mcp-servers.json:ro" \
  langgraph-starter
```

Or in `docker-compose.yml` under `services.app`:

```yaml
environment:
  - MCP_SERVERS_PATH=/app/mcp-servers.json
volumes:
  - ./mcp-servers.json:/app/mcp-servers.json:ro
```

## Observability

### LangGraph Studio

```bash
langgraph dev    # Visual graph debugging
```

### LangSmith Tracing

```env
LANGSMITH_TRACING=true
LANGSMITH_API_KEY=ls_...
LANGSMITH_PROJECT=langgraph-starter-kit
```

## API Reference

| Route | Method | Description |
|---|---|---|
| `/:app/invoke` | POST | Invoke agent, return final result |
| `/:app/stream` | POST | SSE token streaming |
| `/:app/resume` | POST | Resume paused graph (HITL); 409 if nothing is pending or the thread is already running |
| `/:app/threads/:id` | GET | Get thread state; 404 if the thread doesn't exist |
| `/:app/threads/:id/history` | GET | Paginated state history (`?limit=20`, max `100`; pass `?before=<checkpointId>` using `nextBefore` for older checkpoints); 404 if the thread doesn't exist |
| `/health` | GET | Health check |

When `API_KEY` is set, send `-H "Authorization: Bearer $API_KEY"` with every request except `/health`.

A thread runs one request at a time. A second `/invoke`, `/stream` or `/resume` on a thread that is still running gets a 409, so a double-clicked approval can't run its action twice. This is tracked in memory: if several servers share one database, send each thread to the same server or add a database lock.

Every response includes the `thread_id` (`/stream` puts it on the `interrupt` and `done` events). Pass it back to continue the conversation. If you leave it out, the server starts a new thread with a random id. Threads belong to one app, so `/support` and `/swarm` never see each other's history, even when they share a Postgres database.

`X-Customer-Id` says who is signed in. It reaches tools as `configurable.customer_id`, and each customer gets their own threads. `/support` needs it, on `/resume` too. The server trusts it, so only your own backend should set it, never a browser.

**Apps:** `swarm` `supervisor` `interrupt` `analyst` `researcher` `rag` `support`

## Examples

Real-world agent apps with full documentation:

| Example | Description | Patterns |
|---|---|---|
| **[Customer Support Bot](examples/customer-support/)** | Billing, tech support, returns routing with human escalation | Supervisor, HITL |
| **[Research Agent](examples/research-agent/)** | Web search + report writing pipeline | Supervisor |
| **[RAG Agent](examples/rag-agent/)** | Document indexing + semantic retrieval | Supervisor, RAG |

Each example has its own README with architecture diagrams, tool reference, usage examples, and customization guide.

## Project Structure

```
src/
├── config/
│   ├── env.ts              # Environment + provider validation
│   ├── llm.ts              # Multi-provider LLM factory
│   ├── embeddings.ts       # Multi-provider embeddings factory
│   └── checkpointer.ts     # Memory (dev) / Postgres (prod)
├── tools/
│   ├── local.ts            # Built-in tools (add, multiply, echo)
│   ├── web.ts              # Web search + URL scraping
│   ├── rag.ts              # Vector store + retrieval
│   ├── support.ts          # Customer support tools
│   └── mcp.ts              # MCP external tool loader
├── agents/
│   ├── factory.ts          # makeAgent() — createAgent wrapper
│   ├── supervisor.ts       # makeSupervisor() — subagents-as-tools pattern
│   ├── swarm.ts            # makeSwarm() — handoffs pattern (StateGraph)
│   ├── handoff.ts          # createHandoffTool() — Command-based transfers
│   └── persistence.ts      # Default checkpointer + store
├── apps/
│   ├── supervisor.ts       # Supervisor pattern
│   ├── swarm.ts            # Swarm pattern
│   ├── interrupt.ts        # Human-in-the-loop
│   ├── analyst.ts          # Structured output
│   ├── researcher.ts       # Research agent
│   ├── rag.ts              # RAG agent
│   └── support.ts          # Customer support bot
├── server/
│   ├── index.ts            # Startup: build apps, listen, shut down
│   ├── app.ts              # Fastify routes, auth, timeouts
│   ├── threads.ts          # Thread lookup + resume answers
│   └── validation.ts       # Request validation
├── graphs.ts               # LangGraph Studio entry points
└── index.ts                # CLI demo
examples/
├── customer-support/       # Full customer support bot docs
├── research-agent/         # Research agent docs
└── rag-agent/              # RAG agent docs
```

## Deploy

```bash
# Docker Compose (includes Postgres)
docker compose up

# Standalone Docker
docker build -t langgraph-starter .
docker run -p 3000:3000 --env-file .env langgraph-starter

# To change the port inside the container, set PORT and publish that port.
docker run -p 4000:4000 --env-file .env -e PORT=4000 langgraph-starter
```

| Platform | How |
|---|---|
| **Railway** | [Deploy](https://railway.com/new) with this repo URL |
| **Render** | Connect repo — uses `render.yaml` |
| **Docker** | `docker compose up` anywhere |

Before exposing the server, set these in `.env`:

| Variable | Default | What it does |
|---|---|---|
| `API_KEY` | unset | Every route except `/health` requires `Authorization: Bearer <key>`. Without it, anyone who can reach the server can run your agents on your API credits. |
| `LOG_LEVEL` | `info` | Request and error logs (JSON, via Fastify's logger). |
| `RUN_TIMEOUT_MS` | `120000` | Runs longer than this are aborted: `/invoke` and `/resume` return 504, `/stream` sends an `error` event. `0` disables it. |

## Adding Your Own Agent

Create a file, wire it up, done:

```typescript
// src/apps/my-agent.ts
import { getLlm } from "../config/llm";
import { makeAgent } from "../agents/factory";
import { makeSupervisor } from "../agents/supervisor";

export async function createMyApp() {
  const llm = await getLlm();

  const agent = makeAgent({
    name: "my_agent",
    llm,
    tools: [/* your tools */],
    system: "You are a helpful assistant.",
  });

  return makeSupervisor({
    subagents: [
      {
        name: "my_agent",
        description: "When the supervisor should delegate to this agent.",
        agent,
      },
    ],
    llm,
    supervisorName: "my_supervisor",
  });
}
```

Register in `src/server/index.ts` and you're live.

For the full agent-layer API — the subagents and handoffs patterns, checkpointer/interrupt rules, structured output, and offline testing — see the **[Building Guide](docs/BUILDING.md)**.

## Contributing

Contributions are welcome! Whether it's a new agent pattern, bug fix, documentation improvement, or just a typo — every bit helps.

See **[CONTRIBUTING.md](CONTRIBUTING.md)** for guidelines.

**First time contributing?** Look for issues labeled [`good first issue`](https://github.com/ac12644/langgraph-starter-kit/labels/good%20first%20issue).

## Community

- **Questions?** Open a [Discussion](https://github.com/ac12644/langgraph-starter-kit/discussions)
- **Bug?** File an [Issue](https://github.com/ac12644/langgraph-starter-kit/issues)
- **Want to contribute?** See [CONTRIBUTING.md](CONTRIBUTING.md)
- **Like it?** Give it a star — it helps others find the project

## License

[Apache License 2.0](LICENSE) — same license as LangChain. Use it freely in personal and commercial projects.
