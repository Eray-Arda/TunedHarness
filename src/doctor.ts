import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  credentialName, loadConfigWithSources, mcpEnvNames, resolveRuntime, roleFindings,
  type HarnessConfig, type Profile, type ProfileSource,
} from "./config.js";
import { HarnessError } from "./errors.js";
import { repoRootOf } from "./git.js";
import { keyStatus, launchEnv } from "./helper-mcp/keys.js";
import { envKeyRefusal, modelKeySource, type ModelKeySource } from "./model-keys.js";
import { getMode } from "./state.js";
import { harnessHome } from "./paths.js";
import { detectedTestsText } from "./auto-verify.js";
import { verifySandboxAvailable } from "./verify.js";
import { NATIVE_VERSION, resolveNativeInstallation } from "./runtime/native-launch.js";

/** How doctor names each modelKeySource state on its per-model line. */
const KEY_STATE_TEXT: Record<ModelKeySource, string> = {
  saved: "key saved",
  env: "key from environment",
  "env-refused": "key in environment, not used for this address (run `harness settings`)",
  "not-needed": "key not needed",
  login: "uses your Claude login",
  missing: "key missing (run `harness settings`)",
};

/** How doctor names where a model is defined. */
function sourceText(source: ProfileSource): string {
  if (source === "repo-override") return "this repo, overrides shared";
  if (source === "repo") return "this repo";
  return "shared";
}

export type DoctorOut = (line: string) => void;
export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  probeBins?: boolean;
}
export interface DoctorResult {
  failures: number;
  warnings: number;
}

/** Read-only environment/setup diagnostics; never prints secret values. */
export function doctorCmd(cwd: string, out: DoctorOut, opts: DoctorOptions = {}): DoctorResult {
  const env = opts.env ?? process.env;
  let failures = 0;
  let warnings = 0;
  const ok = (name: string, detail: string) => out(`[ok] ${name}: ${detail}`);
  const warn = (name: string, detail: string) => { warnings++; out(`[warn] ${name}: ${detail}`); };
  const fail = (name: string, detail: string) => { failures++; out(`[fail] ${name}: ${detail}`); };

  let root: string;
  try {
    root = repoRootOf(cwd);
  } catch (e) {
    fail("repo", e instanceof Error ? e.message : String(e));
    return { failures, warnings };
  }
  ok("repo", root);

  let cfg: HarnessConfig | undefined;
  let sources: Record<string, ProfileSource> = {};
  try {
    const loaded = loadConfigWithSources(root, env);
    cfg = loaded.config;
    sources = loaded.sources;
    ok("config", `.harness/config.yaml (${Object.keys(cfg.roles).length} roles, ${Object.keys(cfg.profiles).length} profiles)`);
  } catch (e) {
    fail("config", e instanceof Error ? e.message : String(e));
  }

  ok("mode", getMode(root));

  if (cfg) {
    const required = new Set<string>();
    const missing = new Set<string>();
    const refused = new Set<string>();
    const mcpNames = mcpEnvNames(cfg.helper);
    const mcpStatus = new Map(keyStatus(mcpNames, env).map((s) => [s.name, s] as const));
    // Launch environment: process env plus stored MCP keys, so a stored key of the same name counts.
    const launch = launchEnv(cfg.helper, env);
    // A damaged model key store is reported once and never crashes doctor; key state stays unknown.
    let keysBroken = false;
    // Resolve against the launch environment so the tokens line and the model line agree, even
    // when only the MCP key store holds the variable.
    const keyState = (profile: Profile): ModelKeySource | undefined => {
      try {
        return modelKeySource(profile, launch);
      } catch (e) {
        if (!keysBroken) {
          keysBroken = true;
          fail("model keys", e instanceof HarnessError ? e.message : String(e));
        }
        return undefined;
      }
    };
    for (const profile of Object.values(cfg.profiles)) {
      const name = credentialName(profile);
      if (!name) continue;
      required.add(name);
      const state = keyState(profile);
      // A damaged store leaves the state unknown; fall back to the launch environment.
      if (state === undefined ? !launch[name] : state === "missing") missing.add(name);
      if (state === "env-refused") refused.add(envKeyRefusal(profile, launch) ?? name);
    }
    for (const name of mcpNames) {
      required.add(name);
      if (!mcpStatus.get(name)?.set) missing.add(name);
    }
    for (const refusal of refused) {
      warn("tokens", `${refusal}; if you trust this address, save the key for it with \`harness settings\` or add the model to your shared models (helpers using it fail dispatch)`);
    }
    if (missing.size > 0) {
      const who = mcpNames.length > 0 ? "helpers and MCP servers" : "helpers using those profiles";
      warn("tokens", `missing from this environment: ${[...missing].join(", ")} (${who} fail dispatch)`);
    } else if (refused.size > 0) {
      // The warnings above already say which variables are not used.
    } else if (required.size > 0) {
      ok("tokens", `${[...required].join(", ")} set (values not shown)`);
    } else {
      ok("tokens", "no token variables required by configured profiles");
    }
    for (const [name, profile] of Object.entries(cfg.profiles)) {
      const state = keyState(profile);
      const source = sourceText(sources[name] ?? "repo");
      out(state === undefined
        ? `     model ${name}: ${source}`
        : `     model ${name}: ${source}, ${KEY_STATE_TEXT[state]}`);
    }
    for (const [role, entry] of Object.entries(cfg.roles)) {
      const flags = [
        entry.profile,
        resolveRuntime(cfg.profiles[entry.profile]),
        entry.readOnly ? "readOnly" : "writable",
        roleFindings(entry) ? "findings" : "",
        entry.instructions ? "instructions" : "",
      ].filter(Boolean);
      out(`     role ${role}: ${flags.join(", ")}`);
    }
    for (const [serverName, server] of Object.entries(cfg.helper.mcpServers)) {
      const names = server.env ?? [];
      if (names.length === 0) {
        out(`     mcp ${serverName}: no keys required`);
        continue;
      }
      const parts = keyStatus(names, env).map((s) =>
        s.set
          ? `${s.name} set (${s.source})`
          : `${s.name} missing (run \`harness mcp key set ${s.name}\`)`,
      );
      out(`     mcp ${serverName}: ${parts.join(", ")}`);
    }
    if (Object.keys(cfg.helper.mcpServers).length > 0) {
      out("     mcp: test a server with `harness mcp test <name>`");
    }
    if (cfg.verify) {
      if (verifySandboxAvailable()) ok("verify", `sandbox available for '${cfg.verify.command}'`);
      else warn("verify", "no /usr/bin/sandbox-exec (macOS) or /usr/bin/bwrap or /bin/bwrap (Linux) found; verify.command will fail");
    } else {
      ok("verify", detectedTestsText(root, cfg, env));
    }
    if (cfg.notify) {
      const events = cfg.notify.on.join(", ") || "none";
      ok("notify", `configured for ${events} (timeout ${cfg.notify.timeoutSeconds}s, not run by doctor): ${cfg.notify.command}`);
    }
  }

  try {
    const mcp = JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8"));
    if (mcp?.mcpServers?.harness) ok(".mcp.json", "harness server registered");
    else warn(".mcp.json", "harness server missing; run `harness init`");
  } catch {
    warn(".mcp.json", "missing or unreadable; run `harness init`");
  }
  if (existsSync(join(root, ".codex", "config.toml"))) ok(".codex/config.toml", "present");
  else warn(".codex/config.toml", "missing; run `harness init`");
  if (existsSync(join(root, ".claude", "skills", "orchestrate", "SKILL.md"))) ok("skill", "orchestrate skill installed");
  else warn("skill", "missing .claude/skills/orchestrate/SKILL.md; run `harness init`");
  try {
    const agents = readFileSync(join(root, "AGENTS.md"), "utf8");
    if (agents.includes("<!-- harness:start -->")) ok("AGENTS.md", "harness section present");
    else warn("AGENTS.md", "harness section missing; run `harness init`");
  } catch {
    warn("AGENTS.md", "missing; run `harness init`");
  }
  ok("harness home", harnessHome(env));

  if (opts.probeBins !== false) {
    const run = (bin: string, args: string[]) => {
      const r = spawnSync(bin, args, { encoding: "utf8", timeout: 4000, env });
      if (r.error) {
        return { ok: false as const, detail: (r.error as NodeJS.ErrnoException).code ?? r.error.message, raw: "" };
      }
      const raw = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
      return { ok: r.status === 0, detail: raw.split("\n")[0] ?? "", raw };
    };
    if (cfg && Object.values(cfg.profiles).some(profile => resolveRuntime(profile) === "deepseek-harness")) {
      try { resolveNativeInstallation(env); ok("deepseek-harness", NATIVE_VERSION); }
      catch (error) { fail("deepseek-harness", error instanceof Error ? error.message : String(error)); }
    }
    const needsClaude = !cfg || Object.values(cfg.profiles).some(profile => resolveRuntime(profile) === "claude-code");
    const claudeBin = env.HARNESS_CLAUDE_BIN ?? "claude";
    const cv = run(claudeBin, ["--version"]);
    if (cv.ok) ok("claude", cv.detail || claudeBin);
    else if (needsClaude) fail("claude", `${claudeBin}: ${cv.detail || "not runnable (helpers need the claude CLI)"}`);
    else warn("claude", "not runnable (only needed for the Claude host or Claude runtime profiles)");
    if (cv.ok) {
      const auth = run(claudeBin, ["auth", "status"]);
      if (auth.ok) {
        try {
          const data = JSON.parse(auth.raw);
          out(`     claude auth: ${data.loggedIn ? "logged in" : "not logged in"}${data.authMethod ? ` (${data.authMethod})` : ""}`);
        } catch { /* non-JSON auth output is fine */ }
      }
    }
    const xv = run("codex", ["--version"]);
    if (xv.ok) ok("codex", xv.detail || "codex");
    else warn("codex", `${xv.detail || "not found"} (only needed for the Codex host)`);
  }

  ok("summary", `${failures} failure(s), ${warnings} warning(s)`);
  return { failures, warnings };
}
