import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

/** npm runs a CLI through a symlink in node_modules/.bin (#87). */
it("starts when run through a symlink, as npx does", () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  try {
    const link = join(dir, "create-langgraph-app.ts");
    symlinkSync(resolve("create-langgraph-app/create.ts"), link);
    const { stdout } = spawnSync(process.execPath, ["--import", "tsx", link], {
      input: "",
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(stdout).toContain("Project name");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
