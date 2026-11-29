import {
  appError,
  errorInfoSchema,
  openCall,
  throwIfAborted,
  toErrorInfo,
  type CallOptions,
  type CallScope,
} from "@themelios/core";
import { z } from "zod";

export const operationReportSchema = z.strictObject({
  issues: z.array(errorInfoSchema).readonly(),
  completedRefs: z.array(z.string()).readonly(),
});
export type OperationReport = z.output<typeof operationReportSchema>;
export const runtimeOperationStateSchema = z.strictObject({
  operationId: z.uuid(),
  traceId: z.string(),
  operation: z.string(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().optional(),
  outcome: z.enum([
    "running",
    "success",
    "partial",
    "error",
    "cancelled",
    "timeout",
  ]),
  issue: errorInfoSchema.optional(),
  report: operationReportSchema.optional(),
});
export type RuntimeOperationState = z.output<
  typeof runtimeOperationStateSchema
>;

interface Entry {
  state: RuntimeOperationState;
  call: CallScope;
  settled: Promise<RuntimeOperationState>;
  finish(state: RuntimeOperationState): void;
}
const retainedTerminal = 128;

function outcomeOf(
  code: string | undefined,
  report?: OperationReport,
): RuntimeOperationState["outcome"] {
  switch (code) {
    case undefined:
      return report?.issues.length ? "partial" : "success";
    case "call.cancelled":
      return "cancelled";
    case "call.timeout":
      return "timeout";
    default:
      return "error";
  }
}

function terminal(
  current: RuntimeOperationState,
  error: unknown,
  report?: OperationReport,
): RuntimeOperationState {
  const issue = error === undefined ? undefined : toErrorInfo(error);
  return {
    ...current,
    outcome: outcomeOf(issue?.code, report),
    finishedAt: new Date().toISOString(),
    ...(issue === undefined ? {} : { issue }),
    ...(report === undefined ? {} : { report }),
  };
}
/** Holds the current session's live operations and a bounded view of their terminal states. */
export class OperationRegistry {
  #entries = new Map<string, Entry>();

  begin(
    operationId: string,
    traceId: string,
    operation: string,
    call: CallScope,
  ) {
    const completion = Promise.withResolvers<RuntimeOperationState>();
    const entry: Entry = {
      state: {
        operationId,
        traceId,
        operation,
        outcome: "running",
        startedAt: new Date().toISOString(),
      },
      call,
      settled: completion.promise,
      finish: completion.resolve,
    };
    this.#entries.set(operationId, entry);
    return (
      error: unknown,
      report: OperationReport | undefined,
    ): RuntimeOperationState => {
      entry.state = terminal(entry.state, error, report);
      this.#entries.delete(operationId);
      this.#entries.set(operationId, entry);
      entry.finish(entry.state);
      this.#prune();
      return entry.state;
    };
  }

  list(): RuntimeOperationState[] {
    return [...this.#entries.values()]
      .reverse()
      .map(({ state }) => structuredClone(state));
  }

  read(operationId: string): RuntimeOperationState {
    return structuredClone(this.#one(operationId).state);
  }

  async wait(
    operationId: string,
    options?: CallOptions,
  ): Promise<RuntimeOperationState> {
    const item = this.#one(operationId);
    if (item.state.outcome !== "running") return structuredClone(item.state);
    const call = openCall("runtime.operations.wait", options);
    const stopped = Promise.withResolvers<never>();
    function abort() {
      try {
        throwIfAborted(call.signal);
      } catch (error) {
        stopped.reject(error);
      }
    }
    try {
      throwIfAborted(call.signal);
      call.signal.addEventListener("abort", abort, { once: true });
      return structuredClone(
        await Promise.race([item.settled, stopped.promise]),
      );
    } finally {
      call.signal.removeEventListener("abort", abort);
      call.close();
    }
  }

  cancel(
    operationId: string,
    options?: CallOptions,
  ): Promise<RuntimeOperationState> {
    throwIfAborted(options?.signal);
    this.#one(operationId).call.cancel("cancelled by caller");
    return this.wait(operationId, options);
  }

  #prune() {
    const completed = [...this.#entries.values()].filter(
      ({ state }) => state.outcome !== "running",
    );
    for (const { state } of completed.slice(
      0,
      Math.max(0, completed.length - retainedTerminal),
    ))
      this.#entries.delete(state.operationId);
  }
  #one(operationId: string): Entry {
    const entry = this.#entries.get(operationId);
    if (!entry)
      throw appError("runtime.operation_not_found", {
        details: { operationId },
      });
    return entry;
  }
}
