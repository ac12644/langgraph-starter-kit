import { describe, expect, it, vi } from "vitest";
import { AIMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { makeAgent } from "../../src/agents/factory";
import { asApp, buildServer, type AppGraph, type HistoryOptions } from "../../src/server/app";
import { DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT } from "../../src/server/validation";
import { ScriptedToolCallingModel } from "../helpers/scripted-model";

describe("GET /:app/threads/:threadId/history pagination", () => {
  it("paginates checkpoints with limit and before against a real checkpointer", async () => {
    const agent = makeAgent({
      name: "chat",
      llm: new ScriptedToolCallingModel([
        new AIMessage("reply 1"),
        new AIMessage("reply 2"),
        new AIMessage("reply 3"),
      ]),
      checkpointer: new MemorySaver(),
    });
    const server = buildServer({ chat: asApp(agent) });

    try {
      for (const content of ["turn 1", "turn 2", "turn 3"]) {
        const res = await server.inject({
          method: "POST",
          url: "/chat/invoke",
          payload: { thread_id: "t-hist", messages: [{ role: "user", content }] },
        });
        expect(res.statusCode).toBe(200);
      }

      // Collect all checkpoints in one larger page as ground truth.
      const fullRes = await server.inject({
        method: "GET",
        url: "/chat/threads/t-hist/history?limit=100",
      });
      expect(fullRes.statusCode).toBe(200);
      const full = fullRes.json() as {
        history: { checkpointId: string | null }[];
        nextBefore: string | null;
      };
      expect(full.history.length).toBeGreaterThanOrEqual(4);
      expect(full.nextBefore).toBeNull();
      const allIds = full.history.map((h) => h.checkpointId);
      expect(allIds.every((id) => typeof id === "string" && id.length > 0)).toBe(true);

      // Walk the same history 2 checkpoints at a time using `before`.
      const pagedIds: (string | null)[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 10; page++) {
        const qs = cursor ? `?limit=2&before=${encodeURIComponent(cursor)}` : "?limit=2";
        const res = await server.inject({
          method: "GET",
          url: `/chat/threads/t-hist/history${qs}`,
        });
        expect(res.statusCode).toBe(200);
        const body = res.json() as {
          history: { checkpointId: string | null }[];
          nextBefore: string | null;
        };
        expect(body.history.length).toBeLessThanOrEqual(2);
        pagedIds.push(...body.history.map((h) => h.checkpointId));
        cursor = body.nextBefore;
        if (!cursor) break;
      }

      expect(pagedIds).toEqual(allIds);
    } finally {
      await server.close();
    }
  });

  it("passes limit and scoped before directly to getStateHistory", async () => {
    const calls: { config: unknown; options: HistoryOptions | undefined }[] = [];
    const fakeApp: AppGraph = {
      invoke: vi.fn(),
      stream: vi.fn(),
      getState: vi.fn(async () => ({
        values: { messages: [] },
        next: [],
        tasks: [],
        createdAt: "2027-01-01T00:00:00.000Z",
      })),
      async *getStateHistory(config: unknown, options?: HistoryOptions) {
        calls.push({ config, options });
        yield {
          values: { messages: [] },
          next: [],
          tasks: [],
          createdAt: "2027-01-01T00:00:00.000Z",
          config: { configurable: { checkpoint_id: "ckpt-9" } },
        };
      },
    };
    const server = buildServer({ chat: fakeApp });

    try {
      const defaultRes = await server.inject({
        method: "GET",
        url: "/chat/threads/t1/history",
      });
      expect(defaultRes.statusCode).toBe(200);
      expect(calls[0]?.options).toEqual({ limit: DEFAULT_HISTORY_LIMIT });

      const pagedRes = await server.inject({
        method: "GET",
        url: "/chat/threads/t1/history?limit=5&before=ckpt-10",
        headers: { "x-customer-id": "cust-1" },
      });
      expect(pagedRes.statusCode).toBe(200);
      expect(calls[1]?.options).toEqual({
        limit: 5,
        before: {
          configurable: {
            thread_id: "chat@cust-1:t1",
            customer_id: "cust-1",
            checkpoint_id: "ckpt-10",
          },
        },
      });
    } finally {
      await server.close();
    }
  });

  it("rejects invalid limit or before query parameters with 400", async () => {
    const fakeApp: AppGraph = {
      invoke: vi.fn(),
      stream: vi.fn(),
      getState: vi.fn(),
      async *getStateHistory() {},
    };
    const server = buildServer({ chat: fakeApp });

    try {
      for (const qs of [
        "?limit=0",
        "?limit=-5",
        "?limit=abc",
        "?limit=1.5",
        `?limit=${MAX_HISTORY_LIMIT + 1}`,
        "?before=",
        "?before=%20%20",
      ]) {
        const res = await server.inject({
          method: "GET",
          url: `/chat/threads/t1/history${qs}`,
        });
        expect(res.statusCode).toBe(400);
      }
      expect(fakeApp.getState).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });
});
