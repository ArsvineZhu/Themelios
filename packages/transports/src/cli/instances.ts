import { resolve } from "node:path";
import { appError } from "@themelios/core";
import type { Installation, Instance } from "@themelios/runtime";
import {
  standardPermission,
  type Permission,
} from "@themelios/runtime/operations";
import type { Command } from "commander";

interface InstanceCommands<Api, S> {
  selected(): Installation<Api, S>;
  current(): Promise<Instance<Api, S>>;
  cwd: string;
  emit(value: unknown): Promise<void>;
  permission(id: string, permission: Permission): void;
}

/** Uses one installation selector for shared CLI instance and profile commands. */
export function mountInstances<Api, S>(
  program: Command,
  commands: InstanceCommands<Api, S>,
) {
  const { selected, current, cwd, emit, permission } = commands;
  const { admin, read } = standardPermission;
  const instances = program
    .command("instance")
    .description("Initialize and select instances.");

  instances.command("init").action(async () => {
    permission("instance.init", admin);
    await emit(await (await current()).init());
  });
  instances
    .command("register <profile>")
    .option("--installed <name>", "registered instance in the installation")
    .option("--external <directory>", "registered external instance directory")
    .action(
      async (
        name: string,
        { installed, external }: { installed?: string; external?: string },
      ) => {
        permission("instance.register", admin);
        if (installed !== undefined && external !== undefined) {
          throw appError("runtime.instance_selection_conflict");
        }
        await emit(
          await selected().profiles.register(
            name,
            external === undefined
              ? { kind: "installed", name: installed ?? name }
              : { kind: "external", root: resolve(cwd, external) },
          ),
        );
      },
    );
  instances.command("list").action(async () => {
    permission("instance.list", read);
    await emit(await selected().profiles.list());
  });
  instances
    .command("read [profile]")
    .action(async (name: string | undefined) => {
      permission("instance.read", read);
      await emit(
        name === undefined
          ? await (await current()).locate()
          : await selected().profiles.read(name),
      );
    });
  instances.command("use <profile>").action(async (name: string) => {
    permission("instance.use", admin);
    await emit(await selected().profiles.use(name));
  });
  instances.command("remove <profile>").action(async (name: string) => {
    permission("instance.remove", admin);
    await emit(await selected().profiles.remove(name));
  });
}
