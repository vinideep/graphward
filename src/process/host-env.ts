import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The environment of the process that asked for this work. A hook normally runs in its own
 * process, so that is `process.env`. In the warm hook process (src/hooks/daemon.ts) one long-lived
 * process answers hooks from many sessions, and its own environment is whatever the first session
 * that started it had. Child processes a hook starts (an early `gw verify`, a background index
 * build, git, test commands) must get the asking session's PATH and variables instead, so the
 * daemon runs each request inside `withHostEnv(request.env, …)` and spawn sites use `hostEnv()`.
 */
const store = new AsyncLocalStorage<NodeJS.ProcessEnv>();

export function hostEnv(): NodeJS.ProcessEnv {
  return store.getStore() ?? process.env;
}

/**
 * The environment for git commands. `git status` and `git diff` briefly take `.git/index.lock` just
 * to save a refreshed cache; GraphWard runs them in the background, where that made the user's own
 * `git add` or `git commit` fail with "index.lock: File exists". Commands that must lock still do.
 */
export function gitEnv(env: NodeJS.ProcessEnv = hostEnv()): NodeJS.ProcessEnv {
  return { ...env, GIT_OPTIONAL_LOCKS: "0" };
}

export function withHostEnv<T>(env: NodeJS.ProcessEnv | undefined, run: () => T): T {
  return env ? store.run(env, run) : run();
}
