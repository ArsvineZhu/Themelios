import { mkdir, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { appError, errorCode, parseValue } from "@themelios/core";
import { tryExclusiveFileLock } from "@themelios/core/files";
import writeAtomic from "write-file-atomic";
import { z } from "zod";
import type { Instance } from "./installation.js";

export const instanceNameSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);

const locatorInput = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("installed"), name: instanceNameSchema }),
  z.strictObject({ kind: z.literal("external"), root: z.string().min(1) }),
]);
const profileSchema = z.strictObject({
  name: instanceNameSchema,
  instanceId: z.uuid(),
  locator: locatorInput.refine(
    (value) => value.kind !== "external" || isAbsolute(value.root),
  ),
});
const catalogSchema = z
  .strictObject({
    selected: instanceNameSchema.nullable(),
    profiles: z.array(profileSchema),
  })
  .refine(
    ({ selected, profiles }) =>
      new Set(profiles.map(({ name }) => name)).size === profiles.length &&
      (selected === null || profiles.some(({ name }) => name === selected)),
  );

export type InstanceLocator = z.input<typeof locatorInput>;
export type InstanceProfile = z.output<typeof profileSchema>;
type Catalog = z.output<typeof catalogSchema>;

function profileIn(catalog: Catalog, name: string) {
  const existing = catalog.profiles.find((profile) => profile.name === name);
  if (!existing)
    throw appError("runtime.profile_not_found", { details: { name } });
  return existing;
}

/** Stores aliases beside the installation configuration and resolves them against manifests. */
export class InstanceProfiles<Api, S> {
  #path: string;

  constructor(
    private readonly configRoot: string,
    private readonly bind: (
      locator: InstanceLocator,
      expectedId?: string,
    ) => Instance<Api, S>,
  ) {
    this.#path = join(configRoot, "instance-profiles.json");
  }

  async list(): Promise<Catalog> {
    try {
      const value: unknown = JSON.parse(await readFile(this.#path, "utf8"));
      return catalogSchema.parse(value);
    } catch (cause) {
      if (errorCode(cause) === "ENOENT")
        return { selected: null, profiles: [] };
      throw appError("runtime.profile_catalog_invalid", {
        details: { path: this.#path },
        cause,
      });
    }
  }

  async read(name?: string) {
    const state = await this.list();
    const target = name ?? state.selected;
    if (target === null) return undefined;
    const profile = profileIn(state, target);
    return {
      profile,
      selected: state.selected === target,
      instance: await this.bind(profile.locator, profile.instanceId).locate(),
    };
  }

  async register(
    name: string,
    input: InstanceLocator,
  ): Promise<InstanceProfile> {
    parseValue(instanceNameSchema, name, "runtime.instance_name_invalid");
    const value = parseValue(locatorInput, input, "input.invalid");
    const locator: InstanceLocator =
      value.kind === "external"
        ? { ...value, root: resolve(value.root) }
        : value;
    return this.#update(async (state) => {
      if (state.profiles.some((profile) => profile.name === name)) {
        throw appError("runtime.profile_exists", { details: { name } });
      }
      const { id: instanceId } = await this.bind(locator).locate();
      const entry = { name, locator, instanceId };
      state.profiles.push(entry);
      return entry;
    });
  }

  async use(name: string) {
    return this.#update(async (state) => {
      const profile = profileIn(state, name);
      const instance = await this.bind(
        profile.locator,
        profile.instanceId,
      ).locate();
      state.selected = name;
      return { profile, selected: true, instance };
    });
  }

  async remove(name: string): Promise<InstanceProfile> {
    return this.#update(async (state) => {
      const profile = profileIn(state, name);
      state.profiles = state.profiles.filter((entry) => entry !== profile);
      if (name === state.selected) state.selected = null;
      return profile;
    });
  }

  async resolve(name?: string): Promise<Instance<Api, S> | undefined> {
    const state = await this.list();
    const target = name ?? state.selected;
    if (target === null) return undefined;
    const profile = profileIn(state, target);
    const instance = this.bind(profile.locator, profile.instanceId);
    await instance.locate();
    return instance;
  }

  async #update<T>(change: (state: Catalog) => Promise<T>): Promise<T> {
    let release: ReturnType<typeof tryExclusiveFileLock>;
    try {
      await mkdir(this.configRoot, { recursive: true });
      release = tryExclusiveFileLock(this.#path + ".lock");
    } catch (cause) {
      throw appError("runtime.profile_write_failed", {
        details: { path: this.#path },
        cause,
      });
    }
    if (!release) throw appError("runtime.profile_busy", { retryable: true });
    try {
      const state = await this.list();
      const result = await change(state);
      try {
        await writeAtomic(this.#path, JSON.stringify(state, null, 2) + "\n");
      } catch (cause) {
        throw appError("runtime.profile_write_failed", {
          details: { path: this.#path },
          cause,
        });
      }
      return result;
    } finally {
      release();
    }
  }
}
