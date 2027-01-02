import { timingSafeEqual } from "node:crypto";
import { fastify, type FastifyError, type FastifyServerOptions, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { Command } from "@langchain/langgraph";
import { AIMessageChunk, BaseMessage } from "@langchain/core/messages";
import {
  httpError,
  validateHistoryBefore,
  validateHistoryLimit,
  validateMessages,
  validateThreadId,
} from "./validation";
import { getThread, pendingInterrupts, resumeValue, type ThreadState } from "./threads";

// This module deliberately imports nothing from config/env, so tests can build
// the server without API keys. index.ts owns startup (MCP, listen, shutdown).

// -- Types --

interface InvokeBody {
  messages?: unknown;
  thread_id?: unknown;
}

interface ResumeBody {
  thread_id?: unknown;
  decision?: unknown;
  decisions?: unknown;
}

interface StreamEvent {
  type: "token" | "message" | "interrupt" | "done" | "error";
  content?: string | unknown;
  node?: string;
  agent?: string;
  thread_id?: string;
}

export interface HistoryOptions {
  limit?: number;
  before?: { configurable?: { thread_id?: string; checkpoint_id?: string } };
}

/**
 * The routes only need this structural slice of a compiled graph. The apps
 * are a mix of `createAgent` agents and a custom StateGraph (swarm), whose
 * full generic types don't unify — this interface is what they share.
 */
export interface AppGraph {
  invoke(
    input: unknown,
    config?: unknown
  ): Promise<{ messages: BaseMessage[] } & Record<string, unknown>>;
  stream(
    input: unknown,
    config?: unknown
  ): Promise<AsyncIterable<[unknown, { langgraph_node?: string; lc_agent_name?: unknown } | undefined]>>;
  getState(config: unknown): Promise<ThreadState | undefined>;
  getStateHistory(config: unknown, options?: HistoryOptions): AsyncIterable<ThreadState>;
}

export const asApp = (graph: unknown) => graph as AppGraph;

/**
 * Prefixes thread ids with the app name. The apps share one checkpointer
 * (one Postgres database when DATABASE_URL is set), so without this
 * `/support` and `/swarm` on the same thread_id would read and write the same
 * conversation.
 *
 * With a customer, their id goes to the tools as `configurable.customer_id` and
 * into the prefix, so one customer can't open another's thread.
 */
function scopeThreads(name: string, app: AppGraph, customer?: string) {
  const prefix = customer ? `${name}@${encodeURIComponent(customer)}` : name;
  const scopedId = (thread_id: unknown) => `${prefix}:${thread_id}`;
  const scope = (config: unknown) => {
    const c = (config ?? {}) as { configurable?: Record<string, unknown> };
    return {
      ...c,
      configurable: {
        ...c.configurable,
        thread_id: scopedId(c.configurable?.thread_id),
        ...(customer ? { customer_id: customer } : {}),
      },
    };
  };
  const scoped: AppGraph = {
    invoke: (input, config) => app.invoke(input, scope(config)),
    stream: (input, config) => app.stream(input, scope(config)),
    getState: (config) => app.getState(scope(config)),
    getStateHistory: (config, options) =>
      app.getStateHistory(
        scope(config),
        options?.before ? { ...options, before: scope(options.before) } : options
      ),
  };
  return { ...scoped, scopedId };
}

export interface BuildServerOptions {
  /** Shown on /health. */
  mcpToolsLoaded?: number;
  /** Runs when the server closes (best-effort). */
  onClose?: () => Promise<void>;
  /** When set, every route except /health needs `Authorization: Bearer <apiKey>`. */
  apiKey?: string;
  /** Fastify logger options, e.g. `{ level: "info" }`. Logging is off when unset. */
  logger?: FastifyServerOptions["logger"];
  /** Abort runs that take longer than this. No limit when unset or 0. */
  runTimeoutMs?: number;
}

// -- Helpers --

function parseBody<T>(raw: unknown): T {
  return (raw ?? {}) as T;
}

function lastMessageContent(messages: BaseMessage[]): string | undefined {
  const last = messages.at(-1);
  if (!last) return undefined;
  return last.text;
}

// -- Server --

/** Builds the Fastify app and registers every route. Does not call listen(). */
export function buildServer(
  apps: Record<string, AppGraph>,
  options: BuildServerOptions = {}
): FastifyInstance {
  const { apiKey, logger = false, runTimeoutMs } = options;
  // Long route params reach validateThreadId (and get its clear 400) instead
  // of being rejected by the router's default 100-character limit with a 414.
  const server = fastify({ logger, routerOptions: { maxParamLength: 4096 } });

  server.setErrorHandler(async (error: FastifyError, req: FastifyRequest, reply: FastifyReply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500) req.log.error(error);
    return reply.status(status).send({
      error: error.message,
      ...(status === 500 ? { hint: "Check server logs for details" } : {}),
    });
  });

  if (apiKey) {
    const expected = Buffer.from(`Bearer ${apiKey}`);
    server.addHook("onRequest", async (req) => {
      if (req.routeOptions.url === "/health") return;
      const given = Buffer.from(req.headers.authorization ?? "");
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        throw httpError(401, "Missing or invalid API key");
      }
    });
  }

  const timeoutSignal = () => (runTimeoutMs ? AbortSignal.timeout(runTimeoutMs) : undefined);
  const timedOut = () => httpError(504, `Run timed out after ${runTimeoutMs}ms`);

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

  /** Runs one invoke, turning a timeout abort into a 504. */
  async function invokeWithTimeout(app: AppGraph, input: unknown, config: Record<string, unknown>) {
    const signal = timeoutSignal();
    try {
      return await app.invoke(input, { ...config, signal });
    } catch (err) {
      if (signal?.aborted) throw timedOut();
      throw providerError(err);
    }
  }

  /**
   * The app for this request. `X-Customer-Id` is trusted as is, so it must come from
   * your own backend after it has checked who is logged in, never from a browser.
   */
  function getApp(req: FastifyRequest<{ Params: { app: string } }>) {
    const name = req.params.app;
    if (!Object.hasOwn(apps, name)) {
      throw httpError(404, `Unknown app: "${name}". Available: ${Object.keys(apps).join(", ")}`);
    }
    return scopeThreads(name, apps[name], req.headers["x-customer-id"]?.toString().trim());
  }

  const running = new Set<string>();

  /**
   * Claims a thread for one run and returns the function that releases it.
   * Two runs on one thread overwrite each other's messages, and two approvals
   * of one pause would run the approved action twice (#60).
   *
   * ponytail: in-process, so it covers one server. Several servers sharing a
   * Postgres need a database lock (e.g. pg_advisory_lock) as well.
   */
  function claimThread(app: ReturnType<typeof getApp>, thread_id: string): () => void {
    const id = app.scopedId(thread_id);
    if (running.has(id)) {
      throw httpError(409, `Thread "${thread_id}" already has a run in progress`);
    }
    running.add(id);
    return () => running.delete(id);
  }

  // -- Routes --

  server.post<{ Params: { app: string } }>("/:app/invoke", async (req, reply) => {
    const app = getApp(req);
    const body = parseBody<InvokeBody>(req.body);
    const messages = validateMessages(body.messages);
    const thread_id = validateThreadId(body.thread_id);

    const config = { configurable: { thread_id } };
    const release = claimThread(app, thread_id);
    try {
      const result = await invokeWithTimeout(app, { messages }, config);

      return reply.send({
        thread_id,
        messages: result.messages,
        structuredResponse: (result as Record<string, unknown>).structuredResponse ?? null,
        lastMessage: lastMessageContent(result.messages),
        // Non-empty = paused for approval; answer via POST /:app/resume.
        interrupts: pendingInterrupts(await app.getState(config)),
      });
    } finally {
      release();
    }
  });

  server.post<{ Params: { app: string } }>("/:app/stream", async (req, reply) => {
    const app = getApp(req);
    const body = parseBody<InvokeBody>(req.body);
    const messages = validateMessages(body.messages);
    const thread_id = validateThreadId(body.thread_id);

    // Before the headers go out, so a busy thread is still a plain 409.
    const release = claimThread(app, thread_id);

    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    const controller = new AbortController();
    // Client went away (closed tab, refresh, dropped connection): stop the run.
    reply.raw.on("close", () => {
      if (!reply.raw.writableFinished) controller.abort();
    });
    const timeout = timeoutSignal();
    const signal = timeout ? AbortSignal.any([controller.signal, timeout]) : controller.signal;

    const send = (event: StreamEvent) => {
      if (controller.signal.aborted) return;
      reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      const stream = await app.stream(
        { messages },
        {
          configurable: { thread_id },
          streamMode: "messages",
          signal,
        }
      );

      for await (const [chunk, metadata] of stream) {
        const node = metadata?.langgraph_node ?? "unknown";
        // Nested agents share node names such as model_request. LangChain
        // supplies the actual agent name separately in the stream metadata.
        const agent = typeof metadata?.lc_agent_name === "string" ? metadata.lc_agent_name : undefined;

        if (chunk instanceof AIMessageChunk) {
          // Reasoning chunks have no text; don't emit empty token events.
          if (chunk.text) send({ type: "token", content: chunk.text, node, agent });
        } else if (chunk && typeof chunk === "object" && "content" in chunk) {
          send({ type: "message", content: (chunk as BaseMessage).content, node, agent });
        }
      }

      const interrupts = pendingInterrupts(
        await app.getState({ configurable: { thread_id } })
      );
      if (interrupts.length > 0) {
        send({ type: "interrupt", content: interrupts, thread_id });
      }
      send({ type: "done", thread_id });
    } catch (err) {
      // An abort means the client left; there's nobody to report an error to.
      if (controller.signal.aborted) return;
      if (timeout?.aborted) {
        send({ type: "error", content: timedOut().message });
        return;
      }
      req.log.error(err);
      const mapped = providerError(err);
      const msg = mapped instanceof Error ? mapped.message : "Stream failed";
      send({ type: "error", content: msg });
    } finally {
      release();
      reply.raw.end();
    }
  });

  server.post<{ Params: { app: string } }>("/:app/resume", async (req, reply) => {
    const app = getApp(req);
    const body = parseBody<ResumeBody>(req.body);
    // No default here: a generated id would never match a paused thread.
    if (body.thread_id === undefined) {
      throw httpError(400, '"thread_id" is required');
    }
    const thread_id = validateThreadId(body.thread_id);

    // Claimed before the state is read: the check below is only safe if no
    // other approval can slip in between it and the run.
    const release = claimThread(app, thread_id);
    try {
      // Without this check a Command sent to a thread that isn't paused is a
      // silent no-op that still returns 200 — an approval UI would report
      // "approved" for something that was never waiting.
      const state = await getThread(app, thread_id);
      if (pendingInterrupts(state).length === 0) {
        throw httpError(409, `Thread "${thread_id}" is not waiting for a decision`);
      }
      const resume = resumeValue(state, body);

      const config = { configurable: { thread_id } };
      const result = await invokeWithTimeout(app, new Command({ resume }), config);

      return reply.send({
        thread_id,
        messages: result.messages,
        lastMessage: lastMessageContent(result.messages),
        // A resumed run can pause again (e.g. a second approval).
        interrupts: pendingInterrupts(await app.getState(config)),
      });
    } finally {
      release();
    }
  });

  server.get<{
    Params: { app: string; threadId: string };
    Querystring: { limit?: unknown; before?: unknown };
  }>(
    "/:app/threads/:threadId/history",
    async (req, reply) => {
      const app = getApp(req);
      const threadId = validateThreadId(req.params.threadId);
      const limit = validateHistoryLimit(req.query.limit);
      const before = validateHistoryBefore(req.query.before);
      const config = { configurable: { thread_id: threadId } };

      await getThread(app, threadId);

      const historyOptions: HistoryOptions = {
        limit,
        ...(before
          ? {
              before: {
                configurable: {
                  thread_id: threadId,
                  checkpoint_id: before,
                },
              },
            }
          : {}),
      };

      const states: {
        checkpointId: string | null;
        values: unknown;
        next: string[];
        tasks: unknown[];
        createdAt: string | null;
      }[] = [];
      for await (const snapshot of app.getStateHistory(config, historyOptions)) {
        states.push({
          checkpointId: snapshot.config?.configurable?.checkpoint_id ?? null,
          values: snapshot.values ?? null,
          next: snapshot.next ?? [],
          tasks: snapshot.tasks ?? [],
          createdAt: snapshot.createdAt ?? null,
        });
      }

      const nextBefore = states.length === limit ? (states.at(-1)?.checkpointId ?? null) : null;
      return reply.send({ history: states, nextBefore });
    }
  );

  server.get<{ Params: { app: string; threadId: string } }>(
    "/:app/threads/:threadId",
    async (req, reply) => {
      const threadId = validateThreadId(req.params.threadId);
      const state = await getThread(getApp(req), threadId);

      return reply.send({
        values: state.values,
        next: state.next ?? [],
        tasks: state.tasks ?? [],
      });
    }
  );

  // Health checks hit this every few seconds; keep them out of the info logs.
  server.get("/health", { logLevel: "warn" }, async () => ({
    status: "ok",
    apps: Object.keys(apps),
    mcpToolsLoaded: options.mcpToolsLoaded ?? 0,
  }));

  // -- Cleanup --

  const { onClose } = options;
  if (onClose) {
    server.addHook("onClose", async () => {
      try {
        await onClose();
      } catch {
        // Cleanup is best-effort
      }
    });
  }

  return server;
}