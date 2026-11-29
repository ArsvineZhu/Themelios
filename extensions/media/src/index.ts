import { join } from "node:path";
import {
  appError,
  defaultImagePixels,
  defaultMediaInputBytes,
  mediaRangeFits,
  parseValue,
  rangeSchema,
  type MediaInput,
  type PreparedRepresentation,
  type RecipeDescription,
  type RepresentationAdapter,
  type RepresentationCoverage,
} from "@themelios/core";
import { z } from "zod";
import {
  ffmpegTicksPerMillisecond,
  ffmpegTicksPerSecond,
  ffmpegTime,
  mediaTools,
  mediaToolsIdentity,
  missingMediaTools,
  withMedia,
  type MediaAdapterOptions,
  type MediaWorkspace,
} from "./ffmpeg.js";

export type { MediaAdapterOptions } from "./ffmpeg.js";

const clipParameters = z.strictObject({});
const videoParameters = z.strictObject({
  withoutAudio: z.boolean().default(false),
});
const frameDimension = z.int().positive().default(1600);
const frameParameters = z.strictObject({
  maxWidth: frameDimension,
  maxHeight: frameDimension,
  maxFrames: z.int().min(1).max(64).default(4),
});
const audio = "media.audio";
const video = "video.clip";
const frame = "video.frame";
const version = "1";
const videoMime = ["video/*"];
const audioMime = ["audio/*", ...videoMime];
const framePrefix = "frame-";
const pngSuffix = ".png";

type TimeRange = Extract<NonNullable<MediaInput["range"]>, { kind: "time" }>;
type Cut = Readonly<Pick<TimeRange, "startMs" | "endMs">>;

function timestampCut(range: TimeRange, durationMs?: number): Cut {
  const startMs =
    Math.ceil(range.startMs * ffmpegTicksPerMillisecond) /
    ffmpegTicksPerMillisecond;
  const endMs =
    Math.floor(range.endMs * ffmpegTicksPerMillisecond) /
    ffmpegTicksPerMillisecond;
  if (
    startMs >= endMs ||
    (durationMs !== undefined &&
      !mediaRangeFits(range, { kind: "time", durationMs }))
  )
    throw appError("content.range_invalid", {
      details: {
        range,
        durationMs: durationMs ?? null,
      },
    });
  return { startMs, endMs };
}

async function selection(
  input: MediaInput,
  work: MediaWorkspace,
): Promise<Cut | undefined> {
  if (!input.range) return;
  const parsed = rangeSchema.safeParse(input.range);
  if (!parsed.success || parsed.data.kind !== "time")
    throw appError("content.range_invalid", {
      details: { range: input.range },
    });
  const { extent } = input.info;
  return timestampCut(
    parsed.data,
    extent.kind === "time" ? extent.durationMs : await work.durationMs(),
  );
}

function representation(
  input: MediaInput,
  recipe: string,
  file: { name: string; mediaType: string; bytes: Uint8Array },
  coverage: RepresentationCoverage,
): PreparedRepresentation {
  return {
    outputs: [file.name],
    result: {
      value: coverage.extent,
      inputs: [
        { source: input.source, delivered: [input.source], role: "primary" },
      ],
      files: [
        { name: file.name, material: file, sourceIndices: [0], coverage },
      ],
      producer: {
        kind: "transform",
        name: recipe,
        version,
        details: { tool: "ffmpeg" },
      },
    },
  };
}

const clips = {
  [audio]: {
    name: "clip.wav",
    mediaType: "audio/wav",
    flags: ["-map", "0:a:0", "-c:a", "pcm_s16le"],
  },
  [video]: {
    name: "clip.mp4",
    mediaType: "video/mp4",
    flags: [
      "-map",
      "0:V:0",
      "-map",
      "0:a:0?",
      "-c:v",
      "libx264",
      "-preset",
      "fast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
    ],
  },
};

async function clip(
  input: MediaInput,
  work: MediaWorkspace,
  recipe: keyof typeof clips,
  withoutAudio: boolean,
) {
  const selected = await selection(input, work);
  const { name, mediaType, flags } = clips[recipe];
  const encoding =
    recipe === video && withoutAudio
      ? [
          "-map",
          "0:V:0",
          "-c:v",
          "libx264",
          "-preset",
          "fast",
          "-pix_fmt",
          "yuv420p",
          "-an",
        ]
      : flags;
  const path = join(work.directory, name);
  const bounds = selected
    ? [
        "-ss",
        ffmpegTime(selected.startMs),
        "-t",
        ffmpegTime(selected.endMs - selected.startMs),
      ]
    : [];
  // Decode leading packets so codecs with a bit reservoir can reconstruct the start of the cut.
  await work.convert([], [...encoding, ...bounds], path);
  const bytes = await work.readOutput(path);
  const durationMs = await work.durationMs(path);
  if (!durationMs)
    throw appError("content.range_invalid", {
      details: { reason: "Decoded selection has no duration" },
    });
  const sourceRange = selected
    ? {
        kind: "time" as const,
        startMs: selected.startMs,
        endMs: Math.min(selected.endMs, selected.startMs + durationMs),
      }
    : null;
  return representation(
    input,
    recipe,
    { name, bytes, mediaType },
    { sourceRange, extent: { kind: "time", durationMs } },
  );
}

async function inspectFrames(
  work: MediaWorkspace,
  { startMs, endMs }: Cut = { startMs: 0, endMs: Infinity },
) {
  const entries = await Array.fromAsync(
    new Bun.Glob(framePrefix + "*" + pngSuffix).scan({ cwd: work.directory }),
  );
  const ordered = entries
    .map((entry) => ({
      entry,
      atMs:
        Number.parseInt(
          entry.slice(framePrefix.length, -pngSuffix.length),
          10,
        ) / ffmpegTicksPerMillisecond,
    }))
    .filter(({ atMs }) => atMs >= startMs && atMs < endMs)
    .sort((a, b) => a.atMs - b.atMs);
  if (!ordered.length) {
    throw appError("content.range_invalid", {
      details: { reason: "No decoded frame in the selected time range" },
    });
  }
  return Promise.all(
    ordered.map(async ({ entry, atMs }) => ({
      atMs,
      bytes: await work.readOutput(join(work.directory, entry)),
    })),
  );
}

async function extractFrame(
  input: MediaInput,
  work: MediaWorkspace,
  settings: z.output<typeof frameParameters>,
  maxPixels: number,
) {
  const selected = await selection(input, work);
  const trim = selected
    ? `trim=start=${ffmpegTime(selected.startMs)}:end=${ffmpegTime(selected.endMs)},`
    : "";
  const { maxWidth, maxHeight, maxFrames } = settings;
  const duration = selected
    ? selected.endMs - selected.startMs
    : await work.durationMs();
  const interval =
    duration === undefined ? undefined : ffmpegTime(duration / maxFrames);
  const sample =
    maxFrames > 1 && interval
      ? `select='isnan(prev_selected_t)+gte(t-prev_selected_t,${interval})',`
      : "";
  const scale = `scale=w='min(iw,${maxWidth})':h='min(ih,${maxHeight})':force_original_aspect_ratio=decrease`;
  await work.convert(
    ["-copyts", "-start_at_zero"],
    [
      "-map",
      "0:V:0",
      "-vf",
      trim + sample + scale,
      "-frames:v",
      String(maxFrames),
      "-fps_mode",
      "passthrough",
      "-enc_time_base",
      "1:" + ffmpegTicksPerSecond,
      "-frame_pts",
      "1",
    ],
    join(work.directory, framePrefix + "%d" + pngSuffix),
  );
  const frames = await inspectFrames(work, selected);
  const files = frames.map(({ atMs, bytes }, index) => {
    // The PNG IHDR dimensions describe the actual encoded frame after scaling.
    const dimensions = new DataView(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    );
    const width = dimensions.getUint32(16);
    const height = dimensions.getUint32(20);
    if (width * height > maxPixels) {
      throw appError("model.input_too_large", {
        details: { maxPixels, pixels: width * height },
      });
    }
    const name = `frame-${index + 1}.png`;
    return {
      name,
      material: { name, bytes, mediaType: "image/png" },
      sourceIndices: [0],
      coverage: {
        sourceRange: { kind: "timePoint", atMs },
        extent: { kind: "image", width, height, frames: 1 },
      } satisfies RepresentationCoverage,
    };
  });
  return {
    outputs: files.map(({ name }) => name),
    result: {
      value: { timestampsMs: frames.map(({ atMs }) => atMs) },
      files,
      inputs: [
        {
          source: input.source,
          delivered: [input.source],
          role: "primary" as const,
        },
      ],
      producer: {
        kind: "transform" as const,
        name: frame,
        version,
        details: { tool: "ffmpeg" },
      },
    },
  };
}

/** Installs local FFmpeg recipes. Binaries are resolved for each adapter set from configured paths or PATH. */
export function createMediaAdapters(
  options: MediaAdapterOptions = {},
): readonly RepresentationAdapter[] {
  const tools = mediaTools(options);
  const maxBytes = options.maxBytes ?? defaultMediaInputBytes;
  const maxPixels = options.maxPixels ?? defaultImagePixels;
  const missing = missingMediaTools(tools);
  const available = async () => ({ available: missing.length === 0, missing });
  const probe: RepresentationAdapter["probe"] = (input, call) =>
    withMedia(tools, input, maxBytes, call, async (work) => {
      const durationMs = await work.durationMs();
      return durationMs === undefined
        ? { kind: "unknown" }
        : { kind: "time", durationMs };
    });
  function description(
    id: string,
    inputMimeTypes: readonly string[],
    output: string,
    supplies: RecipeDescription["supplies"],
    priority: number,
    parameters: RecipeDescription["parameters"] = clipParameters,
  ): RecipeDescription {
    return {
      id,
      version,
      inputMimeTypes,
      outputMimeTypes: [output],
      supplies,
      priority,
      parameters,
      titleKey: `recipe.${id}.title`,
    };
  }
  function clipAdapter(
    id: keyof typeof clips,
    inputMimeTypes: readonly string[],
    supplies: RecipeDescription["supplies"],
    priority: number,
  ): RepresentationAdapter {
    return {
      description: description(
        id,
        inputMimeTypes,
        clips[id].mediaType,
        supplies,
        priority,
        id === video ? videoParameters : clipParameters,
      ),
      available,
      probe,
      cacheIdentity: () => mediaToolsIdentity(tools),
      prepare(input, raw, call) {
        const withoutAudio =
          id === video
            ? parseValue(videoParameters, raw, "input.invalid").withoutAudio
            : (parseValue(clipParameters, raw, "input.invalid"), false);
        return withMedia(tools, input, maxBytes, call, (work) =>
          clip(input, work, id, withoutAudio),
        );
      },
    };
  }
  return [
    clipAdapter(video, videoMime, ["visual", "speech", "motion"], 120),
    {
      description: description(
        frame,
        videoMime,
        "image/png",
        ["visual"],
        115,
        frameParameters,
      ),
      available,
      probe,
      cacheIdentity: async () => ({
        tools: await mediaToolsIdentity(tools),
        maxPixels,
      }),
      prepare(input, raw, call) {
        const settings = parseValue(frameParameters, raw, "input.invalid");
        return withMedia(tools, input, maxBytes, call, (work) =>
          extractFrame(input, work, settings, maxPixels),
        );
      },
    },
    clipAdapter(audio, audioMime, ["speech"], 110),
  ];
}
