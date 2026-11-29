import { z } from "zod";
import type {
  AnyOperation,
  OperationDirectory,
  Principal,
} from "@themelios/runtime/operations";
import { transportError } from "./errors.js";
import { httpRouteSpecs } from "./http/routes.js";

function contract(schema: z.ZodType, io: "input" | "output") {
  return z.toJSONSchema(schema, { io, unrepresentable: "any" });
}

function summary(operation: AnyOperation) {
  return {
    id: operation.id,
    description: operation.description,
    permission: operation.permission,
    kind: operation.kind ?? "unary",
    http: httpRouteSpecs(operation),
  };
}

export function operationCatalog<App>(
  directory: OperationDirectory<App>,
  principal: Principal,
) {
  return [...directory.values()]
    .filter(({ permission }) => principal.permissions.includes(permission))
    .map((item) => summary(item as AnyOperation));
}

export function operationContract<App>(
  directory: OperationDirectory<App>,
  principal: Principal,
  id: string,
) {
  const operation = directory.get(id);
  if (!operation || !principal.permissions.includes(operation.permission))
    throw transportError("transport.not_found", { operation: id });
  const binary = operation.kind === "binary-read";
  return {
    ...summary(operation as AnyOperation),
    input: contract(operation.input, "input"),
    output: binary
      ? { type: "string", contentMediaType: "application/octet-stream" }
      : contract(operation.output, "output"),
    ...(operation.binaryInput
      ? { binaryInput: contract(operation.binaryInput, "input") }
      : {}),
    ...(operation.kind === "stream"
      ? { events: ["progress", "text-delta", "result", "error"] }
      : {}),
  };
}
