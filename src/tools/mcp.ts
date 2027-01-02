import { MCPAdapter, type MCPAdapterConfig } from "@langchain/mcp-adapters";
import type { DynamicStructuredTool } from "@langchain/core/tools";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { readFileSync, existsSync } from "fs";
import { MCP_SERVERS_PATH } from "../config/env";
import { add, multiply } from "./local";

interface McpLoadResult {
  tools: DynamicStructuredTool[];
  client: { close(): Promise<void> } | null;
}

// Long enough for a slow server to start, short enough not to hold up the app.
const CONNECT_TIMEOUT_MS = 10_000;

interface ServerLoad {
  skipped: boolean;
  processes: ChildProcess[];
}

const EMPTY: McpLoadResult = { tools: [], client: null };

// The kit's own tools in the agents that also get the MCP tools (the swarm and
// supervisor apps). A model rejects a tool list with the same name twice.
const BUILT_IN_TOOL_NAMES = new Set([add.name, multiply.name, "transfer_to_bob"]);

// The adapter does not expose the process of a server it is still connecting to,
// so note each one as it starts, to be able to stop a silent server. This stays
// on: when the first process of a server is stopped, the adapter tries another.
const connecting = new AsyncLocalStorage<ServerLoad>();
subscribe("child_process", (message) => {
  const load = connecting.getStore();
  if (!load) return;
  const child = (message as { process: ChildProcess }).process;
  load.processes.push(child);
  // Not spawned yet at this point, so wait for it before stopping it.
  if (load.skipped) child.once("spawn", () => stopProcess(child));
});

let _cached: McpLoadResult | null = null;

function warnSkipped(serverName: string, error: unknown): void {
  const msg = error instanceof Error ? error.message : String(error);
  console.warn(`MCP: skipping server "${serverName}" (connection failed): ${msg}`);
}

function stopProcess(child: ChildProcess): void {
  child.stdin?.end();
  child.kill();
  // In case it ignores the first signal.
  setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
}

/** The tools of one server, or none if it has not answered within `timeoutMs`. */
async function listToolsInTime(
  name: string,
  load: ServerLoad,
  adapter: MCPAdapter,
  timeoutMs: number,
): Promise<DynamicStructuredTool[]> {
  const listing = adapter.listTools();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<DynamicStructuredTool[]>((resolve) => {
    timer = setTimeout(() => {
      load.skipped = true;
      warnSkipped(name, `no answer within ${timeoutMs / 1000} s`);
      load.processes.forEach(stopProcess);
      // close() leaves a connection that is still being made, so close again
      // once that has ended.
      const close = () => adapter.close().catch(() => {});
      void close();
      listing.then(close, close);
      resolve([]);
    }, timeoutMs);
  });
  try {
    return await Promise.race([listing, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Extension annotations are understood by MCP but not by all model providers
// (Gemini rejects unknown schema fields). Walk schema positions only: an
// argument named "x-foo", an enum value or a default value is not an extension.
function stripSchemaExtensions(schema: unknown): void {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return;
  const node = schema as Record<string, unknown>;
  for (const field of Object.keys(node)) {
    if (field.startsWith("x-")) {
      delete node[field];
    } else if (["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"].includes(field)) {
      const map = node[field];
      if (typeof map === "object" && map !== null && !Array.isArray(map)) {
        for (const child of Object.values(map)) stripSchemaExtensions(child);
      }
    } else if (["items", "prefixItems", "allOf", "anyOf", "oneOf"].includes(field)) {
      const children = node[field];
      if (Array.isArray(children)) children.forEach(stripSchemaExtensions);
      else stripSchemaExtensions(children);
    } else if (["additionalProperties", "additionalItems", "contains", "propertyNames", "not", "if", "then", "else", "unevaluatedProperties", "unevaluatedItems"].includes(field)) {
      stripSchemaExtensions(node[field]);
    }
  }
}

export async function loadMcpTools(
  configPath?: string,
  timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<McpLoadResult> {
  if (_cached) return _cached;

  const filePath = configPath ?? MCP_SERVERS_PATH;
  if (!filePath) return EMPTY;
  if (!existsSync(filePath)) {
    console.warn(`MCP: config file not found at "${filePath}" — no MCP tools loaded`);
    return EMPTY;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf-8"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse MCP config at ${filePath}: ${msg}`);
  }

  if (typeof raw !== "object" || raw === null || Object.keys(raw).length === 0) {
    return EMPTY;
  }

  // mcp-servers.json is a flat map of servers. Each gets its own adapter, so
  // they connect at the same time and a silent one holds up none of the others.
  // All are created first: a config mistake stops startup before any process
  // is spawned.
  const servers = Object.entries(raw as MCPAdapterConfig["servers"]).map(([name, server]) => {
    const load: ServerLoad = { skipped: false, processes: [] };
    try {
      const adapter = new MCPAdapter({
        servers: { [name]: server },
        prefixToolNameWithServerName: false,
        onConnectionError: ({ error }) => {
          if (!load.skipped) warnSkipped(name, error);
        },
      });
      return { name, load, adapter };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid MCP config at ${filePath}: ${msg}`);
    }
  });
  const client = {
    close: async () => {
      // Skipped servers are closed when they time out. Waiting for one that is
      // still silent would hold up shutdown.
      const open = servers.filter(({ load }) => !load.skipped);
      await Promise.allSettled(open.map(({ adapter }) => adapter.close()));
    },
  };

  let tools: DynamicStructuredTool[];
  try {
    const loaded = await Promise.allSettled(
      servers.map(({ name, load, adapter }) =>
        connecting.run(load, () => listToolsInTime(name, load, adapter, timeoutMs)),
      ),
    );
    tools = loaded.flatMap((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    // Names are unprefixed, as in mcp-adapters 1.x: two servers exposing the
    // same tool name throw instead of silently shadowing each other.
    const seen = new Set<string>();
    for (const { name } of tools) {
      if (BUILT_IN_TOOL_NAMES.has(name)) {
        throw new Error(`MCP tool name collision: "${name}" is already a built-in tool (server config: ${filePath})`);
      }
      if (seen.has(name)) throw new Error(`MCP tool name collision: more than one server exposes "${name}"`);
      seen.add(name);
    }
    for (const tool of tools) {
      // The adapter keeps the original schema for call validation; only the
      // model-facing schema is sanitized.
      stripSchemaExtensions(tool.schema);
    }
  } catch (err) {
    // Close any stdio servers that did start, or they keep the process alive.
    await client.close();
    throw err;
  }

  if (tools.length > 0) {
    console.log(`MCP: loaded ${tools.length} tool(s) from ${filePath}`);
    for (const t of tools) {
      console.log(`  - ${t.name}: ${t.description}`);
    }
  }

  _cached = { tools, client };
  return _cached;
}
