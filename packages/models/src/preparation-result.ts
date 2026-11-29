import { AppError, appError, type ArtifactRef } from "@themelios/core";

export function withRepresentationResults(
  error: unknown,
  refs: Iterable<ArtifactRef>,
): unknown {
  const completed = [...new Set(refs)];
  if (!(error instanceof AppError) || !completed.length) return error;
  const prior =
    error.details &&
    typeof error.details === "object" &&
    !Array.isArray(error.details)
      ? error.details
      : {};
  const previous = Array.isArray(prior.completedRepresentations)
    ? prior.completedRepresentations
    : [];
  return appError(error.code, {
    cause: error,
    retryable: error.retryable,
    ...(error.traceId && { traceId: error.traceId }),
    details: {
      ...prior,
      completedRepresentations: [...new Set([...previous, ...completed])],
    },
  });
}
