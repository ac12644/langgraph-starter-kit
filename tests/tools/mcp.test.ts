import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { MCPAdapter } from "@langchain/mcp-adapters";

function writeMockMcpServer(dir: string, toolName = "ping"): string {
  const scriptPath = join(dir, `server-${toolName}.mjs`);
  const script = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-${toolName}", version: "1.0.0" },
      },
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [{
          name: ${JSON.stringify(toolName)},
          description: "Mock tool ${toolName}",
          inputSchema: { type: "object", properties: {} },
        }],
      },
    }) + "\\n");
  } else if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: "Method not found" },
    }) + "\\n");
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

// None of these connect to a server: config validation happens when the
// adapter is constructed, before any stdio process is spawned.
describe("MCP config", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.resetModules();
    // src/tools/mcp imports the env config, which checks the provider key.
    vi.stubEnv("LLM_PROVIDER", "ollama");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("the example config passes mcp-adapters validation", () => {
    const servers = JSON.parse(readFileSync("mcp-servers.example.json", "utf8"));
    expect(() => new MCPAdapter({ servers, prefixToolNameWithServerName: false })).not.toThrow();
  });

  it("rejects unknown options with the config path in the error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-"));
    tempDirs.push(dir);
    const path = join(dir, "bad.json");
    writeFileSync(path, JSON.stringify({ x: { transport: "stdio", command: "npx", bogus: true } }));
    const { loadMcpTools } = await import("../../src/tools/mcp");

    await expect(loadMcpTools(path)).rejects.toThrow(`Invalid MCP config at ${path}`);
  });

  it("warns with the path and returns no tools when the config file is missing", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loadMcpTools } = await import("../../src/tools/mcp");

    expect((await loadMcpTools("does-not-exist.json")).tools).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("does-not-exist.json"));
  });

  it("stays silent and returns no tools when MCP_SERVERS_PATH is unset", async () => {
    vi.stubEnv("MCP_SERVERS_PATH", "");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loadMcpTools } = await import("../../src/tools/mcp");

    expect((await loadMcpTools()).tools).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("skips an unreachable server with a warning and loads tools from working servers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-"));
    tempDirs.push(dir);
    const serverScript = writeMockMcpServer(dir, "ping");
    const configPath = join(dir, "mcp-servers.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        bad: { transport: "stdio", command: "this-command-does-not-exist-12345", args: [] },
        good: { transport: "stdio", command: process.execPath, args: [serverScript] },
      }),
    );

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loadMcpTools } = await import("../../src/tools/mcp");
    const result = await loadMcpTools(configPath);

    try {
      expect(result.tools.map((t) => t.name)).toEqual(["ping"]);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("bad"));
    } finally {
      await result.client?.close();
    }
  });

  it("still throws on duplicate tool names across working servers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-"));
    tempDirs.push(dir);
    const serverA = writeMockMcpServer(dir, "dup_tool");
    const serverB = writeMockMcpServer(dir, "dup_tool");
    const configPath = join(dir, "mcp-dup.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        first: { transport: "stdio", command: process.execPath, args: [serverA] },
        second: { transport: "stdio", command: process.execPath, args: [serverB] },
      }),
    );

    const { loadMcpTools } = await import("../../src/tools/mcp");
    await expect(loadMcpTools(configPath)).rejects.toThrow(/collision|dup_tool/i);
  });
});
