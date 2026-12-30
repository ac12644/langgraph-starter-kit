import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { AIMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { MemorySaver, interrupt } from "@langchain/langgraph";
import { humanInTheLoopMiddleware } from "langchain";
import { makeAgent } from "../../src/agents/factory";
import { makeSupervisor } from "../../src/agents/supervisor";
import { asApp, buildServer, type AppGraph } from "../../src/server/app";
import { escalateToHuman, initiateReturn, issueRefund, resetSupportData, SUPPORT_APPROVALS, supportActivity } from "../../src/tools/support";
import { ScriptedToolCallingModel } from "../helpers/scripted-model";

/**
 * Approvals come from humanInTheLoopMiddleware. A bad answer must come back
 * as a 400 and leave the thread paused, so the caller can answer again: the
 * middleware itself throws, which is a 500 on a plain agent and, under a
 * supervisor, a tool error the model reads while the run carries on.
 */

const approvals = () => humanInTheLoopMiddleware({ interruptOn: SUPPORT_APPROVALS });

const call = (name: string, args: Record<string, unknown>, id = "c1") =>
  new AIMessage({ content: "", tool_calls: [{ id, name, args }] });

const refundCall = call("issue_refund", { orderId: "ORD-503", reason: "broken" });

function refundAgent() {
  return makeAgent({
    name: "billing",
    llm: new ScriptedToolCallingModel([refundCall, new AIMessage("Refund done.")]),
    tools: [issueRefund],
    checkpointer: new MemorySaver(),
    middleware: [approvals()],
  });
}

/** The same tool one level down, under a supervisor. */
async function supervisedRefundAgent() {
  const llm = new ScriptedToolCallingModel([
    call("billing", { task: "refund ORD-503" }, "s1"),
    refundCall,
    new AIMessage("Refund done."),
    new AIMessage("The refund was issued."),
  ]);
  const billing = makeAgent({ name: "billing", llm, tools: [issueRefund], middleware: [approvals()] });
  return makeSupervisor({
    subagents: [{ name: "billing", description: "Handles refunds.", agent: billing }],
    llm,
    checkpointer: new MemorySaver(),
  });
}

const servers: FastifyInstance[] = [];
const ALICE = { "x-customer-id": "C-1001" };

beforeEach(resetSupportData);

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function invoke(app: AppGraph, headers: Record<string, string> = ALICE) {
  const server = buildServer({ chat: app });
  servers.push(server);
  const res = await server.inject({
    method: "POST",
    url: "/chat/invoke",
    headers,
    payload: { messages: [{ role: "user", content: "refund ORD-503" }], thread_id: "t1" },
  });
  return { server, body: res.json() };
}

async function pausedServer(app: AppGraph) {
  const { server, body } = await invoke(app);
  expect(body.interrupts).toHaveLength(1);
  return server;
}

const resume = (server: FastifyInstance, payload: Record<string, unknown>, headers: Record<string, string> = ALICE) =>
  server.inject({ method: "POST", url: "/chat/resume", headers, payload: { thread_id: "t1", ...payload } });

describe.each([
  ["agent", async () => asApp(refundAgent()), "Refund done."],
  ["agent under a supervisor", async () => asApp(await supervisedRefundAgent()), "The refund was issued."],
])("POST /:app/resume with an %s", (_label, build, finalReply) => {
  it("describes the pending action", async () => {
    const { body } = await invoke(await build());
    expect(body.interrupts[0].value.actionRequests).toEqual([
      expect.objectContaining({
        name: "issue_refund",
        description: 
          "Refund order ORD-503 (Mechanical Keyboard, $149.99, processing) for Alice Johnson (C-1001)? " +
          "Earlier refunds: none. Reason: broken",
      }),
    ]);
  });

  it("rejects an invalid answer with 400 and keeps the thread paused", async () => {
    const server = await pausedServer(await build());

    for (const decision of ["maybe", "yes", 42, { type: "edit" }]) {
      const res = await resume(server, { decision });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('"decision" must be one of: "approve", "reject"');
    }
    const tooMany = await resume(server, { decision: ["approve", "approve"] });
    expect(tooMany.json().error).toBe('"decision" needs one answer per action: 1 pending, got 2');
    const missing = await resume(server, {});
    expect(missing.json().error).toBe('"decision" is required');

    // Still waiting, and a valid answer goes through. Had a bad answer
    // reached the agent, it would have used up a scripted reply and the final
    // message would differ.
    const ok = await resume(server, { decision: "approve" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().interrupts).toEqual([]);
    expect(ok.json().lastMessage).toBe(finalReply);
    expect(supportActivity().refunds).toEqual(["ORD-503"]);
  });
});

it("does not run a rejected action", async () => {
  const server = await pausedServer(asApp(refundAgent()));

  const res = await resume(server, { decision: { type: "reject", message: "Not eligible." } });
  expect(res.statusCode).toBe(200);
  const text = JSON.stringify(res.json().messages);
  expect(text).toContain("Not eligible.");
  expect(supportActivity().refunds).toEqual([]);
});

describe("support approvals", () => {
  it.each([
    ["issue_refund", issueRefund, { orderId: "ORD-503", reason: "broken" }],
    ["initiate_return", initiateReturn, { orderId: "ORD-501", reason: "broken" }],
    ["escalate_to_human", escalateToHuman, { reason: "angry" }],
  ] as const)("%s waits for approve or reject", async (name, approvalTool, args) => {
    const agent = makeAgent({
      name: "support",
      llm: new ScriptedToolCallingModel([call(name, args), new AIMessage("ok")]),
      tools: [approvalTool],
      checkpointer: new MemorySaver(),
      middleware: [approvals()],
    });
    const server = await pausedServer(asApp(agent));
    expect((await resume(server, { decision: "yes" })).statusCode).toBe(400);
    expect((await resume(server, { decision: "approve" })).statusCode).toBe(200);
  });

  // No point asking a human about something the tool will refuse.
  it.each([
    ["issue_refund", issueRefund, { orderId: "ORD-999", reason: "x" }, "ORD-999"],
    ["issue_refund", issueRefund, { orderId: "ORD-504", reason: "x" }, "not found"],
    ["issue_refund", issueRefund, { orderId: "ORD-501", reason: "x" }, "returned first"],
    ["initiate_return", initiateReturn, { orderId: "ORD-503", reason: "x" }, "Cannot initiate return"],
  ] as const)("%s skips the approval when the tool would refuse", async (name, approvalTool, args, toolReply) => {
    const agent = makeAgent({
      name: "support",
      llm: new ScriptedToolCallingModel([call(name, args), new AIMessage("ok")]),
      tools: [approvalTool],
      checkpointer: new MemorySaver(),
      middleware: [approvals()],
    });
    const { body } = await invoke(asApp(agent));
    expect(body.interrupts).toEqual([]);
    expect(JSON.stringify(body.messages)).toContain(toolReply);
  });
});

it("tells the approver about earlier refunds", async () => {
  await issueRefund.invoke({ orderId: "ORD-503", reason: "x" }, { configurable: { customer_id: "C-1001" } });
  const agent = makeAgent({
    name: "returns",
    llm: new ScriptedToolCallingModel([call("initiate_return", { orderId: "ORD-501", reason: "broken" })]),
    tools: [initiateReturn],
    checkpointer: new MemorySaver(),
    middleware: [approvals()],
  });
  const { body } = await invoke(asApp(agent));
  expect(body.interrupts[0].value.actionRequests[0].description).toContain("Earlier refunds: ORD-503.");
});

it("pays once when the order is refunded elsewhere while an approval waits", async () => {
  const server = await pausedServer(asApp(refundAgent()));
  await issueRefund.invoke({ orderId: "ORD-503", reason: "x" }, { configurable: { customer_id: "C-1001" } });
  const res = await resume(server, { decision: "approve" });
  expect(JSON.stringify(res.json().messages)).toContain("already refunded");
  expect(supportActivity().refunds).toEqual(["ORD-503"]);
});

describe("X-Customer-Id", () => {
  it("is needed for a refund, whatever the chat says", async () => {
    const { body } = await invoke(asApp(await supervisedRefundAgent()), {});
    expect(body.interrupts).toEqual([]);
    expect(supportActivity().refunds).toEqual([]);
  });

  it("keeps one customer out of another's thread", async () => {
    const server = await pausedServer(asApp(refundAgent()));
    const get = (url: string, headers: Record<string, string>) => server.inject({ method: "GET", url, headers });

    expect((await get("/chat/threads/t1", ALICE)).statusCode).toBe(200);
    for (const headers of [{}, { "x-customer-id": "C-1002" }] as Record<string, string>[]) {
      expect((await get("/chat/threads/t1", headers)).statusCode).toBe(404);
      expect((await get("/chat/threads/t1/history", headers)).statusCode).toBe(404);
      expect((await resume(server, { decision: "approve" }, headers)).statusCode).toBe(404);
    }
    // A thread id can't be written to look like another customer's.
    expect((await get("/chat/threads/C-1001:t1", {})).statusCode).toBe(404);
    expect(supportActivity().refunds).toEqual([]);
  });
});

// Plain interrupt() calls (see docs/BUILDING.md) still get their
// responseSchema checked.
it("checks a custom interrupt's responseSchema", async () => {
  const confirm = tool(
    async () => (interrupt("Proceed?", { responseSchema: z.enum(["yes", "no"]) }) === "yes" ? "done" : "skipped"),
    { name: "confirm", description: "Asks first", schema: z.object({}) }
  );
  const agent = makeAgent({
    name: "custom",
    llm: new ScriptedToolCallingModel([call("confirm", {}), new AIMessage("ok")]),
    tools: [confirm],
    checkpointer: new MemorySaver(),
  });
  const server = await pausedServer(asApp(agent));

  const res = await resume(server, { decision: "maybe" });
  expect(res.statusCode).toBe(400);
  expect(res.json().error).toBe('"decision" must be one of: "yes", "no"');
  expect((await resume(server, { decision: "yes" })).statusCode).toBe(200);
});
