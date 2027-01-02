#!/usr/bin/env node

import * as readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import * as fs from "node:fs";
import * as path from "node:path";
import { execSync } from "node:child_process";
import { pathToFileURL } from "node:url";

// ── Helpers ──────────────────────────────────────────────────────────────────

const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const GREEN = "\x1b[32m";
const CYAN = "\x1b[36m";
const YELLOW = "\x1b[33m";
const RESET = "\x1b[0m";

function banner() {
  console.log(`
${BOLD}${CYAN}  ╔═══════════════════════════════════════╗
  ║     create-langgraph-app              ║
  ║     Multi-agent starter in seconds    ║
  ╚═══════════════════════════════════════╝${RESET}
`);
}

async function ask(
  rl: readline.Interface,
  question: string,
  defaultVal?: string
): Promise<string> {
  const suffix = defaultVal ? ` ${DIM}(${defaultVal})${RESET}` : "";
  const answer = await rl.question(`${BOLD}${question}${suffix}: ${RESET}`);
  return answer.trim() || defaultVal || "";
}

/**
 * The options an answer picks, as indexes, each once and in the order typed.
 * Null when the answer is not one: a word, a number that is not on the list,
 * or a list with such a part in it. An empty answer is the caller's default.
 */
export function parseChoice(
  answer: string,
  count: number,
  multi = false
): number[] | null {
  const picked: number[] = [];
  for (const part of multi ? answer.split(",") : [answer]) {
    const text = part.trim();
    if (!/^\d+$/.test(text)) return null;
    const index = Number(text) - 1;
    if (index < 0 || index >= count) return null;
    if (!picked.includes(index)) picked.push(index);
  }
  return picked;
}

export async function choose(
  rl: Pick<readline.Interface, "question">,
  question: string,
  options: { value: string; label: string }[],
  multi = false
): Promise<string[]> {
  console.log(`\n${BOLD}${question}${RESET}`);
  for (let i = 0; i < options.length; i++) {
    console.log(`  ${DIM}${i + 1}.${RESET} ${options[i].label}`);
  }

  const prompt = multi
    ? `${DIM}Enter numbers separated by commas (e.g. 1,2,3): ${RESET}`
    : `${DIM}Enter number: ${RESET}`;
  // A wrong answer is asked again: taking the default for it would build a
  // project the user did not choose, without a word.
  for (;;) {
    const answer = (await rl.question(prompt)).trim();
    if (answer === "") {
      return multi ? options.map((o) => o.value) : [options[0].value];
    }
    const picked = parseChoice(answer, options.length, multi);
    if (picked) return picked.map((i) => options[i].value);
    console.log(
      multi
        ? `${YELLOW}"${answer}" is not on the list. Enter numbers from 1 to ${options.length} separated by commas, or press Enter for all of them.${RESET}`
        : `${YELLOW}"${answer}" is not on the list. Enter a number from 1 to ${options.length}, or press Enter for ${options[0].label}.${RESET}`
    );
  }
}

// ── Templates ────────────────────────────────────────────────────────────────

const PROVIDERS: Record<string, { envKey: string; defaultModel: string }> = {
  openai: { envKey: "OPENAI_API_KEY", defaultModel: "gpt-6-luna" },
  anthropic: { envKey: "ANTHROPIC_API_KEY", defaultModel: "claude-sonnet-5-5" },
  google: { envKey: "GOOGLE_API_KEY", defaultModel: "gemini-3.6-flash" },
  groq: { envKey: "GROQ_API_KEY", defaultModel: "openai/gpt-oss-120b" },
  ollama: { envKey: "", defaultModel: "llama3.2" },
  deepseek: { envKey: "DEEPSEEK_API_KEY", defaultModel: "deepseek-v4-flash" },
};

export interface Config {
  name: string;
  provider: string;
  patterns: string[];
}

/**
 * Extra .env lines when RAG borrows another provider's embeddings — that key is
 * required too, which is not obvious from the chat provider alone.
 */
function embeddingsEnvLines(config: Config): string[] {
  if (!config.patterns.includes("rag")) return [];
  const e = embeddingsFor(config.provider);
  if (!e.borrowed) return [];
  return [
    `# RAG embeddings: ${config.provider} has no embeddings API, so RAG uses ${e.id}`,
    `# and needs this key in addition to your chat provider's.`,
    `${e.envKey}=`,
    `# EMBEDDINGS_MODEL=${e.defaultModel}`,
    ``,
  ];
}

export function generateEnv(config: Config): string {
  const prov = PROVIDERS[config.provider];
  const lines = [
    `# LLM Provider`,
    `LLM_PROVIDER=${config.provider}`,
    ``,
    `# API key`,
  ];
  if (prov.envKey) {
    lines.push(`${prov.envKey}=`);
  } else {
    lines.push(`# No API key needed for ${config.provider}`);
  }
  lines.push(
    ``,
    `# Model (optional — defaults to ${prov.defaultModel})`,
    `# LLM_MODEL=${prov.defaultModel}`,
    config.provider === "openai" || config.provider === "anthropic"
      ? `# LLM_TEMPERATURE=  (current ${config.provider} models only accept the default)`
      : `# LLM_TEMPERATURE=0`,
    ``,
    ...embeddingsEnvLines(config),
    ...(config.provider === "deepseek"
      ? [`# DeepSeek reasoning mode (optional — "disabled" | "enabled")`, `# DEEPSEEK_THINKING=disabled`, ``]
      : []),
    `PORT=3000`,
    `# Require "Authorization: Bearer <key>" on every route except /health (recommended in production)`,
    `# API_KEY=`,
    `# LOG_LEVEL=info`,
    `# Abort agent runs that take longer than this (0 = no limit)`,
    `# RUN_TIMEOUT_MS=120000`,
    ``,
    `# LangSmith tracing (optional)`,
    `# LANGSMITH_TRACING=true`,
    `# LANGSMITH_API_KEY=`,
    `# LANGSMITH_PROJECT=${config.name}`,
  );
  return lines.join("\n") + "\n";
}

export function generatePackageJson(config: Config): string {
  const deps: Record<string, string> = {
    "@langchain/core": "^1.2.18",
    "@langchain/langgraph": "^1.5.1",
    dotenv: "^18.0.8",
    fastify: "^5.12.7",
    langchain: "^1.5.18",
    zod: "^4.6.7",
  };

  if (config.patterns.includes("rag")) {
    deps["@langchain/textsplitters"] = "^1.0.2";
  }

  // Provider package
  const provPkg: Record<string, string> = {
    openai: "@langchain/openai",
    anthropic: "@langchain/anthropic",
    google: "@langchain/google-genai",
    groq: "@langchain/groq",
    ollama: "@langchain/ollama",
    deepseek: "@langchain/deepseek",
  };
  deps[provPkg[config.provider]] = "latest";

  // RAG needs an embeddings SDK, which is a different package when the chat
  // provider has no embeddings API of its own (anthropic, groq, deepseek).
  if (config.patterns.includes("rag")) {
    deps[embeddingsFor(config.provider).pkg] ??= "latest";
  }

  const pkg = {
    name: config.name,
    version: "0.1.0",
    private: true,
    type: "module",
    scripts: {
      dev: "tsx src/index.ts",
      "dev:http": "tsx src/server.ts",
      test: "vitest run",
      "test:watch": "vitest",
      typecheck: "tsc --noEmit",
    },
    dependencies: Object.fromEntries(
      Object.entries(deps).sort(([a], [b]) => a.localeCompare(b))
    ),
    devDependencies: {
      "@types/node": "^26.6.5",
      tsx: "^4.23.15",
      typescript: "^7.0.2",
      vitest: "^4.1.12",
    },
    engines: { node: ">=22" },
  };

  return JSON.stringify(pkg, null, 2) + "\n";
}

export function generateTsConfig(): string {
  return JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        esModuleInterop: true,
        skipLibCheck: true,
        resolveJsonModule: true,
        types: ["node"],
        outDir: "dist",
      },
      include: ["src", "tests"],
    },
    null,
    2
  ) + "\n";
}

function generateEnvConfig(config: Config): string {
  return `import "dotenv/config";

const VALID_PROVIDERS = ["openai", "anthropic", "google", "groq", "ollama", "deepseek"] as const;
export type LlmProvider = (typeof VALID_PROVIDERS)[number];

function resolveProvider(): LlmProvider {
  const raw = (process.env.LLM_PROVIDER || "openai").toLowerCase();
  if (!VALID_PROVIDERS.includes(raw as LlmProvider)) {
    throw new Error(\`Invalid LLM_PROVIDER "\${raw}". Must be one of: \${VALID_PROVIDERS.join(", ")}\`);
  }
  return raw as LlmProvider;
}

const API_KEY_MAP: Record<LlmProvider, string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  google: "GOOGLE_API_KEY",
  groq: "GROQ_API_KEY",
  ollama: "",
  deepseek: "DEEPSEEK_API_KEY",
};

export const LLM_PROVIDER = resolveProvider();

// Fail fast: validate the selected provider's key at startup.
const requiredKey = API_KEY_MAP[LLM_PROVIDER];
if (requiredKey && !process.env[requiredKey]) {
  throw new Error(\`\${requiredKey} is required for provider "\${LLM_PROVIDER}" but not set in .env\`);
}

export const LLM_MODEL = process.env.LLM_MODEL || undefined;
export const LLM_TEMPERATURE = process.env.LLM_TEMPERATURE
  ? Number(process.env.LLM_TEMPERATURE)
  : undefined;
${config.provider === "deepseek" ? `// Uses || rather than ?? so an empty DEEPSEEK_THINKING= in .env falls back
// to "disabled" instead of sending an invalid thinking type to the API.
export const DEEPSEEK_THINKING = process.env.DEEPSEEK_THINKING || "disabled";
` : ""}export const PORT = Number(process.env.PORT ?? 3000);
export const API_KEY = process.env.API_KEY || undefined;
export const LOG_LEVEL = process.env.LOG_LEVEL || "info";
export const RUN_TIMEOUT_MS = Number(process.env.RUN_TIMEOUT_MS ?? 120_000);
`;
}

// Per-provider class + constructor shape. The generated llm.ts only imports the
// provider that was selected, so the scaffold depends on a single LLM SDK.
const PROVIDER_LLM: Record<
  string,
  { pkg: string; className: string; defaultModel: string; extraArgs?: string }
> = {
  openai: { pkg: "@langchain/openai", className: "ChatOpenAI", defaultModel: "gpt-6-luna", extraArgs: "useResponsesApi: true" },
  anthropic: { pkg: "@langchain/anthropic", className: "ChatAnthropic", defaultModel: "claude-sonnet-5-5" },
  google: { pkg: "@langchain/google-genai", className: "ChatGoogleGenerativeAI", defaultModel: "gemini-3.6-flash" },
  groq: { pkg: "@langchain/groq", className: "ChatGroq", defaultModel: "openai/gpt-oss-120b" },
  ollama: { pkg: "@langchain/ollama", className: "ChatOllama", defaultModel: "llama3.2" },
  deepseek: { pkg: "@langchain/deepseek", className: "ChatDeepSeek", defaultModel: "deepseek-v4-flash", extraArgs: 'modelKwargs: { thinking: { type: DEEPSEEK_THINKING } }' },
};

// Only these three have a native embeddings API. Anthropic, Groq and DeepSeek
// have none, so RAG on those providers borrows OpenAI's.
const PROVIDER_EMBEDDINGS: Record<
  string,
  { pkg: string; className: string; defaultModel: string; envKey: string }
> = {
  openai: { pkg: "@langchain/openai", className: "OpenAIEmbeddings", defaultModel: "text-embedding-3-small", envKey: "OPENAI_API_KEY" },
  google: { pkg: "@langchain/google-genai", className: "GoogleGenerativeAIEmbeddings", defaultModel: "gemini-embedding-2", envKey: "GOOGLE_API_KEY" },
  ollama: { pkg: "@langchain/ollama", className: "OllamaEmbeddings", defaultModel: "nomic-embed-text", envKey: "" },
};

/** Resolves which provider supplies embeddings for a given chat provider. */
function embeddingsFor(chatProvider: string) {
  const id = chatProvider in PROVIDER_EMBEDDINGS ? chatProvider : "openai";
  return { id, borrowed: id !== chatProvider, ...PROVIDER_EMBEDDINGS[id] };
}

/**
 * The scaffold installs one embeddings SDK — the one for the provider resolved
 * at generation time — so the generated config imports only that SDK. Switching
 * EMBEDDINGS_PROVIDER later means installing the matching package and adding a
 * branch here.
 */
function generateEmbeddingsConfig(config: Config): string {
  const e = embeddingsFor(config.provider);
  const borrowedNote = e.borrowed
    ? `// ${config.provider} has no embeddings API, so RAG uses ${e.id} — it needs\n` +
      `// ${e.envKey} in addition to your chat provider's key.\n`
    : "";

  return `import type { Embeddings } from "@langchain/core/embeddings";
import { ${e.className} } from "${e.pkg}";

${borrowedNote}// Set EMBEDDINGS_MODEL in .env to override the default model.
const PROVIDER = "${e.id}";
const DEFAULT_MODEL = "${e.defaultModel}";
const REQUIRED_KEY = "${e.envKey}";

/**
 * Builds the embeddings client for RAG.
 *
 * Validation happens here rather than at import time: a project that never uses
 * RAG should not need an embeddings key, and an eager throw would take down
 * every route rather than just the RAG one.
 */
export async function createEmbeddings(modelOverride?: string): Promise<Embeddings> {
  const requested = process.env.EMBEDDINGS_PROVIDER?.trim().toLowerCase();
  if (requested && requested !== PROVIDER) {
    throw new Error(
      \`EMBEDDINGS_PROVIDER="\${requested}" but this project was scaffolded with "\${PROVIDER}" embeddings. \` +
        \`Install the matching SDK and add a branch in src/config/embeddings.ts.\`
    );
  }

  if (REQUIRED_KEY && !process.env[REQUIRED_KEY]) {
    throw new Error(\`\${REQUIRED_KEY} is required for "\${PROVIDER}" embeddings but is not set in .env\`);
  }

  const model = modelOverride ?? (process.env.EMBEDDINGS_MODEL?.trim() || DEFAULT_MODEL);
  // The default 6 retries make an unreachable endpoint take ~100s to fail,
  // which stalls startup (RAG indexes then). Two retries fail in ~4s.
  return new ${e.className}({ model, maxRetries: 2 });
}
`;
}

function generateLlmConfig(config: Config): string {
  const p = PROVIDER_LLM[config.provider] ?? PROVIDER_LLM.openai;
  const envImports =
    config.provider === "deepseek"
      ? "LLM_MODEL, LLM_TEMPERATURE, DEEPSEEK_THINKING"
      : "LLM_MODEL, LLM_TEMPERATURE";
  return `import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ${envImports} } from "./env";

const DEFAULT_MODEL = "${p.defaultModel}";

export interface LlmOptions {
  model?: string;
  temperature?: number;
}

async function createLlm(opts: LlmOptions = {}): Promise<BaseChatModel> {
  const model = opts.model ?? LLM_MODEL ?? DEFAULT_MODEL;
${
    config.provider === "openai" || config.provider === "anthropic"
      ? "  // Current models reject non-default temperatures; only send one if set.\n  const temperature = opts.temperature ?? LLM_TEMPERATURE;"
      : "  const temperature = opts.temperature ?? LLM_TEMPERATURE ?? 0;"
  }

  const { ${p.className} } = await import("${p.pkg}");
  return new ${p.className}({ model, temperature${p.extraArgs ? `, ${p.extraArgs}` : ""} });
}

let _default: Promise<BaseChatModel> | undefined;

/**
 * Returns a chat model.
 *
 * Called with no options it returns a memoized, shared instance (nothing is
 * constructed until first use). Pass options to build a distinct model, e.g. a
 * cheap router and a strong worker:
 *
 *   const router = await getLlm({ model: "${p.defaultModel}" });
 *   const worker = await getLlm({ model: "<a-stronger-model>" });
 */
export function getLlm(opts?: LlmOptions): Promise<BaseChatModel> {
  if (!opts || Object.keys(opts).length === 0) {
    _default ??= createLlm();
    return _default;
  }
  return createLlm(opts);
}
`;
}

function generateAgentFactory(): string {
  return `import {
  AIMessage,
  createAgent,
  createMiddleware,
  ToolMessage,
  type ResponseFormat,
  type TypedToolStrategy,
} from "langchain";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";

type CreateAgentParams = Parameters<typeof createAgent>[0];

export interface MakeAgentParams {
  name: string;
  llm: BaseChatModel;
  tools?: CreateAgentParams["tools"];
  system?: string;
  responseFormat?: ResponseFormat | TypedToolStrategy<Record<string, unknown>>;
  /**
   * Only the outermost agent of a multi-agent setup should get a
   * checkpointer — subagents inherit it at runtime, which is what lets
   * interrupt() calls bubble up to the top-level graph.
   */
  checkpointer?: BaseCheckpointSaver;
  /** Middleware wrapping the agent loop, e.g. humanInTheLoopMiddleware. */
  middleware?: CreateAgentParams["middleware"];
}

/**
 * A run that stops mid-tool (a timeout, a crash, a closed tab) leaves a tool
 * call without a result. Providers reject that history, or the model assumes
 * the action worked, so tell it the outcome is unknown.
 */
const answerLostToolCalls = createMiddleware({
  name: "AnswerLostToolCalls",
  wrapModelCall: (request, handler) => {
    const answered = new Set(request.messages.filter(ToolMessage.isInstance).map((m) => m.tool_call_id));
    const messages = request.messages.flatMap((m) => [
      m,
      ...((AIMessage.isInstance(m) && m.tool_calls) || [])
        .filter(({ id = "" }) => !answered.has(id))
        .map(
          ({ id = "", name }) =>
            new ToolMessage({
              tool_call_id: id,
              name,
              status: "error",
              content: "No result: the run stopped before this call finished. It may or may not have taken effect.",
            })
        ),
    ]);
    return handler({ ...request, messages });
  },
});

/** Wraps LangChain's createAgent with a simpler interface. */
export function makeAgent({
  name,
  llm,
  tools = [],
  system,
  responseFormat,
  checkpointer,
  middleware,
}: MakeAgentParams) {
  return createAgent({
    name,
    model: llm,
    tools,
    ...(system ? { systemPrompt: system } : {}),
    ...(responseFormat ? { responseFormat } : {}),
    ...(checkpointer ? { checkpointer } : {}),
    // Last, so it sees the messages as the other middleware leave them.
    middleware: [...(middleware ?? []), answerLostToolCalls] as CreateAgentParams["middleware"],
  });
}

export type AgentGraph = ReturnType<typeof makeAgent>;
`;
}

function generateSupervisorHelper(): string {
  return `import { z } from "zod";
import { tool } from "@langchain/core/tools";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import { MemorySaver } from "@langchain/langgraph";
import { makeAgent, type AgentGraph } from "./factory";

/**
 * Supervisor via the "subagents" pattern: a main agent coordinates workers
 * by calling them as tools. Subagents are stateless and run in isolated
 * context windows; only the supervisor gets a checkpointer, so interrupt()
 * inside a subagent tool pauses the whole graph.
 */

export interface SubagentSpec {
  /** Tool name the supervisor calls, e.g. "math_expert". */
  name: string;
  /** Tells the supervisor's model when to delegate to this agent. */
  description: string;
  agent: AgentGraph;
}

/** Wraps a compiled agent as a tool the supervisor can call. */
export function subagentTool({ name, description, agent }: SubagentSpec) {
  return tool(
    async ({ task }) => {
      const result = await agent.invoke({
        messages: [{ role: "user", content: task }],
      });
      const last = result.messages.at(-1);
      if (!last) return "(no response)";
      return last.text;
    },
    {
      name,
      description,
      schema: z.object({
        task: z
          .string()
          .describe("A self-contained task with all context the agent needs"),
      }),
    }
  );
}

export interface MakeSupervisorParams {
  subagents: SubagentSpec[];
  llm: BaseChatModel;
  supervisorName?: string;
  prompt?: string;
  checkpointer?: BaseCheckpointSaver;
}

export function makeSupervisor({
  subagents,
  llm,
  supervisorName = "supervisor",
  prompt,
  checkpointer,
}: MakeSupervisorParams) {
  const defaultPrompt =
    "You coordinate a team of specialists. Delegate work to them via " +
    \`your tools (\${subagents.map((s) => s.name).join(", ")}) and answer \` +
    "the user only once the delegated work is done.";

  return makeAgent({
    name: supervisorName,
    llm,
    tools: subagents.map(subagentTool),
    system: prompt ?? defaultPrompt,
    checkpointer: checkpointer ?? new MemorySaver(),
  });
}
`;
}

// Maps a selected pattern to the app it generates, so the server and demos
// only reference files that actually exist.
const PATTERN_APPS: Record<string, { route: string; fn: string; path: string }> = {
  supervisor: { route: "supervisor", fn: "createSupervisorApp", path: "./apps/supervisor" },
  swarm: { route: "swarm", fn: "createSwarmApp", path: "./apps/swarm" },
  hitl: { route: "interrupt", fn: "createInterruptApp", path: "./apps/interrupt" },
  structured: { route: "analyst", fn: "createAnalystApp", path: "./apps/analyst" },
  rag: { route: "rag", fn: "createRagApp", path: "./apps/rag" },
};

function selectedApps(config: Config) {
  return config.patterns.map((p) => PATTERN_APPS[p]).filter(Boolean);
}

function generateServer(config: Config): string {
  const apps = selectedApps(config);
  const imports = apps.map((a) => `import { ${a.fn} } from "${a.path}";`).join("\n");
  // RAG is the only app that can fail at startup — it needs an embeddings
  // provider, and providers without one borrow another provider's key. Build it
  // in a try/catch so a missing key costs /rag rather than every route.
  const hasRag = apps.some((a) => a.route === "rag");

  const entries = apps
    .filter((a) => a.route !== "rag")
    .map((a) => `    "${a.route}": asApp(await ${a.fn}()),`)
    .join("\n");
  const ragEntry = hasRag ? `\n    ...(ragApp ? { rag: ragApp } : {}),` : "";
  const ragInit = hasRag
    ? `  let ragApp: AppGraph | undefined;
  try {
    ragApp = asApp(await createRagApp());
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(\`RAG app unavailable (embeddings failed): \${msg}\`);
    console.warn("  /rag routes are disabled; every other app still works.");
  }

`
    : "";

  return `import "./config/env";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { fastify, type FastifyError, type FastifyReply, type FastifyRequest } from "fastify";
import { Command } from "@langchain/langgraph";
import { AIMessageChunk, type BaseMessage } from "@langchain/core/messages";
import { API_KEY, LOG_LEVEL, PORT, RUN_TIMEOUT_MS } from "./config/env";
${imports}

// The apps are a mix of agents and graphs whose generic types don't unify;
// this is the structural slice the routes actually need.
interface AppGraph {
  invoke(input: unknown, config?: unknown): Promise<{ messages: BaseMessage[] } & Record<string, unknown>>;
  stream(input: unknown, config?: unknown): Promise<AsyncIterable<[unknown, { langgraph_node?: string } | undefined]>>;
  getState(config: unknown): Promise<ThreadState | undefined>;
}
interface ThreadState {
  values?: unknown;
  next?: string[];
  tasks?: { interrupts?: RawInterrupt[] }[];
  createdAt?: string | null;
}
interface RawInterrupt {
  id?: string;
  value?: unknown;
}
const asApp = (g: unknown) => g as AppGraph;

const rawInterrupts = (state: ThreadState | undefined) => (state?.tasks ?? []).flatMap((t) => t.interrupts ?? []);

/**
 * Each pending interrupt() payload with its id. Empty when the thread isn't
 * paused. Clients send the id back in "decisions" when several are pending.
 */
function pendingInterrupts(state: ThreadState | undefined) {
  return rawInterrupts(state).map(({ id, value }) => ({ id: id ?? "", value }));
}

/** The interrupt humanInTheLoopMiddleware raises: one entry per tool call. */
interface ApprovalRequest {
  actionRequests: unknown[];
  reviewConfigs: { allowedDecisions?: string[] }[];
}

const isApprovalRequest = (v: unknown): v is ApprovalRequest =>
  Array.isArray((v as ApprovalRequest)?.actionRequests) && Array.isArray((v as ApprovalRequest)?.reviewConfigs);

/**
 * Turns "approve", ["approve", "reject"] or decision objects into the
 * middleware's { decisions }. Checked here because the middleware throws on a
 * bad answer (a 500, or under a supervisor a tool error the model reads).
 */
function approvalDecisions(request: ApprovalRequest, answer: unknown, field: string) {
  const answers = Array.isArray(answer) ? answer : [answer];
  const count = request.actionRequests.length;
  if (answers.length !== count) {
    throw httpError(400, \`\${field} needs one answer per action: \${count} pending, got \${answers.length}\`);
  }
  const decisions = answers.map((a, i) => {
    const d = typeof a === "string" ? { type: a } : (a as { type?: unknown } | null);
    const allowed = request.reviewConfigs[i]?.allowedDecisions ?? [];
    if (!d || typeof d.type !== "string" || !allowed.includes(d.type)) {
      const at = count > 1 ? \`\${field}[\${i}]\` : field;
      throw httpError(400, \`\${at} must be one of: \${allowed.map((x) => JSON.stringify(x)).join(", ")}\`);
    }
    return d;
  });
  return { decisions };
}

/** Approval answers are checked; a custom interrupt() gets the answer as sent. */
function answerFor(interrupt: RawInterrupt, answer: unknown, field: string) {
  return isApprovalRequest(interrupt.value) ? approvalDecisions(interrupt.value, answer, field) : answer;
}

/**
 * The value for Command({ resume }). "decision" answers the one pending
 * interrupt; with several pending it is a 400, since LangGraph would give the
 * same answer to all of them. "decisions" maps every pending interrupt's id
 * to its answer.
 */
function resumeValue(state: ThreadState, body: { decision?: unknown; decisions?: unknown }) {
  const pending = rawInterrupts(state);
  const { decision, decisions } = body;
  if (decisions !== undefined) {
    if (typeof decisions !== "object" || decisions === null || Array.isArray(decisions) || Object.keys(decisions).length === 0) {
      throw httpError(400, '"decisions" must be an object of interrupt id to decision');
    }
    const answers = Object.fromEntries(
      Object.entries(decisions).map(([id, d]) => {
        const match = pending.find((i) => i.id === id);
        if (!match) throw httpError(400, \`No pending interrupt with id "\${id}"\`);
        return [id, answerFor(match, d, \`decisions["\${id}"]\`)];
      })
    );
    const missing = pending.map((i) => i.id).filter((id) => id && !(id in answers));
    if (missing.length > 0) {
      throw httpError(400, \`"decisions" must answer every pending interrupt; missing: \${missing.join(", ")}\`);
    }
    return answers;
  }
  if (decision === undefined) throw httpError(400, '"decision" is required');
  if (pending.length > 1) {
    throw httpError(400, \`\${pending.length} interrupts are pending; send "decisions" keyed by interrupt id\`);
  }
  return answerFor(pending[0] ?? {}, decision, '"decision"');
}

function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { statusCode: status });
}

// \`system\` is excluded: the app owns its system prompt, and accepting one
// from the request lets any caller override it.
const CLIENT_ROLES = ["user", "assistant"];

/** Reject malformed bodies before they reach the agent. */
function validateMessages(raw: unknown): { role: string; content: string }[] {
  if (!Array.isArray(raw)) throw httpError(400, '"messages" must be an array');
  if (raw.length === 0) throw httpError(400, '"messages" must not be empty');
  return raw.map((m, i) => {
    const { role, content } = (m ?? {}) as Record<string, unknown>;
    if (typeof role !== "string" || typeof content !== "string") {
      throw httpError(400, \`messages[\${i}] needs string "role" and "content"\`);
    }
    if (!CLIENT_ROLES.includes(role)) {
      throw httpError(400, \`messages[\${i}].role must be one of: \${CLIENT_ROLES.join(", ")}\`);
    }
    if (content.trim() === "") {
      throw httpError(400, \`messages[\${i}].content must not be empty\`);
    }
    return { role, content };
  });
}

/**
 * A new random id when omitted (returned in the response), so callers who
 * don't pass one never share a conversation. Anything but a non-empty string
 * is a 400, not a 500.
 */
function validateThreadId(raw: unknown): string {
  if (raw === undefined) return randomUUID();
  if (typeof raw !== "string" || raw.trim() === "") {
    throw httpError(400, '"thread_id" must be a non-empty string');
  }
  if (raw.length > 100) {
    throw httpError(400, '"thread_id" must be at most 100 characters');
  }
  return raw;
}

// Long route params reach validateThreadId (and get its clear 400) instead
// of being rejected by the router's default 100-character limit with a 414.
const server = fastify({ logger: { level: LOG_LEVEL }, routerOptions: { maxParamLength: 4096 } });

server.setErrorHandler(async (error: FastifyError, req: FastifyRequest, reply: FastifyReply) => {
  const status = error.statusCode ?? 500;
  if (status >= 500) req.log.error(error);
  return reply.status(status).send({ error: error.message });
});

// With API_KEY set, every route except /health needs "Authorization: Bearer <key>".
if (API_KEY) {
  const expected = Buffer.from(\`Bearer \${API_KEY}\`);
  server.addHook("onRequest", async (req) => {
    if (req.routeOptions.url === "/health") return;
    const given = Buffer.from(req.headers.authorization ?? "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw httpError(401, "Missing or invalid API key");
    }
  });
} else if (process.env.NODE_ENV === "production") {
  console.warn("API_KEY is not set: anyone who can reach this server can run the agents.");
}

// RUN_TIMEOUT_MS=0 turns the run timeout off.
const timeoutSignal = () => (RUN_TIMEOUT_MS ? AbortSignal.timeout(RUN_TIMEOUT_MS) : undefined);
const timedOut = () => httpError(504, \`Run timed out after \${RUN_TIMEOUT_MS}ms\`);

/** A provider's HTTP status, when an SDK error carries one. */
function providerStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  for (const value of [e.status, e.statusCode, e.response?.status]) {
    if (typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599) {
      return value;
    }
  }
  return undefined;
}

/** Turns a provider rate limit into a 429 the client can act on. */
function providerError(err: unknown): unknown {
  if (providerStatus(err) === 429) {
    return httpError(429, "Model provider rate limited the request (HTTP 429); retry later");
  }
  return err;
}

async function invokeWithTimeout(app: AppGraph, input: unknown, config: Record<string, unknown>) {
  const signal = timeoutSignal();
  try {
    return await app.invoke(input, { ...config, signal });
  } catch (err) {
    if (signal?.aborted) throw timedOut();
    throw providerError(err);
  }
}

async function start() {
${ragInit}  const apps: Record<string, AppGraph> = {
${entries}${ragEntry}
  };

  const getApp = (name: string) => {
    if (!Object.hasOwn(apps, name)) throw httpError(404, \`Unknown app: "\${name}". Available: \${Object.keys(apps).join(", ")}\`);
    return apps[name];
  };

  const running = new Set<string>();

  // One run per thread: two at once overwrite each other's messages, and two
  // approvals of one pause would run the approved action twice. This covers one
  // server process; several sharing a database need a database lock as well.
  const claimThread = (app: string, thread_id: string) => {
    const id = \`\${app}:\${thread_id}\`;
    if (running.has(id)) throw httpError(409, \`Thread "\${thread_id}" already has a run in progress\`);
    running.add(id);
    return () => running.delete(id);
  };

  // A thread that never ran still has a snapshot (values: {}); a checkpoint
  // (createdAt) is what says it exists.
  const getThread = async (app: AppGraph, thread_id: string) => {
    const state = await app.getState({ configurable: { thread_id } });
    if (!state?.createdAt) throw httpError(404, \`Thread "\${thread_id}" not found\`);
    return state;
  };

  // A new message would cancel a pending approval, and the model may then say
  // the action was done.
  const assertNotWaiting = async (app: AppGraph, thread_id: string) => {
    if (pendingInterrupts(await app.getState({ configurable: { thread_id } })).length > 0) {
      throw httpError(409, \`Thread "\${thread_id}" is waiting for a decision; answer it with /resume first\`);
    }
  };

  server.post<{ Params: { app: string } }>("/:app/invoke", async (req, reply) => {
    const app = getApp(req.params.app);
    const body = (req.body ?? {}) as { messages?: unknown; thread_id?: unknown };
    const messages = validateMessages(body.messages);
    const thread_id = validateThreadId(body.thread_id);

    const config = { configurable: { thread_id } };
    const release = claimThread(req.params.app, thread_id);
    try {
      await assertNotWaiting(app, thread_id);
      const result = await invokeWithTimeout(app, { messages }, config);
      const last = result.messages.at(-1);
      return reply.send({
        thread_id,
        messages: result.messages,
        structuredResponse: (result as Record<string, unknown>).structuredResponse ?? null,
        lastMessage: last?.text,
        // Non-empty = paused for approval; answer via POST /:app/resume.
        interrupts: pendingInterrupts(await app.getState(config)),
      });
    } finally {
      release();
    }
  });

  server.post<{ Params: { app: string } }>("/:app/stream", async (req, reply) => {
    const app = getApp(req.params.app);
    const body = (req.body ?? {}) as { messages?: unknown; thread_id?: unknown };
    const messages = validateMessages(body.messages);
    const thread_id = validateThreadId(body.thread_id);

    const controller = new AbortController();
    reply.raw.on("close", () => {
      if (!reply.raw.writableFinished) controller.abort();
    });

    // Before the headers go out, so a busy or paused thread is still a plain 409.
    const release = claimThread(req.params.app, thread_id);
    await assertNotWaiting(app, thread_id).catch((err) => {
      release();
      throw err;
    });

    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const timeout = timeoutSignal();
    const signal = timeout ? AbortSignal.any([controller.signal, timeout]) : controller.signal;
    const send = (e: unknown) => {
      if (controller.signal.aborted) return;
      reply.raw.write(\`data: \${JSON.stringify(e)}\\n\\n\`);
    };

    try {
      const stream = await app.stream({ messages }, { configurable: { thread_id }, streamMode: "messages", signal });
      for await (const [chunk, metadata] of stream) {
        if (chunk instanceof AIMessageChunk) {
          if (chunk.text) send({ type: "token", content: chunk.text, node: metadata?.langgraph_node ?? "unknown" });
        }
      }
      const interrupts = pendingInterrupts(await app.getState({ configurable: { thread_id } }));
      if (interrupts.length > 0) send({ type: "interrupt", content: interrupts, thread_id });
      send({ type: "done", thread_id });
    } catch (err) {
      if (controller.signal.aborted) return;
      if (timeout?.aborted) return send({ type: "error", content: timedOut().message });
      req.log.error(err);
      const mapped = providerError(err);
      send({ type: "error", content: mapped instanceof Error ? mapped.message : "Stream failed" });
    } finally {
      release();
      reply.raw.end();
    }
  });

  server.post<{ Params: { app: string } }>("/:app/resume", async (req, reply) => {
    const app = getApp(req.params.app);
    const body = (req.body ?? {}) as { thread_id?: unknown; decision?: unknown; decisions?: unknown };
    // No default: a generated id would never match a paused thread.
    if (body.thread_id === undefined) throw httpError(400, '"thread_id" is required');
    const thread_id = validateThreadId(body.thread_id);

    // Claimed before the state is read, so no other approval can slip in
    // between the check below and the run.
    const release = claimThread(req.params.app, thread_id);
    try {
      // Resuming a thread that isn't paused is a silent no-op — refuse it so an
      // approval UI can't report "approved" for something that never waited.
      const state = await getThread(app, thread_id);
      if (pendingInterrupts(state).length === 0) {
        throw httpError(409, \`Thread "\${thread_id}" is not waiting for a decision\`);
      }
      const resume = resumeValue(state, body);

      const config = { configurable: { thread_id } };
      const result = await invokeWithTimeout(app, new Command({ resume }), config);
      const last = result.messages.at(-1);
      return reply.send({
        thread_id,
        messages: result.messages,
        lastMessage: last?.text,
        // A resumed run can pause again (e.g. a second approval).
        interrupts: pendingInterrupts(await app.getState(config)),
      });
    } finally {
      release();
    }
  });

  server.get<{ Params: { app: string; threadId: string } }>("/:app/threads/:threadId", async (req, reply) => {
    const threadId = validateThreadId(req.params.threadId);
    const state = await getThread(getApp(req.params.app), threadId);
    return reply.send({ values: state.values, next: state.next ?? [], tasks: state.tasks ?? [] });
  });

  server.get("/health", { logLevel: "warn" }, async () => ({ status: "ok", apps: Object.keys(apps) }));

  // Container runtimes send SIGTERM on stop — drain instead of dying mid-request.
  let shuttingDown = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      server.close().then(() => process.exit(0)).catch(() => process.exit(1));
    });
  }

  await server.listen({ port: PORT, host: "0.0.0.0" });
  console.log(\`Server running at http://localhost:\${PORT}\`);
  console.log(\`Apps: \${Object.keys(apps).join(", ")}\`);
}

start().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
`;
}

function generateScriptedModel(): string {
  return `import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";

/**
 * A model that replays a queued list of responses, so tests can drive real
 * graphs offline — no API key, no network, fully deterministic.
 */
export class ScriptedToolCallingModel extends BaseChatModel {
  private queue: AIMessage[];

  constructor(queue: AIMessage[]) {
    super({});
    this.queue = [...queue];
  }

  _llmType(): string {
    return "scripted-tool-calling";
  }

  override bindTools(): this {
    return this;
  }

  async _generate(_messages: BaseMessage[]): Promise<ChatResult> {
    const message = this.queue.shift();
    if (!message) throw new Error("Scripted model ran out of responses");
    return { generations: [{ message, text: "" }] };
  }
}
`;
}

function generateAgentTest(config: Config): string {
  const hasSupervisor = config.patterns.includes("supervisor");

  const supervisorTest = hasSupervisor
    ? `
  it("delegates to a subagent and returns its answer", async () => {
    const llm = new ScriptedToolCallingModel([
      // supervisor delegates
      new AIMessage({
        content: "",
        tool_calls: [{ id: "c1", name: "worker", args: { task: "do the thing" } }],
      }),
      // subagent answers
      new AIMessage("worker done"),
      // supervisor wraps up
      new AIMessage("All finished."),
    ]);

    const worker = makeAgent({ name: "worker", llm, tools: [] });
    const app = await makeSupervisor({
      subagents: [{ name: "worker", description: "Does the thing.", agent: worker }],
      llm,
      checkpointer: new MemorySaver(),
    });

    const result = await app.invoke(
      { messages: [{ role: "user", content: "do the thing" }] },
      { configurable: { thread_id: "t1" } }
    );

    expect(result.messages.at(-1)?.content).toBe("All finished.");
    // the supervisor sees the subagent's final answer, not its internals
    const toolMessages = result.messages.filter((m) => m.getType() === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0].content).toBe("worker done");
  });
`
    : "";

  const supervisorImports = hasSupervisor
    ? `import { makeSupervisor } from "../src/agents/supervisor";\nimport { MemorySaver } from "@langchain/langgraph";\n`
    : "";

  return `import { describe, expect, it } from "vitest";
import { AIMessage } from "@langchain/core/messages";
import { makeAgent } from "../src/agents/factory";
${supervisorImports}import { ScriptedToolCallingModel } from "./helpers/scripted-model";

describe("agents", () => {
  it("runs a single agent to a final answer", async () => {
    const llm = new ScriptedToolCallingModel([new AIMessage("Hello there.")]);
    const agent = makeAgent({ name: "assistant", llm, tools: [], system: "Be brief." });

    const result = await agent.invoke({ messages: [{ role: "user", content: "hi" }] });

    expect(result.messages.at(-1)?.content).toBe("Hello there.");
  });
${supervisorTest}});
`;
}

// Pattern-specific: only files for selected patterns are generated
export function getPatternFiles(
  config: Config
): { path: string; content: string }[] {
  const files: { path: string; content: string }[] = [];

  // Always include core files
  files.push({ path: "src/config/env.ts", content: generateEnvConfig(config) });
  files.push({ path: "src/config/llm.ts", content: generateLlmConfig(config) });
  files.push({ path: "src/agents/factory.ts", content: generateAgentFactory() });
  files.push({ path: "src/agents/supervisor.ts", content: generateSupervisorHelper() });

  // Index file — imports vary by selected patterns
  const imports: string[] = [];
  const demos: string[] = [];

  if (config.patterns.includes("supervisor")) {
    files.push({
      path: "src/apps/supervisor.ts",
      content: `import { getLlm } from "../config/llm";
import { z } from "zod";
import { tool } from "@langchain/core/tools";
import { makeAgent } from "../agents/factory";
import { makeSupervisor } from "../agents/supervisor";

const add = tool(async ({ a, b }) => String(a + b), {
  name: "add", description: "Add two numbers",
  schema: z.object({ a: z.number(), b: z.number() }),
});

export async function createSupervisorApp() {
  const llm = await getLlm();

  const math = makeAgent({
    name: "math_expert", llm,
    tools: [add],
    system: "You are a math expert.",
  });

  const writer = makeAgent({
    name: "writer", llm, tools: [],
    system: "You write crisp, structured answers.",
  });

  return makeSupervisor({
    subagents: [
      { name: "math_expert", description: "Delegate calculations to the math expert.", agent: math },
      { name: "writer", description: "Delegate writing. Include all facts the text should contain.", agent: writer },
    ],
    llm,
    supervisorName: "supervisor",
  });
}
`,
    });
    imports.push(`import { createSupervisorApp } from "./apps/supervisor";`);
    demos.push(`  console.log("=== Supervisor Demo ===");
  const supervisorApp = await createSupervisorApp();
  const sup = await supervisorApp.invoke(
    { messages: [{ role: "user", content: "What is 10 + 15?" }] },
    { configurable: { thread_id: "demo" } }
  );
  console.log("Result:", sup.messages.at(-1)?.text);`);
  }

  if (config.patterns.includes("swarm")) {
    files.push({
      path: "src/agents/swarm.ts",
      content: `import { z } from "zod";
import { AIMessage } from "@langchain/core/messages";
import {
  StateGraph,
  StateSchema,
  MessagesValue,
  MemorySaver,
  START,
  END,
} from "@langchain/langgraph";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import type { AgentGraph } from "./factory";

/**
 * Swarm via the "handoffs" pattern: each agent is a graph node, and handoff
 * tools (see ./handoff.ts) jump between nodes while flipping activeAgent.
 * activeAgent is checkpointed, so the conversation resumes with whichever
 * agent last held it.
 */

export const SwarmState = new StateSchema({
  messages: MessagesValue,
  activeAgent: z.string().optional(),
});

export type SwarmStateType = typeof SwarmState.State;

export interface SwarmAgentSpec {
  /** Node name; handoff tools reference it as transfer_to_<name>. */
  name: string;
  agent: AgentGraph;
}

export interface MakeSwarmParams {
  agents: SwarmAgentSpec[];
  defaultActiveAgent: string;
  checkpointer?: BaseCheckpointSaver;
}

export function makeSwarm({
  agents,
  defaultActiveAgent,
  checkpointer,
}: MakeSwarmParams) {
  const names = agents.map((a) => a.name);

  const routeToActive = (state: SwarmStateType) =>
    state.activeAgent ?? defaultActiveAgent;

  // After an agent runs: done if it answered (no pending tool calls);
  // otherwise a handoff moved activeAgent, so continue there.
  const routeAfterAgent = (state: SwarmStateType) => {
    const last = state.messages.at(-1);
    if (last && AIMessage.isInstance(last) && !last.tool_calls?.length) {
      return END;
    }
    return state.activeAgent ?? defaultActiveAgent;
  };

  // Node names are only known at runtime, so the graph is built with
  // string keys and the routers are cast to the node-name union.
  let builder = new StateGraph(SwarmState) as StateGraph<
    typeof SwarmState,
    SwarmStateType
  >;
  for (const { name, agent } of agents) {
    builder = builder.addNode(name, async (state: SwarmStateType) =>
      agent.invoke(state)
    ) as typeof builder;
  }

  builder.addConditionalEdges(START, routeToActive as never, names as never);
  for (const name of names) {
    builder.addConditionalEdges(
      name as never,
      routeAfterAgent as never,
      [...names, END] as never
    );
  }

  return builder.compile({
    checkpointer: checkpointer ?? new MemorySaver(),
  });
}
`,
    });
    files.push({
      path: "src/agents/handoff.ts",
      content: `import { z } from "zod";
import { tool, type ToolRuntime } from "@langchain/core/tools";
import { AIMessage, ToolMessage } from "@langchain/core/messages";
import { Command } from "@langchain/langgraph";
import type { SwarmStateType } from "./swarm";

/**
 * Handoff tool for the handoffs pattern. Returns a Command targeting the
 * PARENT graph: it flips activeAgent and jumps to the target agent's node.
 * The calling agent's last AI message (the one containing this tool call)
 * plus a ToolMessage per call are copied into parent state so the conversation
 * history stays well-formed.
 */
export function createHandoffTool({ agentName, description }: { agentName: string; description?: string }) {
  return tool(
    async (_, runtime: ToolRuntime<SwarmStateType>) => {
      const lastAiMessage = [...(runtime.state.messages ?? [])]
        .reverse()
        .find(AIMessage.isInstance);
      // Every tool call needs a response or providers reject the history. Calls
      // made alongside the handoff lose theirs with this agent's state, so
      // answer them here. The fixed ids let the reducer dedupe if the model
      // makes two handoffs in one turn.
      const toolMessages = (lastAiMessage?.tool_calls ?? []).map(
        ({ id = "" }) =>
          new ToolMessage({
            id: \`handoff-\${id}\`,
            content:
              id === runtime.toolCallId
                ? \`Transferred to \${agentName}\`
                : \`No result: the conversation was transferred to \${agentName}.\`,
            tool_call_id: id,
          })
      );
      return new Command({
        goto: agentName,
        update: {
          activeAgent: agentName,
          messages: lastAiMessage ? [lastAiMessage, ...toolMessages] : [],
        },
        graph: Command.PARENT,
      });
    },
    {
      name: \`transfer_to_\${agentName}\`,
      description: description ?? \`Transfer the conversation to \${agentName}.\`,
      schema: z.object({}),
    }
  );
}
`,
    });
    files.push({
      path: "src/apps/swarm.ts",
      content: `import { getLlm } from "../config/llm";
import { z } from "zod";
import { tool } from "@langchain/core/tools";
import { makeAgent } from "../agents/factory";
import { createHandoffTool } from "../agents/handoff";
import { makeSwarm } from "../agents/swarm";

const add = tool(async ({ a, b }) => String(a + b), {
  name: "add", description: "Add two numbers",
  schema: z.object({ a: z.number(), b: z.number() }),
});

const multiply = tool(async ({ a, b }) => String(a * b), {
  name: "multiply", description: "Multiply two numbers",
  schema: z.object({ a: z.number(), b: z.number() }),
});

export async function createSwarmApp() {
  const llm = await getLlm();

  const alice = makeAgent({
    name: "alice", llm,
    tools: [add, createHandoffTool({ agentName: "bob" })],
    system: "You are Alice, an addition expert.",
  });

  const bob = makeAgent({
    name: "bob", llm,
    tools: [multiply, createHandoffTool({ agentName: "alice" })],
    system: "You are Bob, a multiplication expert.",
  });

  return makeSwarm({
    agents: [
      { name: "alice", agent: alice },
      { name: "bob", agent: bob },
    ],
    defaultActiveAgent: "alice",
  });
}
`,
    });
    imports.push(`import { createSwarmApp } from "./apps/swarm";`);
    demos.push(`  console.log("\\n=== Swarm Demo ===");
  const swarmApp = await createSwarmApp();
  const swarm = await swarmApp.invoke(
    { messages: [{ role: "user", content: "add 5 and 7, then talk to bob and multiply by 3" }] },
    { configurable: { thread_id: "swarm-demo" } }
  );
  console.log("Result:", swarm.messages.at(-1)?.text);`);
  }

  if (config.patterns.includes("hitl")) {
    files.push({
      path: "src/apps/interrupt.ts",
      content: `import { z } from "zod";
import { tool } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { humanInTheLoopMiddleware } from "langchain";
import { getLlm } from "../config/llm";
import { makeAgent } from "../agents/factory";

const deleteRecord = tool(
  async ({ id }) => \`Record "\${id}" deleted.\`,
  {
    name: "delete_record",
    description: "Delete a record by ID. Requires human approval.",
    schema: z.object({ id: z.string() }),
  }
);

export async function createInterruptApp() {
  const llm = await getLlm();

  // A single agent with a checkpointer. The middleware pauses before
  // delete_record runs; resume on the same thread with
  // Command({ resume: { decisions: [{ type: "approve" }] } }), or "reject".
  return makeAgent({
    name: "db_admin", llm,
    tools: [deleteRecord],
    system: "You are a database administrator.",
    checkpointer: new MemorySaver(),
    middleware: [
      humanInTheLoopMiddleware({
        interruptOn: {
          delete_record: {
            allowedDecisions: ["approve", "reject"],
            description: ({ args }) => \`Delete record "\${args.id}"? This cannot be undone.\`,
          },
        },
      }),
    ],
  });
}
`,
    });
    imports.push(`import { Command } from "@langchain/langgraph";`);
    imports.push(`import { createInterruptApp } from "./apps/interrupt";`);
    demos.push(`  console.log("\\n=== Human-in-the-Loop Demo ===");
  const interruptApp = await createInterruptApp();
  const hitlCfg = { configurable: { thread_id: "hitl-demo" } };
  await interruptApp.invoke(
    { messages: [{ role: "user", content: "delete record rec_2" }] },
    hitlCfg
  );
  const state = await interruptApp.getState(hitlCfg) as any;
  if ((state.next ?? []).length > 0) {
    console.log("Graph paused — approving...");
    const resumed = await interruptApp.invoke(new Command({ resume: { decisions: [{ type: "approve" }] } }), hitlCfg);
    console.log("Result:", resumed.messages.at(-1)?.text);
  }`);
  }

  if (config.patterns.includes("structured")) {
    files.push({
      path: "src/apps/analyst.ts",
      content: `import { z } from "zod";
import { toolStrategy, providerStrategy } from "langchain";
import { MemorySaver } from "@langchain/langgraph";
import { LLM_PROVIDER, type LlmProvider } from "../config/env";
import { getLlm } from "../config/llm";
import { makeAgent } from "../agents/factory";

const SummarySchema = z.object({
  title: z.string(),
  keyPoints: z.array(z.string()),
  sentiment: z.enum(["positive", "negative", "neutral"]),
});

// toolStrategy forces a tool call (tool_choice "any"). Groq's gpt-oss models
// don't reliably make it (Groq rejects the plain-text reply with a 400), and
// Claude Sonnet 5.5+ rejects forced tool_choice outright. Use the provider's
// native structured output there; everything else keeps toolStrategy, which
// works across providers.
export function analystResponseFormat(provider: LlmProvider) {
  return provider === "groq" || provider === "anthropic"
    ? providerStrategy(SummarySchema)
    : toolStrategy(SummarySchema);
}

export async function createAnalystApp() {
  const llm = await getLlm();

  // The structured result is returned on the structuredResponse key of the
  // final state.
  return makeAgent({
    name: "analyst", llm, tools: [],
    system: "Analyze text and produce structured summaries.",
    responseFormat: analystResponseFormat(LLM_PROVIDER),
    checkpointer: new MemorySaver(),
  });
}
`,
    });
    imports.push(`import { createAnalystApp } from "./apps/analyst";`);
    demos.push(`  console.log("\\n=== Structured Output Demo ===");
  const analystApp = await createAnalystApp();
  const analysis = await analystApp.invoke(
    { messages: [{ role: "user", content: "Analyze: Revenue grew 25% but churn increased 8%." }] },
    { configurable: { thread_id: "analyst-demo" } }
  );
  const structured = (analysis as Record<string, unknown>).structuredResponse;
  console.log("Result:", JSON.stringify(structured ?? analysis.messages.at(-1)?.text));`);
  }

  if (config.patterns.includes("rag")) {
    files.push({ path: "src/config/embeddings.ts", content: generateEmbeddingsConfig(config) });
    files.push({
      path: "src/tools/rag.ts",
      content: `import { z } from "zod";
import { tool } from "@langchain/core/tools";
import type { Embeddings } from "@langchain/core/embeddings";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";

export type RagDocument = string | {
  pageContent: string;
  metadata?: Record<string, unknown>;
};

export interface RetrievedChunk {
  content: string;
  metadata: Record<string, unknown>;
}

/** In-memory vector store — no external database required. */
export interface InMemoryVectorStore {
  size: number;
  search: (query: string, k?: number) => Promise<string[]>;
  searchWithMetadata?: (query: string, k?: number) => Promise<RetrievedChunk[]>;
}

interface SourceAwareVectorStore extends InMemoryVectorStore {
  searchWithMetadata: NonNullable<InMemoryVectorStore["searchWithMetadata"]>;
}

interface Chunk extends RetrievedChunk {
  embedding: number[];
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  // Guard the zero vector: without this an empty embedding yields NaN and
  // silently corrupts the ranking.
  return normA === 0 || normB === 0 ? 0 : dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export async function buildVectorStore(
  embeddings: Embeddings,
  documents: RagDocument[],
  chunkSize = 500,
  chunkOverlap = 100,
): Promise<SourceAwareVectorStore> {
  const splitter = new RecursiveCharacterTextSplitter({ chunkSize, chunkOverlap });
  const textsWithMetadata = documents.map((document) => typeof document === "string"
    ? { pageContent: document, metadata: {} }
    : document);
  const docs = await splitter.createDocuments(
    textsWithMetadata.map((document) => document.pageContent),
    textsWithMetadata.map((document) => document.metadata ?? {}),
  );
  const texts = docs.map((d) => d.pageContent);
  const vectors = await embeddings.embedDocuments(texts);
  const chunks: Chunk[] = texts.map((content, i) => ({
    content,
    embedding: vectors[i],
    metadata: docs[i].metadata,
  }));

  async function searchWithMetadata(query: string, k = 4): Promise<RetrievedChunk[]> {
    if (chunks.length === 0) return [];
    const queryVector = await embeddings.embedQuery(query);
    return chunks
      .map((chunk) => ({ chunk, score: cosineSimilarity(queryVector, chunk.embedding) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
      .map(({ chunk }) => ({ content: chunk.content, metadata: { ...chunk.metadata } }));
  }

  return {
    size: chunks.length,
    search: async (query, k) => (await searchWithMetadata(query, k)).map((chunk) => chunk.content),
    searchWithMetadata,
  };
}

export function createRetrievalTool(vectorStore: InMemoryVectorStore) {
  return tool(
    async ({ query, k }) => {
      // Adapters using the original text-only search contract still work.
      const results: RetrievedChunk[] = vectorStore.searchWithMetadata
        ? await vectorStore.searchWithMetadata(query, k)
        : (await vectorStore.search(query, k)).map((content) => ({ content, metadata: {} }));
      if (results.length === 0) return "No relevant documents found. Try rephrasing.";
      return results.map(({ content, metadata }, i) => {
        const source = typeof metadata.source === "string" ? metadata.source.trim() : "";
        return "[" + (i + 1) + "] " + (source ? "(source: " + source + ") " : "") + content;
      }).join("\\n\\n");
    },
    {
      name: "search_knowledge_base",
      description:
        "Search the knowledge base for relevant information. Use this to find context before answering.",
      schema: z.object({
        query: z.string().describe("The search query"),
        k: z.number().optional().default(4).describe("Number of results to return"),
      }),
    }
  );
}

/** Replace these with your own documents. */
export const SAMPLE_DOCS: RagDocument[] = [
  { pageContent: "LangGraph is a framework for building stateful, multi-actor applications with LLMs. It uses a graph architecture where nodes are computational steps and edges define the flow between them. Key features include persistence via checkpointing, streaming, and human-in-the-loop workflows.", metadata: { source: "langgraph-overview" } },
  { pageContent: "The supervisor pattern uses a central coordinator that routes tasks to specialized worker agents and aggregates their results. Workers are stateless and run in isolated context windows, so the supervisor only sees each worker's final answer.", metadata: { source: "supervisor-pattern" } },
  { pageContent: "The swarm pattern lets peer agents hand off control to each other with transfer tools. Each agent is a graph node, and the active agent persists across turns, so a conversation resumes with whichever agent last held it.", metadata: { source: "swarm-pattern" } },
];
`,
    });
    files.push({
      path: "src/apps/rag.ts",
      content: `import { MemorySaver } from "@langchain/langgraph";
import { getLlm } from "../config/llm";
import { createEmbeddings } from "../config/embeddings";
import { makeAgent } from "../agents/factory";
import {
  buildVectorStore,
  createRetrievalTool,
  SAMPLE_DOCS,
  type InMemoryVectorStore,
  type RagDocument,
} from "../tools/rag";

let _vectorStore: InMemoryVectorStore | null = null;

/** Indexes the documents once; later calls reuse the same store. */
export async function initRagStore(documents: RagDocument[] = SAMPLE_DOCS): Promise<InMemoryVectorStore> {
  if (!_vectorStore) {
    const embeddings = await createEmbeddings();
    _vectorStore = await buildVectorStore(embeddings, documents);
    console.log("RAG: indexed " + _vectorStore.size + " chunks");
  }
  return _vectorStore;
}

export async function createRagApp(vectorStore?: InMemoryVectorStore) {
  const llm = await getLlm();
  const retrievalTool = createRetrievalTool(vectorStore ?? (await initRagStore()));

  return makeAgent({
    name: "rag_agent",
    llm,
    tools: [retrievalTool],
    system: [
      "You are a knowledgeable assistant with access to a knowledge base.",
      "ALWAYS search the knowledge base before answering questions.",
      "Base your answers on the retrieved documents. If they do not contain",
      "the answer, say so clearly rather than guessing.",
      "Cite the source name shown with each passage you use, e.g. (source: refund-policy.md).",
    ].join("\\n"),
    checkpointer: new MemorySaver(),
  });
}
`,
    });
    imports.push(`import { createRagApp } from "./apps/rag";`);
    demos.push(`  console.log("\\n=== RAG Demo ===");
  const ragApp = await createRagApp();
  const rag = await ragApp.invoke(
    { messages: [{ role: "user", content: "What is the supervisor pattern?" }] },
    { configurable: { thread_id: "rag-demo" } }
  );
  console.log("Result:", rag.messages.at(-1)?.text);`);
  }

  // HTTP server — routes only the apps that were generated
  files.push({ path: "src/server.ts", content: generateServer(config) });

  // Tests — offline, no API key needed
  files.push({ path: "tests/helpers/scripted-model.ts", content: generateScriptedModel() });
  files.push({ path: "tests/agents.test.ts", content: generateAgentTest(config) });

  // Generate index.ts
  files.push({
    path: "src/index.ts",
    content: `import "./config/env";
${imports.join("\n")}

async function main() {
${demos.join("\n\n")}
}

main().catch((err) => { console.error(err); process.exit(1); });
`,
  });

  return files;
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  banner();

  const rl = readline.createInterface({ input: stdin, output: stdout });

  try {
    const name = await ask(rl, "Project name", "my-langgraph-app");

    const [provider] = await choose(rl, "LLM provider?", [
      { value: "openai", label: "OpenAI (gpt-6-luna)" },
      { value: "anthropic", label: "Anthropic (Claude Sonnet)" },
      { value: "google", label: "Google (Gemini 3.6 Flash)" },
      { value: "groq", label: "Groq (gpt-oss-120b)" },
      { value: "deepseek", label: "DeepSeek (deepseek-v4-flash)" },
      { value: "ollama", label: "Ollama (local, no API key)" },
    ]);

    const patterns = await choose(
      rl,
      "Which patterns? (select multiple)",
      [
        { value: "supervisor", label: "Supervisor — central coordinator + worker agents" },
        { value: "swarm", label: "Swarm — peer-to-peer agent handoffs" },
        { value: "hitl", label: "Human-in-the-Loop — approval before dangerous actions" },
        { value: "structured", label: "Structured Output — typed JSON responses" },
        { value: "rag", label: "RAG — retrieval-augmented generation" },
      ],
      true
    );

    const config: Config = { name, provider, patterns };

    // Create project directory
    const projectDir = path.resolve(process.cwd(), name);
    if (fs.existsSync(projectDir)) {
      console.log(`\n${YELLOW}Directory "${name}" already exists. Aborting.${RESET}`);
      process.exit(1);
    }

    console.log(`\n${DIM}Creating project...${RESET}`);
    fs.mkdirSync(projectDir, { recursive: true });

    // Write config files
    const filesToWrite = [
      { path: "package.json", content: generatePackageJson(config) },
      { path: "tsconfig.json", content: generateTsConfig() },
      { path: ".env", content: generateEnv(config) },
      { path: ".env.example", content: generateEnv(config) },
      { path: ".gitignore", content: "node_modules\ndist\n.env\n" },
      ...getPatternFiles(config),
    ];

    for (const file of filesToWrite) {
      const fullPath = path.join(projectDir, file.path);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, file.content);
    }

    // Install dependencies
    console.log(`${DIM}Installing dependencies...${RESET}\n`);
    execSync("npm install", { cwd: projectDir, stdio: "inherit" });

    // Done!
    console.log(`
${GREEN}${BOLD}Done!${RESET} Your project is ready.

  ${CYAN}cd ${name}${RESET}
  ${DIM}# Add your API key to .env${RESET}
  ${CYAN}npm run dev${RESET}

${DIM}Patterns: ${patterns.join(", ")}
Provider: ${provider}${RESET}
`);
  } finally {
    rl.close();
  }
}

// Only run the interactive CLI when executed directly. Importing this module
// (e.g. from the scaffolder tests) must not prompt. npx runs this file through a
// symlink, so resolve that before comparing.
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().catch((err) => {
    console.error("Error:", err);
    process.exit(1);
  });
}
