import type { SessionKey, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { appendFileSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { home } from "./platform";

export const projectsDir = () => join(Bun.env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"), "projects");

/** Claude Code's folder name for a project: the real path with every non-alphanumeric turned to `-`. */
export function projectKey(cwd: string): string {
  let path = cwd;
  try { path = realpathSync(cwd); } catch {}
  if (process.platform === "darwin") path = path.normalize("NFC");
  const name = path.replace(/[^a-zA-Z0-9]/g, "-");
  if (name.length <= 200) return name;
  let hash = 0;
  for (let i = 0; i < path.length; i++) hash = ((hash << 5) - hash + path.charCodeAt(i)) | 0;
  return `${name.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

const lines = (entries: SessionStoreEntry[]) => entries.map((e) => `${JSON.stringify(e)}\n`).join("");

/** Appends mirrored entries where a local claude would have written them, synchronously so consecutive frames stay in order. */
export function writeMirror(key: SessionKey, entries: SessionStoreEntry[]) {
  const dir = join(projectsDir(), key.projectKey);
  if (!key.subpath) {
    mkdirSync(dir, { recursive: true });
    return appendFileSync(join(dir, `${key.sessionId}.jsonl`), lines(entries));
  }
  const base = join(dir, key.sessionId, key.subpath);
  mkdirSync(dirname(base), { recursive: true });
  const rest = entries.filter((e) => e.type !== "agent_metadata");
  const lastMeta = entries.findLast((e) => e.type === "agent_metadata");
  if (rest.length) appendFileSync(`${base}.jsonl`, lines(rest));
  if (lastMeta) { const { type: _, ...meta } = lastMeta; writeFileSync(`${base}.meta.json`, JSON.stringify(meta)); }
}

/**
 * The session a transcript under the local projects folder belongs to, read as the SDK reads a
 * `transcript_mirror` frame's path: `<project>/<session>.jsonl`, or a subagent's file below
 * `<project>/<session>/`. Anything else is not a transcript.
 */
export function mirrorKey(filePath: string): SessionKey | undefined {
  const rel = relative(projectsDir(), filePath);
  const parts = rel.split(sep);
  if (parts[0] === ".." || isAbsolute(rel) || parts.length < 2) return undefined;
  const [project, session, ...rest] = parts as [string, string, ...string[]];
  if (!rest.length) return session.endsWith(".jsonl") ? { projectKey: project, sessionId: session.slice(0, -6) } : undefined;
  return { projectKey: project, sessionId: session, subpath: rest.join("/").replace(/\.jsonl$/, "") };
}

/** Mirrors session transcripts written by the remote claude into the local projects folder. */
export const mirror: SessionStore = {
  append: async (key: SessionKey, entries: SessionStoreEntry[]) => writeMirror(key, entries),
  load: async () => null,
};

/** The local transcript of a session, preferring the one under this directory's project. */
export function localTranscript(sessionId: string, cwd: string): string | undefined {
  const own = join(projectsDir(), projectKey(cwd), `${sessionId}.jsonl`);
  if (existsSync(own)) return own;
  try { for (const file of new Bun.Glob(`*/${sessionId}.jsonl`).scanSync({ cwd: projectsDir(), absolute: true })) return file; } catch {}
  return undefined;
}
