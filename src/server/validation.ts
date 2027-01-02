import { randomUUID } from "node:crypto";

/**
 * Request validation helpers, kept in their own module (free of any
 * `config/env` import) so they can be unit-tested without API keys and
 * without booting the server.
 */

/** An error carrying an HTTP status, so the error handler doesn't default to 500. */
export function httpError(status: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: status });
}

/**
 * Roles a client may send. `system` is deliberately excluded: each app owns
 * its system prompt, and accepting one from the request lets any caller
 * override it.
 */
const CLIENT_ROLES = ["user", "assistant"];

/** The longest thread id a URL param can carry cleanly. */
export const MAX_THREAD_ID_LENGTH = 100;

/**
 * Validates the `messages` array before it reaches LangGraph. Without this a
 * malformed body (e.g. `"messages": "hi"`) is silently coerced into a message
 * and the agent runs on garbage, returning 200 — and an empty one still runs
 * the model on the thread's existing history.
 */
export function validateMessages(raw: unknown): { role: string; content: string }[] {
  if (!Array.isArray(raw)) {
    throw httpError(400, '"messages" must be an array');
  }
  if (raw.length === 0) {
    throw httpError(400, '"messages" must not be empty');
  }
  return raw.map((m, i) => {
    if (typeof m !== "object" || m === null) {
      throw httpError(400, `messages[${i}] must be an object with "role" and "content"`);
    }
    const { role, content } = m as Record<string, unknown>;
    if (typeof role !== "string" || typeof content !== "string") {
      throw httpError(400, `messages[${i}] needs string "role" and "content"`);
    }
    if (!CLIENT_ROLES.includes(role)) {
      throw httpError(400, `messages[${i}].role must be one of: ${CLIENT_ROLES.join(", ")}`);
    }
    if (content.trim() === "") {
      throw httpError(400, `messages[${i}].content must not be empty`);
    }
    return { role, content };
  });
}

/**
 * Validates `thread_id`. When it is omitted a new random one is used (and
 * returned in the response), so callers who don't pass one never share a
 * conversation. A non-string value otherwise reaches the checkpointer and
 * fails as a 500 with LangGraph internals in the message.
 */
export function validateThreadId(raw: unknown): string {
  if (raw === undefined) return randomUUID();
  if (typeof raw !== "string" || raw.trim() === "") {
    throw httpError(400, '"thread_id" must be a non-empty string');
  }
  if (raw.length > MAX_THREAD_ID_LENGTH) {
    throw httpError(400, `"thread_id" must be at most ${MAX_THREAD_ID_LENGTH} characters`);
  }
  return raw;
}

export const DEFAULT_HISTORY_LIMIT = 20;
export const MAX_HISTORY_LIMIT = 100;

/**
 * Validates the `?limit=` query parameter on thread history. Defaults to 20
 * and caps at 100 so unbounded checkpoint lists can't blow up responses.
 */
export function validateHistoryLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_HISTORY_LIMIT;
  const str = typeof raw === "number" ? String(raw) : raw;
  if (typeof str !== "string" || !/^\d+$/.test(str)) {
    throw httpError(400, `"limit" must be an integer between 1 and ${MAX_HISTORY_LIMIT}`);
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_HISTORY_LIMIT) {
    throw httpError(400, `"limit" must be an integer between 1 and ${MAX_HISTORY_LIMIT}`);
  }
  return n;
}

/** Validates the optional `?before=` checkpoint cursor on thread history. */
export function validateHistoryBefore(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw httpError(400, '"before" must be a non-empty checkpoint id');
  }
  return raw.trim();
}
