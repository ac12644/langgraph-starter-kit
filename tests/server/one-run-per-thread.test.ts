import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { AIMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { humanInTheLoopMiddleware } from "langchain";
import { makeAgent } from "../../src/agents/factory";
import { asApp, buildServer, type BuildServerOptions } from "../../src/server/app";
import { ScriptedToolCallingModel } from "../helpers/scripted-model";

/**
 * A thread takes one run at a time (#60). MemorySaver alone is too fast to
 * show the double approval, so reads wait 1 ms, as they would with Postgres.
 */
class SlowReadSaver extends MemorySaver {
  override async getTuple(...args: Parameters<MemorySaver["getTuple"]>) {
    await new Promise((resolve) => setTimeout(resolve, 1));
    return super.getTuple(...args);
  }
}

const servers: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const payCall = () => new AIMessage({ content: "", tool_calls: [{ id: "c1", name: "pay", args: {} }] });

/** An agent whose `pay` tool blocks until `finish()`; `started` resolves on its first call. */
function setup({ approval = false, ...options }: BuildServerOptions & { approval?: boolean } = {}) {
  let payments = 0;
  let markStarted!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const gate = new Promise<void>((resolve) => (finish = resolve));
  const pay = tool(
    async () => {
      payments++;
      markStarted();
      await gate;
      return "paid";
    },
    { name: "pay", description: "Pays", schema: z.object({}) }
  );
  const agent = makeAgent({
    name: "chat",
    llm: new ScriptedToolCallingModel([payCall(), ...Array.from({ length: 4 }, () => new AIMessage("done"))]),
    tools: [pay],
    checkpointer: new SlowReadSaver(),
    middleware: approval
      ? [humanInTheLoopMiddleware({ interruptOn: { pay: { allowedDecisions: ["approve", "reject"] } } })]
      : [],
  });
  const server = buildServer({ chat: asApp(agent) }, options);
  servers.push(server);

  const post = (route: string, payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
    server.inject({ method: "POST", url: `/chat/${route}`, headers, payload: { thread_id: "t1", ...payload } });
  const say = (route = "invoke", payload = {}, headers = {}) =>
    post(route, { messages: [{ role: "user", content: "go" }], ...payload }, headers);
  return { server, post, say, started, finish, payments: () => payments };
}

describe("one run per thread", () => {
  it("runs an approved action once when two approvals arrive together", async () => {
    const { post, say, finish, payments } = setup({ approval: true });
    finish();
    expect((await say()).json().interrupts).toHaveLength(1);

    const replies = await Promise.all([
      post("resume", { decision: "approve" }),
      post("resume", { decision: "approve" }),
    ]);

    expect(replies.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(payments()).toBe(1);
  });

  it("refuses every kind of run while one is in progress, then accepts again", async () => {
    const { post, say, started, finish } = setup();
    const first = say();
    await started;

    const busy = await Promise.all([say(), say("stream"), post("resume", { decision: "approve" })]);
    for (const res of busy) {
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toContain("already has a run in progress");
    }

    finish();
    expect((await first).statusCode).toBe(200);
    expect((await say()).statusCode).toBe(200);
  });

  it("doesn't block another thread, or another customer's thread with the same id", async () => {
    const { say, started, finish } = setup();
    const first = say();
    await started;

    expect((await say("invoke", { thread_id: "t2" })).statusCode).toBe(200);
    expect((await say("invoke", {}, { "x-customer-id": "C-1" })).statusCode).toBe(200);

    finish();
    await first;
  });

  it("frees the thread after a rejected answer, so it can be answered again", async () => {
    const { post, say, finish } = setup({ approval: true });
    finish();
    await say();

    expect((await post("resume", { decision: "maybe" })).statusCode).toBe(400);
    expect((await post("resume", { decision: "approve" })).statusCode).toBe(200);
  });

  it.each(["invoke", "stream"])("frees the thread after /%s times out", async (route) => {
    const { server, say, finish } = setup({ runTimeoutMs: 100 });
    const res = await say(route);
    expect(res.body).toContain("timed out");
    finish();

    const next = await server.inject({
      method: "POST",
      url: "/chat/resume",
      payload: { thread_id: "t1", decision: "approve" },
    });
    expect(next.json().error).not.toContain("already has a run");
  });

  it("frees the thread when a /stream client disconnects", async () => {
    const { server, say, started, finish } = setup();
    const url = await server.listen({ port: 0, host: "127.0.0.1" });
    const client = new AbortController();
    const pending = fetch(`${url}/chat/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ thread_id: "t1", messages: [{ role: "user", content: "go" }] }),
      signal: client.signal,
    })
      .then((r) => r.text())
      .catch(() => undefined);
    await started;
    client.abort();
    await pending;
    finish();

    await expect.poll(async () => (await say()).statusCode, { timeout: 3000 }).not.toBe(409);
  });
});
