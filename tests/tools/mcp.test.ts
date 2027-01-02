import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { MCPAdapter } from "@langchain/mcp-adapters";

function writeMockMcpServer(dir: string, toolName = "ping", inputSchema: object = { type: "object", properties: {} }): string {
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
          inputSchema: ${JSON.stringify(inputSchema)},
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

  it("does not wait for a skipped HTTP server when closing", async () => {
    // Accepts requests, but never answers.
    const server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const dir = mkdtempSync(join(tmpdir(), "mcp-"));
    tempDirs.push(dir);
    const configPath = join(dir, "mcp-silent-http.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        silent: { transport: "http", url: `http://127.0.0.1:${port}/mcp` },
        good: { transport: "stdio", command: process.execPath, args: [writeMockMcpServer(dir, "ping")] },
      }),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const { loadMcpTools } = await import("../../src/tools/mcp");
      const result = await loadMcpTools(configPath, 4_000);
      expect(result.tools.map((t) => t.name)).toEqual(["ping"]);

      const start = Date.now();
      await result.client?.close();
      expect(Date.now() - start).toBeLessThan(8_000);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 60_000);

  it("skips servers that never reply, stops their processes and loads the others", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-"));
    tempDirs.push(dir);
    // Runs, but never answers. Writes its pid on start, so the test can look for it.
    const silentScript = join(dir, "silent.mjs");
    writeFileSync(
      silentScript,
      `import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], process.pid + "\\n");
setInterval(() => {}, 1000);`,
      "utf8",
    );
    const pidFile = join(dir, "pids.txt");
    const silent = { transport: "stdio", command: process.execPath, args: [silentScript, pidFile] };
    const configPath = join(dir, "mcp-silent.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        silentA: silent,
        silentB: silent,
        good: { transport: "stdio", command: process.execPath, args: [writeMockMcpServer(dir, "ping")] },
      }),
    );

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loadMcpTools } = await import("../../src/tools/mcp");
    const timeoutMs = 4_000;
    const start = Date.now();
    const result = await loadMcpTools(configPath, timeoutMs);

    try {
      // Less than two limits: the silent servers don't add up.
      expect(Date.now() - start).toBeLessThan(timeoutMs * 2);
      expect(result.tools.map((t) => t.name)).toEqual(["ping"]);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("silentA"));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("silentB"));

      const isRunning = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      await vi.waitFor(
        () => {
          const pids = readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
          expect(pids.length).toBeGreaterThanOrEqual(2);
          expect(pids.filter(isRunning)).toEqual([]);
        },
        { timeout: 5_000 },
      );
    } finally {
      await result.client?.close();
    }
  }, 20_000);

  it("removes MCP schema extensions before Gemini sees a tool, preserving argument names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-"));
    tempDirs.push(dir);
    const script = writeMockMcpServer(dir, "custom_tool", {
      type: "object",
      "x-root-extension": true,
      properties: {
        "x-argument": { type: "string", "x-mcp-header": "X-Example" },
        nested: {
          type: "array",
          items: {
            type: "object",
            properties: { field: { type: "string", "x-extra": "ignored" } },
          },
        },
      },
      required: ["x-argument"],
    });
    const configPath = join(dir, "mcp-extensions.json");
    writeFileSync(configPath, JSON.stringify({
      mock: { transport: "stdio", command: process.execPath, args: [script] },
    }));
    const { loadMcpTools } = await import("../../src/tools/mcp");
    const { ChatGoogleGenerativeAI } = await import("@langchain/google-genai");
    const result = await loadMcpTools(configPath);
    try {
      expect(result.tools).toHaveLength(1);
      const model = new ChatGoogleGenerativeAI({ model: "gemini-3.6-flash", apiKey: "fake-key" });
      const params = model.invocationParams({ tools: result.tools });
      expect(params.tools).toEqual([{
        functionDeclarations: [{
          name: "custom_tool",
          description: "Mock tool custom_tool",
          parameters: {
            type: "object",
            properties: {
              "x-argument": { type: "string" },
              nested: { type: "array", items: { type: "object", properties: { field: { type: "string" } } } },
            },
            required: ["x-argument"],
          },
        }],
      }]);
    } finally {
      await result.client?.close();
    }
  });

  it.each(["add", "multiply", "transfer_to_bob"])(
    "throws when a server exposes the built-in tool name %s",
    async (toolName) => {
      const dir = mkdtempSync(join(tmpdir(), "mcp-"));
      tempDirs.push(dir);
      const configPath = join(dir, "mcp-clash.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          math: { transport: "stdio", command: process.execPath, args: [writeMockMcpServer(dir, toolName)] },
        }),
      );

      const { loadMcpTools } = await import("../../src/tools/mcp");
      await expect(loadMcpTools(configPath)).rejects.toThrow(`"${toolName}" is already a built-in tool`);
    },
  );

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
