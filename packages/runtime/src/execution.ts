import { randomUUID } from "node:crypto";
import { OperationRegistry, type OperationReport } from "./operation-state.js";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  appError,
  AppError,
  attachTraceId,
  createFlow,
  openCall,
  toAppError,
  type CallOptions,
  type CallScope,
  type Flow,
  type FlowEvent,
} from "@themelios/core";
import {
  newSpanId,
  newTraceId,
  recordOperationTerminal,
  type RuntimeDiagnostics,
  type TraceFrame,
} from "./diagnostics.js";
import type { Network } from "./network.js";
import type { Secrets } from "./secrets.js";
import type { RuntimeSettings } from "./settings.js";

export interface Closable {
  close(): void | Promise<void>;
}

export interface TaskHandle<T> {
  readonly ref: string;
  readonly result: Promise<T>;
  cancel(reason?: string): void;
}

export interface Execution {
  readonly operations: Pick<
    OperationRegistry,
    "list" | "read" | "wait" | "cancel"
  >;
  reportPartial(report: OperationReport): void;
  status(): { readonly active: number; readonly roots: number };
  run<T>(
    name: string,
    work: (signal: AbortSignal, call: CallScope) => Promise<T>,
    options?: CallOptions,
  ): Promise<T>;
  start<T>(
    name: string,
    work: (signal: AbortSignal, call: CallScope) => Promise<T>,
    options?: CallOptions,
  ): TaskHandle<T>;
  flow<T>(
    name: string,
    create: (signal: AbortSignal) => Flow<T>,
    options?: CallOptions,
  ): Flow<T>;
}

export interface ResourceSlot<T extends Closable> {
  get(): T;
}

export interface ResourceContext<S> {
  readonly settings: Readonly<S>;
  readonly runtime: Readonly<RuntimeSettings>;
  readonly network: Network;
  readonly secrets: Secrets;
  readonly diagnostics: RuntimeDiagnostics;
}

export interface OperationResources<S> extends ResourceContext<S> {
  hold(): () => void;
}

type ExecutionScope<S> = {
  outcome: { report?: OperationReport };
  call: CallScope;
  resources: OperationResources<S>;
  active: boolean;
};

type FrameStore<S> = {
  execution?: ExecutionScope<S>;
  preparing?: { resources: OperationResources<S>; active: boolean };
  trace?: TraceFrame;
};

interface ActiveOperation {
  readonly isRoot: boolean;
  name: string;
  call: CallScope;
  done: Promise<void>;
}

interface OperationLease {
  readonly ref: string;
  call: CallScope;
  withContext<T>(work: () => T): T;
  end(error?: unknown): void;
  failure(error: unknown): AppError;
  cleanupFailed(error: AppError): void;
}

function openScopedCall(
  name: string,
  options: CallOptions,
  diagnostics: RuntimeDiagnostics,
  parent?: CallScope,
): CallScope {
  const budget = Math.min(options.timeoutMs ?? Infinity, parent?.remainingMs() ?? Infinity);
  const signals = [parent?.signal, options.signal].filter((signal) => signal !== undefined);
  const signal = signals.length ? AbortSignal.any(signals) : undefined;
  return openCall(
    name,
    {
      ...options,
      ...(signal ? { signal } : {}),
      ...(Number.isFinite(budget) ? { timeoutMs: budget } : {}),
    },
    () => diagnostics.log("warn", "observer.failed", { operation: name }),
  );
}

async function finalizeFlow<T>(
  context: OperationLease,
  unfinished: Flow<T> | undefined,
  iterator: AsyncIterator<FlowEvent<T>> | undefined,
  cause: AppError | undefined,
) {
  try {
    try {
      unfinished?.cancel("operation cancelled");
    } finally {
      await context.withContext(() => iterator?.return?.());
    }
  } catch (error) {
    const cleanup = context.failure(error);
    if (!cause) {
      cause = cleanup;
      throw cleanup;
    }
    context.cleanupFailed(cleanup);
  } finally {
    context.end(
      cause ??
        (context.call.signal.aborted ? context.call.signal.reason : undefined),
    );
  }
}

/** Captures resources, budget, and trace context in a single AsyncLocalStorage across async calls and streams. */
export class SessionExecution<S> implements Execution {
  readonly operations = new OperationRegistry();
  readonly #local = new AsyncLocalStorage<FrameStore<S>>();
  readonly #operations = new Set<ActiveOperation>();
  #closing = false;

  constructor(readonly getResources: () => OperationResources<S>) {}

  reportPartial(report: OperationReport): void {
    const execution = this.#local.getStore()?.execution;
    if (execution?.active) execution.outcome.report = structuredClone(report);
  }

  status(): { active: number; roots: number } {
    let roots = 0;
    for (const operation of this.#operations) if (operation.isRoot) ++roots;
    return { active: this.#operations.size, roots };
  }

  current():
    | {
        call: CallScope;
        trace: TraceFrame;
      }
    | undefined {
    const context = this.#local.getStore();
    const execution = context?.execution;
    return context?.trace && execution?.active
      ? {
          call: execution.call,
          trace: context.trace,
        }
      : undefined;
  }

  currentResources(): OperationResources<S> | undefined {
    const frame = this.#local.getStore();
    if (frame?.preparing?.active) return frame.preparing.resources;
    return frame?.execution?.active ? frame.execution.resources : undefined;
  }

  async withPreparingResources<T>(
    resources: OperationResources<S>,
    work: () => Promise<T>,
  ): Promise<T> {
    const preparing = { resources, active: true };
    try {
      return await this.#local.run(
        { ...this.#local.getStore(), preparing },
        work,
      );
    } finally {
      preparing.active = false;
    }
  }

  currentTrace(): TraceFrame | undefined {
    const store = this.#local.getStore();
    return store?.execution?.active === false ? undefined : store?.trace;
  }

  enterTrace<T>(frame: TraceFrame, work: () => Promise<T>): Promise<T> {
    return this.#local.run({ ...this.#local.getStore(), trace: frame }, work);
  }

  run<T>(
    name: string,
    work: (signal: AbortSignal, call: CallScope) => Promise<T>,
    options?: CallOptions,
  ): Promise<T> {
    return this.start(name, work, options).result;
  }

  start<T>(
    name: string,
    work: (signal: AbortSignal, call: CallScope) => Promise<T>,
    options?: CallOptions,
  ): TaskHandle<T> {
    let context: OperationLease;
    try {
      context = this.#begin(name, options);
    } catch (error) {
      return { ref: randomUUID(), result: Promise.reject(error), cancel() {} };
    }
    const result = context
      .withContext(async () => {
        try {
          context.call.throwIfAborted();
          return await work(context.call.signal, context.call);
        } catch (error) {
          throw context.failure(error);
        }
      })
      .then(
        (value) => {
          context.end();
          return value;
        },
        (error: unknown) => {
          context.end(error);
          throw error;
        },
      );
    return {
      ref: context.ref,
      result,
      cancel: (reason) => context.call.cancel(reason),
    };
  }

  flow<T>(
    name: string,
    create: (signal: AbortSignal) => Flow<T>,
    options: CallOptions = {},
  ): Flow<T> {
    const begin = this.#begin.bind(this);
    const { onProgress, ...request } = options;
    const enteredAt = performance.now();
    const stop = new AbortController();
    const signal = request.signal
      ? AbortSignal.any([request.signal, stop.signal])
      : stop.signal;
    return createFlow<T>(
      name,
      async function* (flowCall) {
        const timeoutMs =
          request.timeoutMs === undefined
            ? undefined
            : Math.max(0, request.timeoutMs - (performance.now() - enteredAt));
        const context = begin(name, {
          signal: flowCall.signal,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          ...(onProgress ? { onProgress } : {}),
        });
        const abort = () => stop.abort(context.call.signal.reason);
        context.call.signal.addEventListener("abort", abort, { once: true });
        let inner: Flow<T> | undefined;
        let iterator: AsyncIterator<FlowEvent<T>> | undefined;
        let finished = false;
        let cause: AppError | undefined;
        try {
          context.call.throwIfAborted();
          inner = context.withContext(() => create(context.call.signal));
          iterator = context.withContext(() => inner![Symbol.asyncIterator]());
          while (true) {
            const next = await context.withContext(() => iterator!.next());
            if (next.done)
              throw appError("call.invalid_state", {
                details: {
                  operation: name,
                  state: "missing_result",
                },
              });
            if (next.value.type === "result") {
              finished = true;
              return next.value.value;
            }
            context.call.throwIfAborted();
            if (next.value.type === "progress")
              context.call.progress(next.value.progress);
            yield next.value;
          }
        } catch (error) {
          cause = context.failure(error);
          throw cause;
        } finally {
          context.call.signal.removeEventListener("abort", abort);
          await finalizeFlow(
            context,
            finished ? undefined : inner,
            iterator,
            cause,
          );
        }
      },
      { ...request, signal },
    );
  }

  stop(): void {
    this.#closing = true;
  }

  async drain(graceMs: number): Promise<void> {
    const wait = Promise.all([...this.#operations].map((item) => item.done));
    if (graceMs > 0 && this.#operations.size) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        wait,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, graceMs);
        }),
      ]);
      clearTimeout(timer);
    }
    while (this.#operations.size) {
      const pending = [...this.#operations];
      for (const item of pending) {
        this.getResources().diagnostics.log(
          "warn",
          "runtime.operation_cancelling",
          {
            operation: item.name,
            graceMs,
            remainingMs: Number.isFinite(item.call.remainingMs())
              ? item.call.remainingMs()
              : null,
          },
        );
        item.call.cancel("session closing");
      }
      await Promise.all(pending.map((item) => item.done));
    }
  }

  #begin(name: string, options: CallOptions = {}): OperationLease {
    const parent = this.current();
    if (!parent && this.#closing)
      throw appError("runtime.closed", { details: { state: "closing" } });
    const resources = this.currentResources() ?? this.getResources();
    const call = openScopedCall(name, options, resources.diagnostics, parent?.call);
    const parentTrace = parent?.trace ?? this.currentTrace();
    const operationId = parent?.trace.operationId ?? randomUUID();
    const trace: TraceFrame = {
      operationId,
      traceId: parentTrace?.traceId ?? newTraceId(),
      spanId: newSpanId(),
      ...(parentTrace ? { parentSpanId: parentTrace.spanId } : {}),
      operation: parentTrace?.operation ?? name,
    };
    const isRoot = !parent;
    const startedAt = performance.now();
    const outcome =
      (parent ? this.#local.getStore()?.execution?.outcome : undefined) ?? {};
    const execution = { call, resources, active: true, outcome };
    const finish = isRoot
      ? this.operations.begin(operationId, trace.traceId, name, call)
      : undefined;
    const context = { execution, trace };
    const release = resources.hold();
    const workDone = Promise.withResolvers<void>();
    const item: ActiveOperation = {
      name,
      call,
      isRoot,
      done: workDone.promise,
    };
    this.#operations.add(item);

    return {
      ref: operationId,
      call,
      withContext: <T>(work: () => T) => this.#local.run(context, work),
      end: (error) => {
        try {
          if (finish)
            recordOperationTerminal(
              resources.diagnostics,
              trace,
              finish(error, outcome.report),
              Math.round(performance.now() - startedAt),
            );
        } finally {
          call.close();
          execution.active = false;
          release();
          this.#operations.delete(item);
          workDone.resolve();
        }
      },
      failure: (error) => {
        const mapped = toAppError(error);
        attachTraceId(mapped, trace.traceId);
        return mapped;
      },
      cleanupFailed: (error) =>
        resources.diagnostics.log(
          "warn",
          "operation.cleanup_failed",
          {
            stage: name,
            code: error.code,
          },
          trace,
        ),
    };
  }
}
