import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { AIMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { humanInTheLoopMiddleware } from "langchain";
import { getPatternFiles } from "../../create-langgraph-app/create";
import { makeAgent } from "../../src/agents/factory";
import { makeSupervisor } from "../../src/agents/supervisor";
import { asApp, buildServer, type AppGraph, type BuildServerOptions } from "../../src/server/app";
import { ScriptedToolCallingModel } from "../helpers/scripted-model";

/** Keeps the history each model call was sent. */
class RecordingModel extends ScriptedToolCallingModel {
  calls: BaseMessage[][] = [];
  override async _generate(messages: BaseMessage[]) {
    this.calls.push(messages);
    return super._generate(messages);
  }
}

const servers: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const call = (id: string, name: string, args = {}) => ({ id, name, args });
const calls = (...tool_calls: ReturnType<typeof call>[]) => new AIMessage({ content: "", tool_calls });

function client(app: AppGraph, options?: BuildServerOptions) {
  const server = buildServer({ chat: app }, options);
  servers.push(server);
  const post = (route: string, payload: Record<string, unknown>) =>
    server.inject({ method: "POST", url: `/chat/${route}`, payload: { thread_id: "t1", ...payload } });
  return { post, say: (route = "invoke") => post(route, { messages: [{ role: "user", content: "go" }] }) };
}

/** `pay` hangs for as long as `hang()` says so; `look` always answers. */
function payTools(hang = () => false) {
  const paid: number[] = [];
  const pay = tool(
    async () => {
      if (hang()) await new Promise((resolve) => setTimeout(resolve, 400));
      paid.push(1);
      return "paid";
    },
    { name: "pay", description: "Pays", schema: z.object({}) }
  );
  const look = tool(async () => "seen", { name: "look", description: "Looks", schema: z.object({}) });
  return { paid, tools: [pay, look] };
}

const approvePay = () => humanInTheLoopMiddleware({ interruptOn: { pay: { allowedDecisions: ["approve", "reject"] } } });

describe("a message sent while an approval is pending", () => {
  it.each(["invoke", "stream"])("gets a 409 from /%s, and the approval still works", async (route) => {
    const { paid, tools } = payTools();
    const agent = makeAgent({
      name: "chat",
      llm: new ScriptedToolCallingModel([calls(call("c1", "pay")), new AIMessage("done"), new AIMessage("hi")]),
      tools,
      checkpointer: new MemorySaver(),
      middleware: [approvePay()],
    });
    const { post, say } = client(asApp(agent));
    expect((await say()).json().interrupts).toHaveLength(1);

    const refused = await say(route);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toContain("/resume");

    const resumed = await post("resume", { decision: "approve" });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json().lastMessage).toBe("done");
    expect(paid).toHaveLength(1);
    expect((await say(route)).statusCode).toBe(200);
  });

  it("can still be answered when an approval inside a subagent times out", async () => {
    let slow = true;
    const { tools } = payTools(() => slow);
    const llm = new ScriptedToolCallingModel([
      calls(call("s1", "payer", { task: "pay" })),
      calls(call("c1", "pay")),
      ...Array.from({ length: 4 }, () => new AIMessage("done")),
    ]);
    const payer = makeAgent({ name: "payer", llm, tools, middleware: [approvePay()] });
    const app = await makeSupervisor({
      subagents: [{ name: "payer", description: "Pays", agent: payer }],
      llm,
      checkpointer: new MemorySaver(),
    });
    const { post, say } = client(asApp(app), { runTimeoutMs: 200 });
    expect((await say()).json().interrupts).toHaveLength(1);
    expect((await post("resume", { decision: "approve" })).statusCode).toBe(504);

    slow = false;
    // Whether or not it still counts as paused, the thread must not be stuck.
    if ((await say()).statusCode === 409) {
      expect((await post("resume", { decision: "approve" })).statusCode).toBe(200);
    }
    expect((await say()).statusCode).toBe(200);
  });
});

describe("a tool call that never finished", () => {
  it.each(["invoke", "stream"])("has a result in the next message's history after /%s times out", async (route) => {
    let slow = true;
    const { tools } = payTools(() => slow);
    const llm = new RecordingModel([calls(call("c1", "pay"), call("c2", "look")), new AIMessage("unsure")]);
    const agent = makeAgent({ name: "chat", llm, tools, checkpointer: new MemorySaver() });
    const { say } = client(asApp(agent), { runTimeoutMs: 200 });
    expect((await say(route)).body).toContain("timed out");

    slow = false;
    expect((await say()).json().lastMessage).toBe("unsure");
    const history = llm.calls.at(-1)!;
    const at = history.findIndex((m) => AIMessage.isInstance(m));
    const results = history.slice(at + 1, at + 3) as ToolMessage[];
    expect(results.map((m) => m.tool_call_id).sort()).toEqual(["c1", "c2"]);
    expect(results.find((m) => m.tool_call_id === "c1")!.content).toContain("may or may not have taken effect");
    expect(history.at(-1)!.getType()).toBe("human");
  });

  it("is the only thing filled in: real results are kept as they are", async () => {
    const llm = new RecordingModel([new AIMessage("ok")]);
    const messages = [
      calls(call("a", "pay"), call("b", "look")),
      new ToolMessage({ tool_call_id: "b", content: "seen" }),
    ];
    await makeAgent({ name: "chat", llm }).invoke({ messages });
    const results = llm.calls[0].filter((m) => ToolMessage.isInstance(m));
    expect(results.map((m) => [m.tool_call_id, m.status])).toEqual([["a", "error"], ["b", undefined]]);
  });
});

describe("the generated project", () => {
  const file = (path: string) =>
    getPatternFiles({ name: "app", provider: "openai", patterns: ["hitl"] }).find((f) => f.path === path)!.content;

  it("checks for a pending decision in /invoke and /stream, before the stream headers", () => {
    const server = file("src/server.ts");
    expect(server.match(/await assertNotWaiting\(app, thread_id\)/g)).toHaveLength(2);
    expect(server.lastIndexOf("await assertNotWaiting(")).toBeLessThan(server.indexOf("writeHead(200"));
  });

  it("has the same tool call middleware as the kit", async () => {
    const { readFile } = await import("node:fs/promises");
    const block = /const answerLostToolCalls = [\s\S]*?\n\}\);/;
    const kit = (await readFile(new URL("../../src/agents/factory.ts", import.meta.url), "utf-8")).match(block)![0];
    expect(file("src/agents/factory.ts")).toContain(kit);
    expect(file("src/agents/factory.ts")).toContain("middleware: [...(middleware ?? []), answerLostToolCalls]");
  });
});
