import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  appError,
  errorCode,
  jsonSchema,
  throwIfAborted,
  type Json,
} from "@themelios/core";

export type DiagnosticEvent = Record<string, Json>;
export const runtimeLogFilename = "runtime.jsonl";

function decodeEvent(line: string): DiagnosticEvent | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return;
  }
  const parsed = jsonSchema.safeParse(raw);
  if (
    parsed.success &&
    parsed.data &&
    typeof parsed.data === "object" &&
    !Array.isArray(parsed.data)
  )
    return parsed.data;
}

async function* fileEvents(
  path: string,
  signal?: AbortSignal,
): AsyncGenerator<DiagnosticEvent> {
  const source = createReadStream(path, {
    encoding: "utf8",
    ...(signal ? { signal } : {}),
  });
  const lines = createInterface({ input: source, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      throwIfAborted(signal);
      const event = decodeEvent(line);
      if (event) yield event;
    }
  } catch (error) {
    // The rotating writer may remove an archive before it can be opened.
    if (errorCode(error) !== "ENOENT") throw error;
  } finally {
    lines.close();
    source.destroy();
  }
}

async function* events(
  directory: string,
  signal?: AbortSignal,
): AsyncGenerator<DiagnosticEvent> {
  const files = await readdir(directory, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    },
  );
  for (const file of files) {
    throwIfAborted(signal);
    if (file.isFile() && file.name.endsWith(runtimeLogFilename))
      yield* fileEvents(join(directory, file.name), signal);
  }
}

function order(a: DiagnosticEvent, b: DiagnosticEvent) {
  return String(a.time ?? "").localeCompare(String(b.time ?? ""));
}

export async function readOperationLog(
  directory: string,
  prefix: string,
  signal?: AbortSignal,
) {
  if (!prefix.trim())
    throw appError("input.invalid", {
      details: { reason: "operation reference required" },
    });
  const matches = new Set<string>();
  const retained: DiagnosticEvent[] = [];
  for await (const event of events(directory, signal)) {
    if (
      typeof event.traceId === "string" &&
      (event.traceId.startsWith(prefix) ||
        (typeof event.operationId === "string" &&
          event.operationId.startsWith(prefix)))
    ) {
      matches.add(event.traceId);
      retained.push(event);
    }
  }
  if (!matches.size)
    throw appError("diagnostics.operation_not_found", { details: { prefix } });
  if (matches.size > 1)
    throw appError("diagnostics.operation_ambiguous", {
      details: { candidates: [...matches].sort() },
    });
  retained.sort(order);
  const terminal = retained.findLast(
    ({ event }) => event === "operation.completed",
  );
  return {
    traceId: [...matches][0]!,
    operation: String(retained[0]?.operation ?? ""),
    outcome: String(terminal?.outcome ?? "incomplete"),
    terminal: terminal ?? null,
    attempts: retained.filter(
      ({ event }) => event === "model.request.completed",
    ),
    events: retained,
  };
}

export async function recentOperationProblems(
  directory: string,
  limit: number,
  signal?: AbortSignal,
) {
  const problems: DiagnosticEvent[] = [];
  for await (const event of events(directory, signal)) {
    if (event.event !== "operation.completed" || event.outcome === "success")
      continue;
    problems.push(event);
    if (problems.length > limit) {
      problems.sort((a, b) => order(b, a));
      problems.length = limit;
    }
  }
  return problems.sort((a, b) => order(b, a));
}
