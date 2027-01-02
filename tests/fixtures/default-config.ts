import { defaultConfigYaml } from "../../src/config.js";

const roles = { coder: "go-deepseek", explorer: "go-deepseek", reviewer: "go-deepseek" };

/** The config `harness init` writes, with one model of the repo's own and no search server. */
export const DEFAULT_CONFIG_YAML = defaultConfigYaml({
  roles, profiles: { "go-deepseek": { backend: "opencode-go", model: "deepseek-v4.1-flash" } }, exa: false,
});
