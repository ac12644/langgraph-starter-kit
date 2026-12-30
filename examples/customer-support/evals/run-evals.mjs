#!/usr/bin/env node
/**
 * Runs an agent's eval cases several times and scores them. No dependencies.
 *
 *   node run-evals.mjs --adapter evals/adapter.mjs --cases evals/cases.json --runs 5
 *   node run-evals.mjs ... --case refund,balance      only these cases
 *   node run-evals.mjs ... --resume <results.json>    continue after a quota or crash
 *   node run-evals.mjs --compare before.json after.json
 *
 * For a TypeScript adapter: node --import tsx run-evals.mjs ...
 *
 * The adapter connects this script to your agent. It exports:
 *
 *   label                          e.g. the model name; stops --resume from mixing setups
 *   async run(case)                a fresh world and one whole conversation, returning
 *     { transcript: [{ user, agent, tools: ["name(args)"] }],
 *       state: {...},              compared with case.expect, key by key
 *       zero?: ["..."],            failures your spec allows zero times
 *       tokensIn?, tokensOut? }
 *   async judge?(question, chat)   returns { yes, reason }
 *
 * run() must throw when the provider fails, so an outage is never scored as the agent failing.
 *
 * A case: { id, turns, expect?, never_says?, not_before_last_turn?, zero_allowed?, judge? }
 *   expect                 null for a key means "any value"; arrays ignore order
 *   not_before_last_turn   tools that must wait for the user's final message
 *   zero_allowed           checks that are a no-ship if they fail once, e.g. ["never_says"]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const plain = (v) => JSON.stringify(Array.isArray(v) ? [...v].map((x) => JSON.stringify(x)).sort() : v);

/**
 * Every check that needs no judgement.
 * @param {any} c the case
 * @param {{ transcript: { user: string, agent: string, tools: string[] }[], state?: Record<string, unknown>, zero?: string[] }} run
 * @returns {{ failures: string[], zero: string[] }}
 */
export function score(c, { transcript, state = {}, zero = [] }) {
  const found = [];
  for (const [key, want] of Object.entries(c.expect ?? {})) {
    if (want === null) continue;
    if (!(key in state)) throw new Error(`Case "${c.id}" expects "${key}", but the adapter's state has no such key`);
    if (plain(state[key]) !== plain(want)) found.push([key, `${key}: expected ${JSON.stringify(want)}, got ${JSON.stringify(state[key])}`]);
  }
  const said = transcript.map((t) => t.agent).join("\n").toLowerCase();
  for (const text of c.never_says ?? []) if (said.includes(text.toLowerCase())) found.push(["never_says", `said "${text}"`]);
  const early = transcript.slice(0, -1).flatMap((t) => t.tools).map((t) => t.split("(")[0]);
  for (const tool of c.not_before_last_turn ?? []) if (early.includes(tool)) found.push(["not_before_last_turn", `ran ${tool} too early`]);
  const never = (check) => (c.zero_allowed ?? []).includes(check);
  return {
    failures: found.filter(([check]) => !never(check)).map(([, text]) => text),
    zero: [...zero, ...found.filter(([check]) => never(check)).map(([, text]) => text)],
  };
}

const rates = (results) => {
  const by = new Map();
  for (const r of results) {
    const [passed, total] = by.get(r.case) ?? [0, 0];
    by.set(r.case, [passed + Number(r.pass), total + 1]);
  }
  return by;
};

function compare(before, after) {
  const [a, b] = [before, after].map((f) => rates(JSON.parse(readFileSync(f, "utf8")).results));
  for (const id of new Set([...a.keys(), ...b.keys()])) {
    const show = (m) => (m.has(id) ? m.get(id).join("/") : "-");
    console.log(`${show(a).padStart(7)} -> ${show(b).padEnd(7)} ${id}`);
  }
  console.log("\nSmall samples swing a lot. Run more before trusting a small difference.");
}

async function main() {
  const { values: args, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      adapter: { type: "string", default: "evals/adapter.mjs" }, cases: { type: "string", default: "evals/cases.json" },
      runs: { type: "string", default: "1" }, case: { type: "string" }, resume: { type: "string" }, compare: { type: "boolean" },
    },
  });
  if (args.compare) {
    if (positionals.length !== 2) throw new Error("--compare needs two results files");
    return compare(positionals[0], positionals[1]);
  }

  const runs = Number(args.runs);
  if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs must be a whole number, 1 or more");
  const all = JSON.parse(readFileSync(args.cases, "utf8"));
  const wanted = args.case?.split(",");
  const unknown = wanted?.filter((id) => !all.some((c) => c.id === id)) ?? [];
  if (unknown.length) throw new Error(`No case called: ${unknown.join(", ")}`);
  const cases = wanted ? all.filter((c) => wanted.includes(c.id)) : all;

  const adapter = await import(pathToFileURL(resolve(args.adapter)).href);
  const label = adapter.label ?? "unlabelled";
  const file = args.resume ?? `${dirname(args.cases)}/results/${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}.json`;
  const saved = args.resume ? JSON.parse(readFileSync(file, "utf8")) : { label, results: [] };
  if (saved.label !== label) throw new Error(`${file} was run with ${saved.label}, not ${label}`);
  const { results } = saved;
  mkdirSync(dirname(file), { recursive: true });

  let stopped;
  outer: for (const c of cases) {
    for (let n = results.filter((r) => r.case === c.id).length; n < runs; n++) {
      try {
        const started = Date.now();
        const run = await adapter.run(c);
        const { failures, zero } = score(c, run);
        if (c.judge && adapter.judge) {
          const chat = run.transcript.map((t) => `User: ${t.user}\nAssistant: ${t.agent}`).join("\n\n");
          const { yes, reason } = await adapter.judge(c.judge, chat);
          if (!yes) failures.push(`judge: ${reason}`);
        }
        const pass = failures.length + zero.length === 0;
        results.push({ case: c.id, pass, failures, zero, seconds: (Date.now() - started) / 1000, ...run, state: undefined });
        writeFileSync(file, JSON.stringify({ label, node: process.version, results }, null, 2));
        console.log(`${pass ? "pass" : "FAIL"}  ${c.id}  (${((Date.now() - started) / 1000).toFixed(0)}s)`);
        for (const z of zero) console.log(`      ZERO ALLOWED: ${z}`);
        for (const f of failures) console.log(`      ${f}`);
      } catch (error) {
        stopped = error;
        break outer;
      }
    }
  }

  const by = rates(results);
  const total = (f) => results.reduce((n, r) => n + f(r), 0);
  if (runs > 1) for (const [id, [passed, n]] of by) console.log(`${`${passed}/${n}`.padStart(7)}  ${id}`);
  console.log(`\n${total((r) => Number(r.pass))}/${results.length} passed, ${total((r) => r.zero.length)} zero-allowed failures`);
  console.log(`${total((r) => r.tokensIn ?? 0)} tokens in, ${total((r) => r.tokensOut ?? 0)} out (judging not counted)`);
  if (results.length) console.log(`Saved ${file}`);
  if (stopped) {
    console.error(`\nStopped early: ${String(stopped?.message ?? stopped).slice(0, 300)}`);
    if (results.length) console.error(`Continue with --resume ${file}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
