import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  appError,
  errorCode,
  AppError,
  installationDirectories,
  instanceManifestFile,
  instanceManifestSchema,
  type InstanceManifest,
  throwIfAborted,
} from "@themelios/core";
import { SettingFields } from "./configuration/definition.js";
import { loadCandidate, readLayers } from "./configuration/load.js";
import { bootstrapDiagnostics } from "./diagnostics.js";
import {
  inspectInstanceLock,
  openInstanceLock,
  type InstanceLockState,
} from "./lock.js";
import {
  InstanceProfiles,
  instanceNameSchema,
  type InstanceLocator,
} from "./profiles.js";
import {
  configurationFiles,
  installationConfigurationPath,
  instancePaths,
  type InstanceInfo,
} from "./paths.js";
import {
  clock,
  openSession,
  type ApplicationModule,
  type OpenOptions,
  type Session,
} from "./session.js";

export interface InstallationOptions {
  configRoot?: string;
  dataRoot?: string;
}

export interface Instance<Api, S> {
  readonly root: string;
  init(): Promise<InstanceInfo>;
  locate(): Promise<InstanceInfo>;
  inspect(): Promise<InstanceInfo & InstanceLockState>;
  validateConfiguration(): Promise<{ valid: true }>;
  open(options?: OpenOptions): Promise<Session<Api, S>>;
}

export interface InstanceSelection {
  instance?: string;
  profile?: string;
  external?: string;
}

export class Installation<Api, S> {
  readonly profiles: InstanceProfiles<Api, S>;

  private constructor(
    private readonly application: ApplicationModule<Api, S>,
    private readonly configRoot: string,
    private readonly dataRoot: string,
  ) {
    this.profiles = new InstanceProfiles(configRoot, (locator, expectedId) =>
      this.#bind(locator, expectedId),
    );
  }

  static at<Api, S>(
    root: string,
    application: ApplicationModule<Api, S>,
    options: InstallationOptions = {},
  ): Installation<Api, S> {
    const absolute = resolve(root);
    return new Installation(
      application,
      resolve(absolute, options.configRoot ?? installationDirectories.config),
      resolve(absolute, options.dataRoot ?? installationDirectories.instances),
    );
  }

  get configurationPath(): string {
    return installationConfigurationPath(this.configRoot);
  }

  instance(name: string): Instance<Api, S> {
    return this.#bind({ kind: "installed", name });
  }

  external(root: string): Instance<Api, S> {
    return this.#bind({ kind: "external", root });
  }

  /** Resolves explicit input first, then the selected profile, then the installed default. */
  async select({
    instance,
    profile,
    external,
  }: InstanceSelection = {}): Promise<Instance<Api, S>> {
    if (
      [instance, profile, external].filter((value) => value !== undefined)
        .length > 1
    ) {
      throw appError("runtime.instance_selection_conflict");
    }
    if (instance !== undefined) return this.instance(instance);
    if (external !== undefined) return this.external(external);
    return (await this.profiles.resolve(profile)) ?? this.instance("default");
  }

  #bind(locator: InstanceLocator, expectedId?: string): Instance<Api, S> {
    if (locator.kind === "external") {
      const root = resolve(locator.root);
      return this.#at(root, basename(root), false, expectedId);
    }
    const { name } = locator;
    if (!instanceNameSchema.safeParse(name).success)
      throw appError("runtime.instance_name_invalid", { details: { name } });
    return this.#at(join(this.dataRoot, name), name, true, expectedId);
  }

  #at(
    root: string,
    name: string,
    createConfigRoot: boolean,
    expectedId?: string,
  ): Instance<Api, S> {
    const application = this.application;
    const paths = instancePaths(root);
    const filesFor = (info: InstanceInfo) =>
      configurationFiles(this.configRoot, info.paths);
    const locate = async (): Promise<InstanceInfo> => {
      const manifest = await readManifest(root);
      if (manifest.applicationId !== application.id) {
        throw appError("runtime.application_mismatch", {
          details: {
            expected: application.id,
            actual: manifest.applicationId,
          },
        });
      }
      if (manifest.formatId !== application.formatId) {
        throw appError("runtime.format_mismatch", {
          details: {
            expected: application.formatId,
            actual: manifest.formatId,
          },
        });
      }
      if (expectedId !== undefined && manifest.id !== expectedId) {
        throw appError("runtime.profile_identity_mismatch", {
          details: { path: root, expected: expectedId, actual: manifest.id },
        });
      }
      return { ...manifest, paths };
    };
    return {
      get root() {
        return root;
      },
      init: async () => {
        if (expectedId !== undefined) {
          const { id: instanceId } = await locate();
          throw appError("runtime.instance_exists", {
            details: { instanceId },
          });
        }
        return initialize(
          application,
          this.configRoot,
          root,
          name,
          createConfigRoot,
        );
      },
      locate,
      async inspect() {
        return { ...(await locate()), ...(await inspectInstanceLock(paths)) };
      },
      async validateConfiguration() {
        const files = filesFor(await locate());
        loadCandidate(
          new SettingFields(application.settings),
          files,
          await readLayers(files),
        );
        return { valid: true };
      },
      open: (options = {}) =>
        openSession(application, locate, filesFor, options),
    };
  }
}

export async function withOfflineInstance<Api, S, T>(
  instance: Instance<Api, S>,
  work: (info: InstanceInfo) => Promise<T>,
  options: { signal?: AbortSignal } = {},
): Promise<T> {
  throwIfAborted(options.signal);
  const info = await instance.locate();
  const lock = await openInstanceLock(info.paths, info.id, options.signal);
  try {
    return await work(info);
  } finally {
    await lock.close();
  }
}

export async function withInstanceLock<T>(
  root: string,
  work: () => Promise<T>,
  options: { signal?: AbortSignal } = {},
): Promise<T> {
  const paths = instancePaths(resolve(root));
  const lock = await openInstanceLock(paths, undefined, options.signal);
  try {
    return await work();
  } finally {
    await lock.close();
  }
}

async function readManifest(root: string): Promise<InstanceManifest> {
  const file = join(root, instanceManifestFile);
  try {
    return instanceManifestSchema.parse(
      JSON.parse(await readFile(file, "utf8")),
    );
  } catch (error) {
    if (errorCode(error) === "ENOENT")
      throw appError("runtime.instance_not_found", {
        details: { path: file },
        cause: error,
      });
    throw appError("runtime.instance_invalid", {
      details: { path: file },
      cause: error,
    });
  }
}

async function targetState(path: string): Promise<"missing" | "empty"> {
  let directory: boolean;
  try {
    directory = (await lstat(path)).isDirectory();
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "missing";
    throw error;
  }
  if (directory) {
    const entries = await readdir(path);
    if (!entries.length) return "empty";
    if (entries.includes(instanceManifestFile)) {
      let id: string | undefined;
      try {
        id = (await readManifest(path)).id;
      } catch {
        /* Keep the occupied manifest in place. */
      }
      throw appError(
        "runtime.instance_exists",
        id ? { details: { instanceId: id } } : {},
      );
    }
  }
  throw appError("runtime.instance_not_empty", { details: { path } });
}

async function initialize<Api, S>(
  application: ApplicationModule<Api, S>,
  configRoot: string,
  target: string,
  name: string,
  createConfigRoot: boolean,
): Promise<InstanceInfo> {
  const diagnostics = bootstrapDiagnostics(randomUUID());
  const parent = dirname(target);
  let staging: string | undefined;
  try {
    await mkdir(parent, { recursive: true });
    await targetState(target);
    if (createConfigRoot) await mkdir(configRoot, { recursive: true });
    staging = await mkdtemp(join(parent, "." + name + ".init-"));
    const paths = instancePaths(staging);
    await Promise.all(
      [
        paths.config,
        paths.state,
        paths.objects,
        paths.cache,
        paths.logs,
        paths.run,
      ].map((path) => mkdir(path)),
    );
    await mkdir(join(paths.config, "prompts"));
    const files = configurationFiles(configRoot, paths);
    await writeFile(files.managed, "", { flag: "wx" });
    const instance: InstanceManifest = {
      id: randomUUID(),
      applicationId: application.id,
      formatId: application.formatId,
      name,
      createdAt: clock.now(),
    };
    const fields = new SettingFields(application.settings);
    const settings = loadCandidate(
      fields,
      files,
      await readLayers(files),
    ).value;
    await application.provision({
      paths,
      instance,
      settings,
      clock,
      diagnostics,
    });
    await writeFile(
      join(staging, instanceManifestFile),
      JSON.stringify(instance, null, 2) + "\n",
      { flag: "wx", flush: true },
    );
    await publishInstance(staging, target);
    return { ...instance, paths: instancePaths(target) };
  } catch (error) {
    if (staging !== undefined) {
      diagnostics.log("error", "runtime.init_failed", {
        staging,
        cleanup: await removeStaging(staging),
        ...(error instanceof AppError && error.details !== undefined
          ? { details: error.details }
          : {}),
        code:
          error instanceof AppError
            ? error.code
            : (errorCode(error) ?? "runtime.init_failed"),
      });
    }
    if (error instanceof AppError) throw error;
    throw appError("runtime.init_failed", {
      details: { path: target },
      cause: error,
    });
  }
}

async function publishInstance(staging: string, target: string): Promise<void> {
  await preparePublicationTarget(target);
  let firstSharingError: unknown;
  const delays = process.platform === "win32" ? [0, 10, 30, 60] : [0];
  for (const waitMs of delays) {
    if (waitMs) {
      await Bun.sleep(waitMs);
      if ((await targetState(target)) !== "missing") throw firstSharingError;
    }
    try {
      await rename(staging, target);
      return;
    } catch (error) {
      const state = await targetState(target);
      if (
        state !== "missing" ||
        process.platform !== "win32" ||
        errorCode(error) !== "EPERM"
      )
        throw error;
      firstSharingError ??= error;
    }
  }
  throw firstSharingError;
}

async function preparePublicationTarget(target: string): Promise<void> {
  if ((await targetState(target)) === "missing") return;
  try {
    await rmdir(target);
  } catch (error) {
    if (
      errorCode(error) !== "ENOENT" &&
      (await targetState(target)) !== "missing"
    )
      throw error;
  }
}

async function removeStaging(path: string): Promise<string> {
  try {
    await rm(path, { recursive: true, force: true });
    return "removed";
  } catch (error) {
    return errorCode(error) ?? "cleanup_failed";
  }
}
