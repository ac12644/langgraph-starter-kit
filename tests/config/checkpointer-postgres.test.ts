import type { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { poolOptions, saverPool, setup, end } = vi.hoisted(() => ({
  poolOptions: vi.fn(),
  saverPool: vi.fn(),
  setup: vi.fn(),
  end: vi.fn(),
}));

vi.mock("pg", async () => {
  const { EventEmitter } = await import("node:events");
  class Pool extends EventEmitter {
    constructor(options: unknown) {
      super();
      poolOptions(options);
    }
  }
  return { Pool };
});

vi.mock("@langchain/langgraph-checkpoint-postgres", async () => {
  const { Pool } = await import("pg");
  class PostgresSaver {
    constructor(pool: unknown) {
      saverPool(pool);
    }
    static fromConnString(connectionString: string) {
      return new PostgresSaver(new Pool({ connectionString }));
    }
    setup() { return setup(); }
    end() { return end(); }
  }
  return { PostgresSaver };
});

const databaseUrl = "postgresql://localhost/synthetic";

function createdPool(): EventEmitter {
  return saverPool.mock.calls[0]![0] as EventEmitter;
}

describe("Postgres checkpointer", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    vi.stubEnv("LLM_PROVIDER", "ollama");
    vi.stubEnv("DATABASE_URL", databaseUrl);
    setup.mockResolvedValue(undefined);
    end.mockResolvedValue(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("observes idle pool errors before setup, rather than throwing an unhandled error", async () => {
    setup.mockImplementation(async () => {
      expect(createdPool().listenerCount("error")).toBe(1);
    });
    const { getCheckpointer } = await import("../../src/config/checkpointer");
    await getCheckpointer();
    const error = new Error("terminating connection due to administrator command");
    expect(() => createdPool().emit("error", error)).not.toThrow();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(error.message));
  });

  it("shares one pool and saver, and closes it through the saver on shutdown", async () => {
    const { getCheckpointer, closeCheckpointer } = await import("../../src/config/checkpointer");
    const first = await getCheckpointer();
    expect(await getCheckpointer()).toBe(first);
    expect(poolOptions).toHaveBeenCalledExactlyOnceWith({ connectionString: databaseUrl });
    expect(saverPool).toHaveBeenCalledTimes(1);
    expect(setup).toHaveBeenCalledTimes(1);
    await closeCheckpointer();
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("does not suppress setup failures", async () => {
    const error = new Error("migration failed");
    setup.mockRejectedValueOnce(error);
    const { getCheckpointer } = await import("../../src/config/checkpointer");
    await expect(getCheckpointer()).rejects.toBe(error);
  });

  it("uses the in-memory checkpointer without constructing a Postgres pool", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const { getCheckpointer, closeCheckpointer } = await import("../../src/config/checkpointer");
    const first = await getCheckpointer();
    expect(await getCheckpointer()).toBe(first);
    expect(poolOptions).not.toHaveBeenCalled();
    expect(saverPool).not.toHaveBeenCalled();
    await closeCheckpointer();
    expect(end).not.toHaveBeenCalled();
  });
});
