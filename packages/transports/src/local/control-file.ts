import { cc, type Library } from "bun:ffi";
import { constants } from "node:fs";
import { open, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { appError, decodeUtf8, errorCode } from "@themelios/core";
import type { InstanceInfo } from "@themelios/runtime";
import { z } from "zod";
import windowsProtection from "./protect-windows.c" with { type: "file" };

const fileName = "local-control";
const maximum = 8192;
export const localControlHost = "127.0.0.1";
const descriptorSchema = z.strictObject({
  instanceId: z.uuid(),
  port: z.int().positive().max(65_535),
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  maxJsonBytes: z.int().positive(),
});
const winSymbols = {
  control_protect: {
    args: ["i32", "ptr", "u32", "ptr", "u32", "ptr"],
    returns: "u32",
  },
} as const;
let windows: Library<typeof winSymbols> | undefined;
export type ControlPort = z.output<typeof descriptorSchema>;

function protect(input: Uint8Array, seal: boolean): Uint8Array {
  if (process.platform !== "win32") return input;
  const { symbols } = (windows ??= cc({
    source: resolve(import.meta.dir, windowsProtection),
    library: ["crypt32", "kernel32"],
    symbols: winSymbols,
  }));
  const output = new Uint8Array(maximum);
  const length = new Uint32Array(1);
  const code = symbols.control_protect(
    seal ? 1 : 0,
    input,
    input.byteLength,
    output,
    output.byteLength,
    length,
  );
  if (code !== 0)
    throw appError("transport.local_credentials", {
      details: { systemCode: code },
    });
  return output.subarray(0, length[0]);
}

export async function publishControl(
  instance: InstanceInfo,
  control: Omit<ControlPort, "instanceId">,
) {
  const path = join(instance.paths.run, fileName);
  const bytes = new TextEncoder().encode(
    JSON.stringify({ instanceId: instance.id, ...control }),
  );
  const protectedBytes = protect(bytes, true);
  if (protectedBytes !== bytes) bytes.fill(0);
  await removeControl(path);
  await writeFile(path, protectedBytes, {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  return () => removeControl(path);
}

/** User-scope DPAPI on Windows and an owner-only ordinary file on POSIX preserve local credentials. */
export async function readControl(
  instance: InstanceInfo,
): Promise<ControlPort | undefined> {
  const path = join(instance.paths.run, fileName);
  const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
  let file;
  try {
    file = await open(path, constants.O_RDONLY | noFollow);
  } catch (cause) {
    if (errorCode(cause) === "ENOENT") return undefined;
    throw appError("transport.local_credentials", { cause });
  }
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.size > maximum ||
      (process.platform !== "win32" &&
        ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))
    )
      throw appError("transport.local_credentials");
    const raw = await file.readFile();
    const plaintext = protect(raw, false);
    try {
      const decoded = descriptorSchema.parse(JSON.parse(decodeUtf8(plaintext)));
      if (decoded.instanceId !== instance.id)
        throw appError("transport.local_credentials");
      return decoded;
    } finally {
      plaintext.fill(0);
    }
  } catch (cause) {
    throw appError("transport.local_credentials", { cause });
  } finally {
    await file.close();
  }
}

async function removeControl(path: string) {
  try {
    await unlink(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}
