import { appError, readMediaBytes, type CallScope } from "@themelios/core";
import type { Network } from "@themelios/runtime/network";
import type { Secrets } from "@themelios/runtime/secrets";
import { z } from "zod";
import type { Connection } from "./types.js";

const pageBudget = 8 * 1024 * 1024;
const name = z.string().min(1);
const listing = {
  google: z.object({
    models: z.array(z.object({ name })).default([]),
    nextPageToken: name.optional(),
  }),
  openai: z.object({ data: z.array(z.object({ id: name })) }),
  cohere: z.object({
    models: z.array(z.object({ name })).default([]),
    next_page_token: name.optional(),
  }),
};
type Protocol = keyof typeof listing;
type Page = { models: string[]; next?: string | undefined };
const readers: Record<Protocol, (value: unknown) => Page> = {
  openai: (value) => ({
    models: listing.openai.parse(value).data.map(({ id }) => id),
  }),
  google: (value) => {
    const { models, nextPageToken } = listing.google.parse(value);
    return {
      models: models.map(({ name }) =>
        name.startsWith("models/") ? name.slice("models/".length) : name,
      ),
      next: nextPageToken,
    };
  },
  cohere: (value) => {
    const { models, next_page_token } = listing.cohere.parse(value);
    return { models: models.map(({ name }) => name), next: next_page_token };
  },
};

async function discoveryHeaders(
  id: string,
  connection: Connection,
  resolve: Secrets["resolve"],
): Promise<Headers> {
  const headers = new Headers(connection.headers);
  headers.set("accept", "application/json");
  if (!connection.credential) {
    if (connection.protocol !== "openai-compatible")
      throw appError("secret.unavailable", {
        details: { reference: id, reason: "credential is required" },
      });
    return headers;
  }
  const secret = await resolve(connection.credential);
  if (connection.protocol === "google") headers.set("x-goog-api-key", secret);
  else headers.set("authorization", `Bearer ${secret}`);
  return headers;
}

async function readPage(
  id: string,
  protocol: Protocol,
  response: Response,
  signal: AbortSignal,
): Promise<Page> {
  const { body } = response;
  if (!response.ok || !body) {
    await body?.cancel().catch(() => undefined);
    throw appError("model.request_failed", {
      details: { connection: id, status: response.status },
    });
  }
  const bytes = await readMediaBytes(
    {
      source: { bytes: new Uint8Array(), mediaType: "application/json" },
      info: {
        sizeBytes: Number(response.headers.get("content-length") ?? 0),
        extent: { kind: "unknown" },
        mediaType: "application/json",
      },
      open: async () => body,
    },
    { signal },
    pageBudget,
  );
  try {
    return readers[protocol](JSON.parse(new TextDecoder().decode(bytes)));
  } catch (cause) {
    throw appError("model.output_invalid", {
      cause,
      details: { connection: id, operation: "discover" },
    });
  }
}

/** Enumerate the configured endpoint without inferring a binding's capabilities. */
export async function discoverConnection(
  id: string,
  connection: Connection,
  fetch: Network["fetch"],
  resolve: Secrets["resolve"],
  call: CallScope,
): Promise<string[]> {
  const protocol =
    connection.protocol === "openai-compatible"
      ? "openai"
      : connection.protocol;
  const headers = await discoveryHeaders(id, connection, resolve);
  const endpoint = new URL(connection.baseURL);
  endpoint.pathname = `${endpoint.pathname.replace(/\/$/, "")}/models`;
  const found = new Set<string>();
  const seen = new Set<string>();
  let next: string | undefined;
  const cursor = protocol === "google" ? "pageToken" : "page_token";
  do {
    call.throwIfAborted("discover");
    if (next) endpoint.searchParams.set(cursor, next);
    const response = await fetch(
      new Request(endpoint, { headers, signal: call.signal }),
    );
    const page = await readPage(id, protocol, response, call.signal);
    for (const model of page.models) found.add(model);
    next = page.next;
    if (next && seen.has(next))
      throw appError("model.output_invalid", {
        details: {
          connection: id,
          operation: "discover",
          reason: "Repeated page token",
        },
      });
    if (next) seen.add(next);
  } while (next);
  return [...found];
}
