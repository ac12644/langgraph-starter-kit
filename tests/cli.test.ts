import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loadMcpTools, closeMcp, closeCheckpointer, createApp, invoke, getState } = vi.hoisted(() => ({
  loadMcpTools: vi.fn(),
  closeMcp: vi.fn(),
  closeCheckpointer: vi.fn(),
  createApp: vi.fn(),
  invoke: vi.fn(),
  getState: vi.fn(),
}));

vi.mock("../src/tools/mcp", () => ({ loadMcpTools }));
vi.mock("../src/config/checkpointer", () => ({ closeCheckpointer }));
vi.mock("../src/apps/swarm", () => ({ createSwarmApp: createApp }));
vi.mock("../src/apps/supervisor", () => ({ createSupervisorApp: createApp }));
vi.mock("../src/apps/interrupt", () => ({ createInterruptApp: createApp }));
vi.mock("../src/apps/analyst", () => ({ createAnalystApp: createApp }));
vi.mock("../src/apps/researcher", () => ({ createResearcherApp: createApp }));
vi.mock("../src/apps/rag", () => ({ createRagApp: createApp }));
vi.mock("../src/apps/support", () => ({ createSupportApp: createApp }));

describe("CLI demo shutdown", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    vi.stubEnv("OPENAI_API_KEY", "test");
    vi.stubEnv("LLM_PROVIDER", "openai");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    loadMcpTools.mockResolvedValue({ tools: [], client: { close: closeMcp } });
    closeMcp.mockResolvedValue(undefined);
    closeCheckpointer.mockResolvedValue(undefined);
    createApp.mockResolvedValue({ invoke, getState });
    invoke.mockResolvedValue({ messages: [] });
    getState.mockResolvedValue({ next: [] });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("closes the MCP client and checkpointer after the demos finish", async () => {
    await import("../src/index");

    expect(invoke).toHaveBeenCalledTimes(7);
    expect(closeMcp).toHaveBeenCalledTimes(1);
    expect(closeCheckpointer).toHaveBeenCalledTimes(1);
    expect(closeMcp.mock.invocationCallOrder[0]).toBeGreaterThan(invoke.mock.invocationCallOrder.at(-1)!);
    expect(process.exit).not.toHaveBeenCalled();
  });

  it("closes the checkpointer even when MCP is not configured", async () => {
    loadMcpTools.mockResolvedValue({ tools: [], client: null });

    await import("../src/index");

    expect(closeMcp).not.toHaveBeenCalled();
    expect(closeCheckpointer).toHaveBeenCalledTimes(1);
  });

  it("closes both resources even when app creation fails", async () => {
    createApp.mockRejectedValueOnce(new Error("app setup failed"));

    await import("../src/index");

    expect(closeMcp).toHaveBeenCalledTimes(1);
    expect(closeCheckpointer).toHaveBeenCalledTimes(1);
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(vi.mocked(process.exit).mock.invocationCallOrder[0]).toBeGreaterThan(closeCheckpointer.mock.invocationCallOrder[0]);
  });

  it("closes both resources even when one demo fails", async () => {
    invoke.mockRejectedValueOnce(new Error("demo failed"));

    await import("../src/index");

    expect(invoke).toHaveBeenCalledTimes(7);
    expect(closeMcp).toHaveBeenCalledTimes(1);
    expect(closeCheckpointer).toHaveBeenCalledTimes(1);
    expect(process.exit).not.toHaveBeenCalled();
  });

  it("still closes the checkpointer if closing MCP fails", async () => {
    closeMcp.mockRejectedValueOnce(new Error("close failed"));

    await import("../src/index");

    expect(closeMcp).toHaveBeenCalledTimes(1);
    expect(closeCheckpointer).toHaveBeenCalledTimes(1);
    expect(process.exit).toHaveBeenCalledWith(1);
  });
});
