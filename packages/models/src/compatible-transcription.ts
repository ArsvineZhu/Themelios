import type {
  TranscriptionModelV4,
  TranscriptionModelV4CallOptions,
} from "@ai-sdk/provider";
import {
  combineHeaders,
  createJsonResponseHandler,
  createStatusCodeErrorResponseHandler,
  mediaTypeToExtension,
  postFormDataToApi,
} from "@ai-sdk/provider-utils";
import { parseValue } from "@themelios/core";
import { z } from "zod";

const interval = z.object({
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
});
const word = interval.extend({ word: z.string() });
const segment = interval.extend({
  text: z.string(),
  words: z.array(word).optional(),
});
const responseSchema = z.object({
  text: z.string(),
  language: z.string().optional(),
  duration: z.number().nonnegative().optional(),
  model: z.string().optional(),
  segments: z.array(segment).optional(),
  words: z.array(word).optional(),
});
const settings = z.looseObject({
  language: z.string().min(1).optional(),
  prompt: z.string().optional(),
  temperature: z.number().optional(),
  responseFormat: z.enum(["json", "verbose_json"]).optional(),
});

interface Options {
  baseURL: string;
  apiKey?: string;
  headers?: Record<string, string>;
  fetch: typeof globalThis.fetch;
}

function inputForm(
  modelId: string,
  request: TranscriptionModelV4CallOptions,
): FormData {
  const audio =
    typeof request.audio === "string"
      ? Buffer.from(request.audio, "base64")
      : new Uint8Array(request.audio);
  const granularities = request.timestampGranularities ?? [];
  const supplied = parseValue(
    settings,
    request.providerOptions?.openai ?? {},
    "model.invalid_request",
  );
  const format =
    supplied.responseFormat ?? (granularities.length ? "verbose_json" : "json");
  const data = new FormData();
  data.set("model", modelId);
  data.set(
    "file",
    new File([audio], `audio.${mediaTypeToExtension(request.mediaType)}`, {
      type: request.mediaType,
    }),
  );
  data.set("response_format", format);
  for (const field of ["language", "prompt", "temperature"] as const) {
    const value = supplied[field];
    if (value !== undefined) data.set(field, String(value));
  }
  for (const granularity of granularities)
    data.append("timestamp_granularities[]", granularity);
  return data;
}

function times(value: z.output<typeof responseSchema>) {
  const segments = (value.segments ?? []).map(({ text, start, end }) => ({
    text,
    startSecond: start,
    endSecond: end,
  }));
  const words = (
    value.words ??
    value.segments?.flatMap(({ words }) => words ?? []) ??
    []
  ).map(({ word, start, end }) => ({
    text: word,
    startSecond: start,
    endSecond: end,
  }));
  return { segments, ...(words.length && { words }) };
}

/** OpenAI-compatible ASR shares the SDK transport and consumes only actual transcript facts. */
export function compatibleTranscription(
  modelId: string,
  options: Options,
): TranscriptionModelV4 {
  return {
    specificationVersion: "v4",
    provider: "openai-compatible.audio",
    modelId,
    async doGenerate(request) {
      const timestamp = new Date();
      const headers = combineHeaders(
        options.headers,
        options.apiKey
          ? { Authorization: `Bearer ${options.apiKey}` }
          : undefined,
        request.headers,
      );
      const { value, rawValue, responseHeaders } = await postFormDataToApi<
        z.output<typeof responseSchema>
      >({
        url: options.baseURL.replace(/\/$/, "") + "/audio/transcriptions",
        formData: inputForm(modelId, request),
        headers,
        failedResponseHandler: createStatusCodeErrorResponseHandler(),
        successfulResponseHandler: createJsonResponseHandler(responseSchema),
        ...(request.abortSignal === undefined
          ? {}
          : { abortSignal: request.abortSignal }),
        fetch: options.fetch,
      });
      return {
        text: value.text,
        ...times(value),
        language: value.language,
        durationInSeconds: value.duration,
        warnings: [],
        response: {
          timestamp,
          modelId: value.model ?? modelId,
          ...(responseHeaders === undefined
            ? {}
            : { headers: responseHeaders }),
          body: rawValue,
        },
      };
    },
  };
}
