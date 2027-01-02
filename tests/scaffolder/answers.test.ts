import { afterEach, describe, expect, it, vi } from "vitest";
import { choose, parseChoice } from "../../create-langgraph-app/create";

const PROVIDERS = [
  { value: "openai", label: "OpenAI" },
  { value: "anthropic", label: "Anthropic" },
  { value: "google", label: "Google" },
];

/** A readline that gives the answers in turn, and fails the test if asked once more. */
function answering(...answers: string[]) {
  const question = vi.fn(async () => {
    const next = answers.shift();
    if (next === undefined) throw new Error("asked once more than there are answers");
    return next;
  });
  return { question };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("parseChoice", () => {
  it("reads one number of the list", () => {
    expect(parseChoice("3", 3)).toEqual([2]);
    expect(parseChoice(" 1 ", 3)).toEqual([0]);
  });

  it("refuses a word, a number that is not on the list, and a half number", () => {
    for (const answer of ["google", "9", "0", "-1", "1.5", "2abc", "1,2", ""]) {
      expect(parseChoice(answer, 3), answer).toBeNull();
    }
  });

  it("reads a list, and counts a repeated number once", () => {
    expect(parseChoice("1,2,3", 3, true)).toEqual([0, 1, 2]);
    expect(parseChoice("3, 1", 3, true)).toEqual([2, 0]);
    expect(parseChoice("1,1", 3, true)).toEqual([0]);
    expect(parseChoice("2,1,2,1", 3, true)).toEqual([1, 0]);
  });

  it("refuses a list with a part that is not on the list", () => {
    for (const answer of ["supervisor", "1,supervisor", "1,9", "1,,2", "1,2,"]) {
      expect(parseChoice(answer, 3, true), answer).toBeNull();
    }
  });
});

describe("choose", () => {
  it("asks again until the answer is on the list", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const rl = answering("google", "9", "3");
    expect(await choose(rl, "LLM provider?", PROVIDERS)).toEqual(["google"]);
    expect(rl.question).toHaveBeenCalledTimes(3);
    const said = log.mock.calls.map((call) => String(call[0]));
    expect(said.filter((line) => line.includes("is not on the list"))).toHaveLength(2);
    expect(said.some((line) => line.includes('"google"') && line.includes("from 1 to 3"))).toBe(true);
  });

  it("keeps the default for an empty answer", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await choose(answering(""), "LLM provider?", PROVIDERS)).toEqual(["openai"]);
    expect(await choose(answering("   "), "Which patterns?", PROVIDERS, true)).toEqual([
      "openai",
      "anthropic",
      "google",
    ]);
  });

  it("does not take a word for all of the patterns", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const rl = answering("supervisor", "2");
    expect(await choose(rl, "Which patterns?", PROVIDERS, true)).toEqual(["anthropic"]);
    expect(rl.question).toHaveBeenCalledTimes(2);
  });

  it("gives a pattern that was typed twice once", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await choose(answering("1,1"), "Which patterns?", PROVIDERS, true)).toEqual(["openai"]);
  });
});
