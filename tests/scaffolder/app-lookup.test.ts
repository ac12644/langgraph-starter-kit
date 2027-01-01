import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { getPatternFiles } from "../../create-langgraph-app/create";

// Exercise the emitted HTTP routes, rather than the kit's separate server.
// Use a deterministic fake graph, no credentials or LLM calls.
const dir = fs.mkdtempSync(path.join(process.cwd(), ".tmp-generated-lookup-"));
let child: ChildProcess | undefined;
let baseUrl: string;

beforeAll(async () => {
  const server = getPatternFiles({ name: "lookup", provider: "openai", patterns: ["supervisor"] })
    .find((file) => file.path === "src/server.ts")!;
  fs.mkdirSync(path.join(dir, "src", "config"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "apps"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "server.ts"), server.content.replace(
    'host: "0.0.0.0"', 'host: "127.0.0.1"'
  ));
  fs.writeFileSync(path.join(dir, "src", "config", "env.ts"), `
    export const PORT = 0;
    export const API_KEY = undefined;
    export const LOG_LEVEL = "info";
    export const RUN_TIMEOUT_MS = 0;
  `);
  fs.writeFileSync(path.join(dir, "src", "apps", "supervisor.ts"), `
    export async function createSupervisorApp() {
      return {
        invoke: async () => ({ messages: [{ text: "offline answer" }] }),
        getState: async () => ({ createdAt: "2026-01-01", values: {} }),
      };
    }
  `);
  child = spawn(process.execPath, ["--import", "tsx", path.join(dir, "src", "server.ts")], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  baseUrl = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`Generated server did not start: ${output}`)), 20_000);
    child!.stdout!.on("data", (data) => {
      output += data.toString();
      const match = output.match(/Server listening at (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child!.stderr!.on("data", (data) => { output += data.toString(); });
    child!.once("error", (error) => { clearTimeout(timer); reject(error); });
    child!.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Generated server exited with ${code}: ${output}`));
    });
  });
}, 25_000);

afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, "exit");
    child.kill("SIGTERM");
    await closed;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

async function invoke(app: string) {
  return fetch(`${baseUrl}/${app}/invoke`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
  });
}

describe("generated server app lookup", () => {
  it.each(["nope", "constructor", "toString", "__proto__"])("rejects unknown app %s", async (name) => {
    const response = await invoke(name);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: `Unknown app: "${name}". Available: supervisor` });
  });

  it("invokes a registered app", async () => {
    const response = await invoke("supervisor");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ lastMessage: "offline answer" });
  });
});
