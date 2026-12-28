/** Shared clean environment for Flare's Git child processes. */

/** Environment keys that redirect git to another repository, index or external driver. */
const GIT_ENV_KEYS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_EXTERNAL_DIFF',
];

/**
 * The clean environment every Flare Git child gets: inherited repository pointers,
 * `GIT_EXTERNAL_DIFF` and all `GIT_CONFIG*` variables are removed; lazy promisor fetches,
 * replace refs and interactive terminal prompts are disabled (matching the core neutraliser
 * and the AGENTS.md invariant). `GIT_OPTIONAL_LOCKS=0` keeps read-only git commands from
 * taking optional index locks or refreshing the index as a side effect.
 *
 * `overrides` are merged after the scrub, so an explicit value such as the upper-layer
 * `GIT_INDEX_FILE` wins.
 *
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @param {Record<string, string>} [overrides]
 * @returns {NodeJS.ProcessEnv}
 */
export function cleanGitChildEnv(baseEnv = process.env, overrides = undefined) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (GIT_ENV_KEYS.includes(key) || key.startsWith('GIT_CONFIG')) delete env[key];
  }
  env.GIT_NO_LAZY_FETCH = '1';
  env.GIT_NO_REPLACE_OBJECTS = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  if (overrides !== undefined) Object.assign(env, overrides);
  return env;
}
