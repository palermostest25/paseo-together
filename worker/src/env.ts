import { join } from "node:path";

/**
 * Build the environment for a backend's processes from scratch (allow-list), so nothing from the worker's own
 * environment (GH_TOKEN, SSH_AUTH_SOCK, provider API keys, ...) leaks into the daemon, its terminals or its agents.
 */
export function buildBackendEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    LANG: "C.UTF-8",
    HOME: home,
    PASEO_HOME: join(home, ".paseo"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    GH_CONFIG_DIR: join(home, ".config", "gh"),
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    ...extra,
  };
}

export const FORBIDDEN_ENV = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "SSH_AUTH_SOCK", "SSH_AGENT_PID"];
