import { createHash } from "node:crypto";
import { resolveRuntime, type Profile, type Runtime } from "../config.js";
import { HarnessError } from "../errors.js";

export interface RuntimeBinding {
  runtime?: Runtime;
  routeFingerprint?: string;
  readOnly?: boolean;
}

const hash = (payload: unknown): string => createHash("sha256").update(JSON.stringify(payload)).digest("hex");

function routePayload(profileName: string, profile: Profile, readOnly: boolean, native: unknown): unknown {
  return {
    profileName, runtime: resolveRuntime(profile), backend: profile.backend, model: profile.model,
    baseUrl: profile.baseUrl ?? null, tokenEnv: profile.tokenEnv ?? null, native, readOnly,
  };
}

/**
 * No credentials or raw configuration are persisted in a job's route binding. The per-model limits are
 * left out, so changing them never stops a finished job from being resumed; `native` is hashed as its
 * thinking format only (or null). Jobs recorded with the older full-native fingerprint stay resumable:
 * `assertRuntimeBinding` accepts a match on either form.
 */
export function bindRuntime(profileName: string, profile: Profile, readOnly: boolean): Required<RuntimeBinding> {
  return {
    runtime: resolveRuntime(profile),
    readOnly,
    routeFingerprint: hash(routePayload(
      profileName, profile, readOnly,
      profile.native ? { thinkingFormat: profile.native.thinkingFormat } : null,
    )),
  };
}

export function assertRuntimeBinding(
  job: RuntimeBinding, profileName: string, profile: Profile, readOnly: boolean,
): void {
  const binding = bindRuntime(profileName, profile, readOnly);
  const legacy = hash(routePayload(profileName, profile, readOnly, profile.native ?? null));
  const previous = job.runtime ?? "claude-code";
  if (previous !== binding.runtime || job.routeFingerprint && job.routeFingerprint !== binding.routeFingerprint && job.routeFingerprint !== legacy ||
      job.readOnly !== undefined && job.readOnly !== readOnly) {
    throw new HarnessError("RUNTIME_BINDING_MISMATCH",
      "The job's saved runtime, provider, model, profile or role policy differs from the current configuration. Restore its original profile or dispatch a new job.");
  }
}
