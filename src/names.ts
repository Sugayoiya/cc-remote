import { SHELL } from "./platform";

const FILES = ["Read", "Write", "Edit", "Glob", "Grep", "NotebookEdit"];
const SHELLS = ["Bash", "PowerShell"];

export const LOCAL = [...FILES, SHELL];
export const READS = ["Read", "Glob", "Grep"];
export const EDITS = ["Write", "Edit", "NotebookEdit"];
export const REMOVED = [...FILES, ...SHELLS, "LSP", "Monitor", "EnterWorktree", "ExitWorktree"];
export const PREFIX = "mcp__cc__";

const PREFIXED = new RegExp(`"${PREFIX}(${LOCAL.join("|")})"`, "g");

/** Rewrites a serialized message so the local tools carry the names of the built-ins they replace. */
export const strip = (json: string) => (json.includes(PREFIX) ? json.replace(PREFIXED, '"$1"') : json);

/** Widens hook matchers written for built-in names so they also match our prefixed local tools. */
export function widenMatcher(matcher: string | undefined): string | undefined {
  if (!matcher || matcher === "*") return matcher;
  const named = LOCAL.filter((t) => new RegExp(`(^|\\|)${t}(\\||$)`).test(matcher));
  return named.length ? `${matcher}|${named.map((t) => PREFIX + t).join("|")}` : matcher;
}

/** Widens every matcher of a hooks map, as laid out in SDK options and in the initialize request alike. */
export function widenHooks<T extends { matcher?: string }>(hooks: Record<string, T[]> | undefined): Record<string, T[]> | undefined {
  return hooks && Object.fromEntries(Object.entries(hooks).map(([event, matchers]) => [event, matchers.map((m) => ({ ...m, matcher: widenMatcher(m.matcher) }))]));
}
