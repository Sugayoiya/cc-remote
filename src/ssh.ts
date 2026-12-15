import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import type { Upload } from "./args";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { channel } from "./channel";
import { home, WINDOWS } from "./platform";
import { type Layer, proxy } from "./proxy";
import { localTranscript } from "./sessions";
import type { ToolStash } from "./tools";
import { quote, REMOTE_PATH } from "./wire";

export { quote, REMOTE_PATH };

/** Splits a shell-style command string into argv tokens, honoring quotes, escapes, and Windows paths. */
export function splitArgs(input: string): string[] {
  const args: string[] = [];
  for (let i = 0; i < input.length;) {
    while (i < input.length && /\s/.test(input[i]!)) i++;
    if (i >= input.length) break;
    let cur = "", q = "";
    for (; i < input.length; i++) {
      const ch = input[i]!;
      if (q ? ch === q : /\s/.test(ch)) {
        if (q) { q = ""; continue; }
        break;
      }
      if (!q && (ch === "'" || ch === '"')) q = ch;
      else cur += q !== "'" && ch === "\\" && (q === '"' ? /["\\]/ : /[\s'"\\]/).test(input[i + 1] ?? "") ? input[++i]! : ch;
    }
    args.push(cur);
  }
  return args;
}

const KEEPALIVE = ["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"];
const SSH_VALUE_OPTS = new Set("BbcDEeFIiJLlmOopQRSWw");
const muxFlags = () => ["-o", "ControlMaster=auto", "-o", `ControlPath=/tmp/cc-remote-${userInfo().uid}-%C`, "-o", "ControlPersist=10m"];

function hasMuxFlag(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (!a.startsWith("-") || a === "-") continue;
    for (let j = 1; j < a.length; j++) {
      const ch = a[j]!;
      if (ch === "M" || ch === "S") return true;
      if (ch === "o") {
        if (/^control(master|path)[\s=]/i.test((j + 1 < a.length ? a.slice(j + 1) : args[++i] ?? "").trim())) return true;
        break;
      }
      if (SSH_VALUE_OPTS.has(ch)) { if (j + 1 === a.length) i++; break; }
    }
  }
  return false;
}

/** The ssh command, like rsync's RSYNC_RSH, plus keepalives and connection multiplexing when appropriate. */
export const rsh = () => {
  const custom = Bun.env.CC_REMOTE_SSH ? splitArgs(Bun.env.CC_REMOTE_SSH) : undefined;
  if (!custom?.length) return WINDOWS ? ["ssh", ...KEEPALIVE] : ["ssh", ...muxFlags(), ...KEEPALIVE];
  if (!/^ssh(\.exe)?$/i.test(custom[0]!.split(/[\\/]/).pop()!)) return custom;
  return [...custom, ...(!WINDOWS && !hasMuxFlag(custom.slice(1)) ? muxFlags() : []), ...KEEPALIVE];
};

export const hostDir = (cwd: string) => `.cc-remote/ws/${hostname()}${cwd.replaceAll("\\", "/").replace(/^([A-Za-z]):/, "/$1")}`;
const enter = (cwd: string) => `mkdir -p "$HOME"/${quote(hostDir(cwd))} && cd "$HOME"/${quote(hostDir(cwd))}`;

/** The shell command the host runs: enter the folder, then exec claude. */
export const remoteCommand = (args: string[], env: Record<string, string>, cwd: string) =>
  `${enter(cwd)} && ${REMOTE_PATH} exec env ${Object.entries(env).map(([k, v]) => quote(`${k}=${v}`)).join(" ")} claude ${args.map(quote).join(" ")}`;

/** Copies a transcript from stdin into claude's projects folder on the host when missing or smaller. */
export function uploadCommand(sessionId: string, cwd: string, localBytes: number): string {
  const projects = `"\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$(pwd -P | sed 's/[^a-zA-Z0-9]/-/g')"`;
  return `${enter(cwd)} && P=${projects} && mkdir -p "$P" && F="$P"/${quote(`${sessionId}.jsonl`)} && if [ ! -f "$F" ] || [ $(wc -c < "$F") -lt ${Math.max(0, Math.floor(localBytes))} ]; then cat > "$F.tmp" && mv "$F.tmp" "$F"; else cat >/dev/null; fi`;
}

/** Asynchronously uploads a local transcript to the host before starting or attaching to claude. */
export async function uploadTranscript(
  sshBase: string[], sessionId: string, cwd: string, file: string, signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  try {
    const size = statSync(file).size;
    const proc = Bun.spawn([...sshBase, uploadCommand(sessionId, cwd, size)], {
      stdin: Bun.file(file), stdout: "ignore", stderr: "inherit", windowsHide: true,
    });
    const abort = () => { try { proc.kill(); } catch {} };
    signal?.addEventListener("abort", abort, { once: true });
    await proc.exited.catch(() => {});
    signal?.removeEventListener("abort", abort);
  } catch {}
}

/** Runs claude on the host with these arguments, for `cc-remote --cli`. */
export function runRemote(host: string, args: string[], cwd: string): Promise<number> {
  const tty = process.stdin.isTTY && process.stdout.isTTY ? "-t" : "-T";
  return Bun.spawn([...rsh(), tty, host, remoteCommand(args, {}, cwd)], { stdio: ["inherit", "inherit", "inherit"] }).exited;
}

/** A flag's value, written either as `--flag value` or as `--flag=value`, the SDK's usual form. */
export function argument(args: string[], ...names: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (names.includes(a)) return args[i + 1];
    const eq = a.indexOf("=");
    if (eq > 0 && names.includes(a.slice(0, eq))) return a.slice(eq + 1);
  }
  return undefined;
}
export const daemonEnabled = () => Bun.env.CC_REMOTE_DAEMON !== "off";
export type HostProbe = { root?: boolean; sandbox?: boolean; version?: string; claude?: string; ms: number };

type CacheEntry = { result: HostProbe; until: number };
const probeCache = new Map<string, CacheEntry>();
const cachePath = () => join(Bun.env.CC_REMOTE_CACHE_DIR ?? join(home, ".cache", "cc-remote"), "probe.json");
const readCache = (file: string): Record<string, CacheEntry> => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } };
const editCache = (file: string, fn: (data: Record<string, CacheEntry>) => void) => {
  try {
    const data = readCache(file);
    fn(data);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(data));
  } catch {}
};

export function invalidateProbeCache(host?: string): void {
  const file = cachePath();
  for (const k of [...probeCache.keys()]) if (!host || k.startsWith(`${file}\0${host}\0`)) probeCache.delete(k);
  editCache(file, (data) => { for (const k of Object.keys(data)) if (!host || k.startsWith(`${host}\0`)) delete data[k]; });
}

/** Probes remote uid, `IS_SANDBOX`, and `cc-remoted` version (reading its wrapper header first), optionally plus `claude --version`. */
export async function probeHost(host: string, fresh = false, timeoutMs = 4000, withClaude = false): Promise<HostProbe> {
  const checkDaemon = daemonEnabled(), file = cachePath();
  const diskKey = `${host}\0${Bun.env.CC_REMOTE_SSH ?? ""}\0${checkDaemon ? "1" : "0"}`, memKey = `${file}\0${diskKey}`;
  if (!fresh && !withClaude) {
    const mem = probeCache.get(memKey);
    const hit = mem && Date.now() < mem.until ? mem : readCache(file)[diskKey];
    if (hit && Date.now() < hit.until) { probeCache.set(memKey, hit); return hit.result; }
  }

  const daemonCmd = checkDaemon
    ? `w="$HOME/.local/bin/cc-remoted"; h=""; [ -x "$w" ] && { IFS= read -r _; IFS= read -r h; } < "$w"; case "$h" in "# cc-remoted "*" protocol="*) h=\${h#"# cc-remoted "}; d="\${h% protocol=*} (protocol \${h##* protocol=})" ;; *) d=$(${REMOTE_PATH} cc-remoted version 2>/dev/null || true) ;; esac; `
    : `d=""; `;
  const cmd = `${daemonCmd}printf '%s\\t%s\\t%s\\n' "$(id -u)" "\${IS_SANDBOX:-}" "$d"${withClaude ? `; ${REMOTE_PATH} claude --version` : ""}`;

  const start = Date.now();
  let res: HostProbe = { ms: 0 }, claude: string | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const proc = Bun.spawn([...rsh(), "-T", host, cmd], { stdout: "pipe", stderr: withClaude ? "inherit" : "ignore", stdin: "ignore" });
    const out = await Promise.race([
      Promise.all([proc.exited, new Response(proc.stdout).text()]).catch(() => null),
      new Promise<null>((r) => { timer = setTimeout(() => { try { proc.kill(); } catch {} r(null); }, timeoutMs); }),
    ]);
    if (out?.[0] === 0) {
      const [first = "", ...rest] = out[1].split("\n");
      const [uid, sb, ...ver] = first.split("\t");
      if (ver.length && /^\d+$/.test(uid!)) {
        const version = checkDaemon ? ver.join("\t").trim() || undefined : undefined;
        res = { root: uid === "0", sandbox: sb === "1", ...(version ? { version } : {}), ms: 0 };
        if (withClaude) claude = rest.join("\n").trim() || undefined;
      }
    }
  } catch {} finally { clearTimeout(timer); }
  res.ms = Date.now() - start;

  const entry = { result: res, until: Date.now() + ((checkDaemon ? Boolean(res.version) : res.root !== undefined) ? 5 * 60_000 : 60_000) };
  probeCache.set(memKey, entry);
  if (res.root !== undefined) editCache(file, (data) => {
    const now = Date.now();
    for (const k of Object.keys(data)) if (data[k]!.until <= now) delete data[k];
    data[diskKey] = entry;
  });
  return claude ? { ...res, claude } : res;
}

const VERSION_TTL = 60 * 60_000;

/** What the host's `claude --version` prints, cached for an hour: Orca asks before every chat. Undefined when claude can't run there. */
export async function hostVersion(host: string): Promise<string | undefined> {
  const file = cachePath(), key = `${host}\0${Bun.env.CC_REMOTE_SSH ?? ""}\0claude`;
  const hit = readCache(file)[key];
  if (hit?.result.claude && Date.now() < hit.until) return hit.result.claude;
  const proc = Bun.spawn([...rsh(), "-T", host, `${REMOTE_PATH} claude --version`], { stdout: "pipe", stderr: "inherit", stdin: "ignore", windowsHide: true });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const claude = out.trim();
  if (code !== 0 || !claude) return undefined;
  editCache(file, (data) => { data[key] = { result: { claude, ms: 0 }, until: Date.now() + VERSION_TTL }; });
  return claude;
}

/**
 * Copies the plugins the host doesn't have yet under `~/.cc-remote/plugins/`, by names that change with
 * their files (see args.ts), so a copy already there is current. One check, then one ssh per missing one.
 */
export async function uploadPlugins(host: string, uploads: Upload[]): Promise<void> {
  if (!uploads.length) return;
  const base = [...rsh(), "-T", host];
  const check = Bun.spawn([...base, `cd && for p in ${uploads.map((u) => quote(u.remote)).join(" ")}; do [ -e "$p" ] || printf '%s\\n' "$p"; done`], { stdout: "pipe", stderr: "inherit", stdin: "ignore", windowsHide: true });
  const [listed, code] = await Promise.all([new Response(check.stdout).text(), check.exited]);
  if (code !== 0) return void console.error("cc-remote: could not check the plugins on the host");
  const missing = new Set(listed.split("\n").filter(Boolean));
  await Promise.all(uploads.filter((u) => missing.has(u.remote)).map(async (u) => {
    const dir = statSync(u.local).isDirectory(), target = quote(u.remote), tmp = `${target}.tmp.$$`;
    const unpack = dir ? `mkdir ${tmp} && tar -xf - -C ${tmp}` : `cat > ${tmp}`;
    const tar = dir ? Bun.spawn(["tar", ...(process.platform === "darwin" ? ["--no-xattrs"] : []), "-cf", "-", "-C", u.local, "."], { stdout: "pipe", stderr: "inherit", env: { ...process.env, COPYFILE_DISABLE: "1" }, windowsHide: true }) : undefined;
    const up = Bun.spawn([...base, `cd && mkdir -p .cc-remote/plugins && rm -rf ${tmp} && ${unpack} && { [ -e ${target} ] && rm -rf ${tmp} || mv ${tmp} ${target}; } || { rm -rf ${tmp}; exit 1; }`], {
      stdin: tar ? tar.stdout : Bun.file(u.local), stdout: "ignore", stderr: "inherit", windowsHide: true,
    });
    if ((await up.exited) !== 0 || (tar && (await tar.exited) !== 0)) console.error(`cc-remote: could not copy the plugin ${u.local} to the host`);
  }));
}

/** Spawns claude on the remote host over ssh (via daemon channel or direct ssh). */
export function spawner(host: string, cwd: string, env: Record<string, string>, useDaemon = false, uploadedResume?: string, stash?: ToolStash, layer?: (toClaude: (line: string) => void) => Layer) {
  return (options: SpawnOptions): SpawnedProcess => {
    const added = Object.fromEntries(Object.entries(options.env).filter(
      (e): e is [string, string] => e[1] !== undefined && process.env[e[0]] !== e[1] && e[0] !== "CLAUDE_CONFIG_DIR",
    ));
    const base = [...rsh(), "-T", host];
    const resume = argument(options.args, "--resume", "-r");
    const transcript = resume && resume !== uploadedResume && !options.signal?.aborted ? localTranscript(resume, cwd) : undefined;
    if (transcript && resume) {
      try { Bun.spawnSync([...base, uploadCommand(resume, cwd, statSync(transcript).size)], { stdin: Bun.file(transcript), stdout: "ignore", stderr: "inherit" }); } catch {}
    }
    const mergedEnv = { ...added, ...env }, session = { cwd, hostDir: hostDir(cwd), mode: argument(options.args, "--permission-mode") ?? "default" };
    if (useDaemon) {
      return proxy(channel({
        ssh: base, spawn: { argv: ["claude", ...options.args], cwd: hostDir(cwd), env: mergedEnv },
        signal: options.signal, onReject: () => invalidateProbeCache(host),
      }), session, stash, layer);
    }
    const child = spawn(base[0]!, [...base.slice(1), remoteCommand(options.args, mergedEnv, cwd)], { stdio: ["pipe", "pipe", "pipe"], signal: options.signal, windowsHide: true });
    child.stderr!.on("data", (chunk) => process.stderr.write(chunk));
    return proxy(child, session, stash, layer);
  };
}
