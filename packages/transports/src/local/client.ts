import {
  AppError,
  appError,
  errorInfoSchema,
  openCall,
  streamChunks,
  throwIfAborted,
  type CallOptions,
  type FlowEvent,
} from "@themelios/core";
import type { OperationOutcome } from "@themelios/runtime/operations";
import { z } from "zod";
import { checkJsonSize } from "../json.js";
import { localControlHost, type ControlPort } from "./control-file.js";
import { binaryHeader, outcomeHeader } from "./server.js";

const unary = z.strictObject({
  result: z.unknown(),
  text: z.string().optional(),
});
export function remoteError(data: unknown): AppError {
  const info = errorInfoSchema.safeParse(data);
  if (!info.success) return appError("transport.local_response");
  return new AppError({
    code: info.data.code,
    messageKey: info.data.message,
    retryable: info.data.retryable,
    ...(info.data.details === undefined ? {} : { details: info.data.details }),
    ...(info.data.traceId === undefined ? {} : { traceId: info.data.traceId }),
  });
}

export async function localRequest(
  control: ControlPort,
  operation: string,
  input: unknown,
  flags: { locale?: string; presentation?: boolean; structured?: boolean },
  options: CallOptions,
  body?: ReadableStream<Uint8Array>,
) {
  const headers = new Headers({
    authorization: "Bearer " + control.token,
    ...(flags.locale === undefined ? {} : { "accept-language": flags.locale }),
    ...(options.timeoutMs === undefined
      ? {}
      : { "x-themelios-timeout-ms": String(options.timeoutMs) }),
  });
  const encoded = checkJsonSize(
    {
      operation,
      input,
      presentation: flags.presentation,
      structured: flags.structured,
    },
    control.maxJsonBytes,
    "request",
  );
  if (body === undefined) headers.set("content-type", "application/json");
  else headers.set(binaryHeader, encodeURIComponent(encoded));
  const call = openCall(operation, options);
  try {
    const response = await fetch(
      `http://${localControlHost}:${control.port}/call`,
      {
        method: "POST",
        headers,
        signal: call.signal,
        body: body ?? encoded,
        redirect: "error",
      },
    );
    if (!response.ok) {
      const raw = await response.json().catch(() => null);
      throw remoteError(
        raw && typeof raw === "object" && "error" in raw ? raw.error : raw,
      );
    }
    return { response, call };
  } catch (cause) {
    call.close();
    throwIfAborted(call.signal);
    if (cause instanceof AppError) throw cause;
    throw appError("transport.local_connection", { cause });
  }
}

export async function localOutcome(
  control: ControlPort,
  operation: string,
  input: unknown,
  flags: { locale?: string; presentation?: boolean; structured?: boolean },
  options: CallOptions,
  upload?: ReadableStream<Uint8Array>,
): Promise<OperationOutcome> {
  const { response, call } = await localRequest(
    control,
    operation,
    input,
    flags,
    options,
    upload,
  );
  const mime = response.headers.get("content-type");
  const kind = response.headers.get(outcomeHeader);
  const body = response.body;
  if (kind === "stream" && body) {
    return {
      kind: "stream",
      flow: {
        cancel: call.cancel,
        async *[Symbol.asyncIterator]() {
          try {
            yield* eventFrames(body, call.signal);
          } finally {
            call.close();
          }
        },
      },
      async present() {
        return undefined;
      },
    };
  }
  if (kind === "unary") {
    try {
      const decoded = unary.parse(await response.json());
      return {
        kind: "unary",
        result: Promise.resolve(decoded.result),
        present: async () => decoded.text,
      };
    } finally {
      call.close();
    }
  }
  if (kind === "binary" && body) {
    const reader = body.getReader();
    return {
      kind: "binary-read",
      result: Promise.resolve({
        body: new ReadableStream({
          async pull(controller) {
            try {
              const next = await reader.read();
              if (!next.done) controller.enqueue(next.value);
              else {
                reader.releaseLock();
                controller.close();
                call.close();
              }
            } catch (cause) {
              reader.releaseLock();
              controller.error(cause);
              call.close();
            }
          },
          async cancel(reason) {
            try {
              await reader.cancel(reason);
            } finally {
              reader.releaseLock();
              call.close();
            }
          },
        }),
        info: {
          mediaType: mime ?? "application/octet-stream",
          sizeBytes: Number(response.headers.get("content-length")),
        },
      }),
    };
  }
  call.close();
  throw appError("transport.local_response");
}

async function* eventFrames(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<FlowEvent<unknown>> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of streamChunks(body, signal)) {
    pending += decoder.decode(chunk, { stream: true });
    let boundary: number;
    while ((boundary = pending.indexOf("\n\n")) >= 0) {
      const frame = pending.slice(0, boundary);
      pending = pending.slice(boundary + 2);
      const separator = frame.indexOf("\n");
      const type = frame.slice(7, separator);
      const data = JSON.parse(frame.slice(separator + 7));
      if (type === "progress") yield { type, progress: data };
      else if (type === "text-delta") yield { type, text: data.text };
      else if (type === "result") {
        yield { type, value: data };
        return;
      } else if (type === "error") throw remoteError(data);
    }
  }
  throw appError("transport.local_response");
}
