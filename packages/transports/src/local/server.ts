import { randomBytes, timingSafeEqual } from "node:crypto";
import { jsonSchema } from "@themelios/core";
import { createSecrets, type Session } from "@themelios/runtime";
import {
  callOperation,
  type AnyOperation,
  type Principal,
} from "@themelios/runtime/operations";
import { z } from "zod";
import { resolveDirectory } from "../directory.js";
import { transportError } from "../errors.js";
import { download, eventStream } from "../http/server.js";
import { checkJsonSize, readJson } from "../json.js";
import { RequestTracker, runProtectedHttp } from "../request.js";
import type { TransportLimits } from "../types.js";
import { localControlHost, publishControl } from "./control-file.js";

export interface LocalControlOptions<App> {
  readonly principal: Principal;
  readonly operations: readonly AnyOperation<App>[];
  readonly limits: () => Readonly<TransportLimits>;
}
const callInput = z.strictObject({
  operation: z.string(),
  input: jsonSchema,
  presentation: z.boolean().optional(),
  structured: z.boolean().optional(),
});
const binaryHeader = "x-themelios-local-input";
export { binaryHeader };
export const outcomeHeader = "x-themelios-local-outcome";

export async function openLocalControl<App, S>(
  session: Session<App, S>,
  options: LocalControlOptions<App>,
) {
  const directory = resolveDirectory(options.operations);
  const tracker = new RequestTracker();
  const token = randomBytes(32).toString("base64url");
  const authority = Buffer.from("Bearer " + token);
  const translate = (
    locale: string,
    key: string,
    params?: Parameters<typeof session.localize>[1],
  ) => session.localize(key, params, locale);
  const policy = () => ({
    maxJsonBytes: options.limits().maxJsonBytes,
    allowedHosts: [localControlHost],
    allowedOrigins: [],
    authTokens: {},
  });
  const protectedOptions = {
    policy,
    operations: options.operations,
    translate,
    languages: session.languages,
    secrets: createSecrets({ baseDir: session.instance.paths.config }),
    async authenticate(headers: Headers) {
      const actual = Buffer.from(headers.get("authorization") ?? "");
      if (
        actual.length !== authority.length ||
        !timingSafeEqual(actual, authority)
      )
        throw transportError("transport.auth_required");
      return options.principal;
    },
  };
  const server = Bun.serve({
    hostname: localControlHost,
    port: 0,
    idleTimeout: 0,
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    fetch(request) {
      return runProtectedHttp(
        request,
        tracker,
        protectedOptions,
        session.locale,
        "POST",
        async (ctx) => {
          if (
            request.method !== "POST" ||
            new URL(request.url).pathname !== "/call"
          )
            throw transportError("transport.not_found");
          const metadata = request.headers.get(binaryHeader);
          const raw =
            metadata === null
              ? await readJson(request, ctx.maxJsonBytes, ctx.call.signal)
              : (JSON.parse(decodeURIComponent(metadata)) as unknown);
          const parsed = callInput.safeParse(raw);
          if (!parsed.success)
            throw transportError("transport.invalid_request");
          const { operation, input, presentation, structured } = parsed.data;
          if (
            metadata !== null &&
            (!request.body ||
              input === null ||
              Array.isArray(input) ||
              typeof input !== "object")
          )
            throw transportError("transport.invalid_request");
          const body =
            metadata === null
              ? input
              : { ...(input as object), body: request.body };
          const outcome = callOperation(
            session.api,
            directory,
            operation,
            body,
            {
              principal: ctx.principal,
              locale: ctx.locale,
              options: ctx.call,
            },
            {
              ...(metadata === null ? {} : { input: "binary" }),
              ...(structured ? { accepts: ["unary", "stream"] } : {}),
            },
          );
          if (outcome.kind === "binary-read") {
            const response = download(await outcome.result);
            response.headers.set(outcomeHeader, "binary");
            return response;
          }
          if (outcome.kind === "stream") {
            const response = await eventStream(
              outcome.flow,
              ctx.maxJsonBytes,
              ctx.locale,
              translate,
            );
            response.headers.set(outcomeHeader, "stream");
            return response;
          }
          const result = await outcome.result;
          const text = presentation ? await outcome.present() : undefined;
          const rendered = { result, ...(text === undefined ? {} : { text }) };
          return new Response(
            checkJsonSize(rendered, ctx.maxJsonBytes, "result"),
            {
              headers: {
                "content-type": "application/json",
                [outcomeHeader]: "unary",
              },
            },
          );
        },
      );
    },
  });
  try {
    const remove = await publishControl(session.instance, {
      token,
      port: server.port!,
      maxJsonBytes: options.limits().maxJsonBytes,
    });
    return {
      endpoints: { local: server.url.href },
      async close() {
        try {
          await Promise.all([server.stop(true), tracker.close()]);
        } finally {
          await remove();
        }
      },
    };
  } catch (cause) {
    await Promise.all([server.stop(true), tracker.close()]);
    throw cause;
  }
}
