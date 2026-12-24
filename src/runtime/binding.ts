import { createHash } from "node:crypto";
import { resolveRuntime, type Profile, type Runtime } from "../config.js";
import { HarnessError } from "../errors.js";

export interface RuntimeBinding {
  runtime?: Runtime;
  routeFingerprint?: string;
  readOnly?: boolean;
}

/** No credentials or raw configuration are persisted in a job's route binding. */
export function bindRuntime(profileName: string, profile: Profile, readOnly: boolean): Required<RuntimeBinding> {
  return {
    runtime: resolveRuntime(profile),
    readOnly,
    routeFingerprint: createHash("sha256").update(JSON.stringify({
      profileName, runtime: resolveRuntime(profile), backend: profile.backend, model: profile.model,
      baseUrl: profile.baseUrl ?? null, tokenEnv: profile.tokenEnv ?? null, native: profile.native ?? null, readOnly,
    })).digest("hex"),
  };
}

export function assertRuntimeBinding(
  job: RuntimeBinding, profileName: string, profile: Profile, readOnly: boolean,
): void {
  const binding = bindRuntime(profileName, profile, readOnly);
  const previous = job.runtime ?? "claude-code";
  if (previous !== binding.runtime || job.routeFingerprint && job.routeFingerprint !== binding.routeFingerprint ||
      job.readOnly !== undefined && job.readOnly !== readOnly) {
    throw new HarnessError("RUNTIME_BINDING_MISMATCH",
      "The job's saved runtime, provider, model, profile or role policy differs from the current configuration. Restore its original profile or dispatch a new job.");
  }
}
