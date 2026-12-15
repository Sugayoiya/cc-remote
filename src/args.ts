import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { PREFIX, READS, REMOVED } from "./names";
import { hostDir } from "./ssh";

/** A local plugin (a directory or a .zip) and where its copy goes on the host, relative to the host's home. */
export type Upload = { local: string; remote: string };

/** Flags that take several values; as in claude's parser, the values run up to the next flag. */
const VARIADIC = new Set(["--add-dir", "--mcp-config", "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools"]);
/** Flags that take a JSON value or the path of a file holding it. The host can't read the file. */
const JSON_OR_FILE = new Set(["--settings", "--agents"]);
/** Flags that name a file whose text is the value. The host gets the text. */
const TEXT_FILE: Record<string, string> = { "--system-prompt-file": "--system-prompt", "--append-system-prompt-file": "--append-system-prompt" };
const PLUGIN_FLAGS = new Set(["--plugin-dir", "--plugin-dir-no-mcp"]);
const ROOT_BYPASS = new Set(["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions"]);

/** How a claude command line from a local SDK becomes one for claude on the host. */
export type HostLaunch = {
  args: string[];
  /** Local plugins the host gets a copy of first. */
  uploads: Upload[];
  /** `--add-dir` directories: local, so the host doesn't get them; the prompt names them. */
  addDirs: string[];
  /** The servers of `--mcp-config`: local, so they are bridged instead of started on the host. */
  mcpServers: Record<string, McpServerConfig>;
  strictMcpConfig: boolean;
  /** The permission mode claude starts in. */
  mode: string;
};

/** A name for a plugin's copy that changes whenever its files do, so a copy already on the host is current. */
function fingerprint(path: string): string {
  const info = statSync(path);
  const files = info.isDirectory()
    ? readdirSync(path, { recursive: true, encoding: "utf8" }).sort().map((f) => {
        const s = statSync(join(path, f));
        return `${f}:${s.size}:${s.mtimeMs}`;
      })
    : [`:${info.size}:${info.mtimeMs}`];
  const ext = info.isDirectory() ? "" : extname(path);
  return `${basename(path, ext).replace(/[^\w.-]/g, "_")}-${Bun.hash(`${path}\n${files.join("\n")}`).toString(36)}${ext}`;
}

/**
 * A local plugin as the host gets it: copied to `~/.cc-remote/plugins/` first, and named from claude's
 * folder there. Undefined, with a note, when it isn't readable here or has no path (an empty one would
 * be the project's folder).
 */
function hostPlugin(value: string, cwd: string): { path: string; upload: Upload } | undefined {
  if (!value) return void console.error("cc-remote: leaving out a plugin with an empty path");
  const local = resolve(cwd, value);
  try {
    const remote = `.cc-remote/plugins/${fingerprint(local)}`;
    return { path: `${"../".repeat(hostDir(cwd).split("/").filter(Boolean).length)}${remote}`, upload: { local, remote } };
  } catch {
    return void console.error(`cc-remote: leaving out the plugin ${local}, which is not readable here`);
  }
}

/**
 * The plugins an SDK lists in its initialize request (pluginDelivery: 'initialize') as the host gets
 * them: copied up and named by their path there. One that can't be copied is left out, and counted.
 */
export function hostPluginList(plugins: unknown, cwd: string): { plugins: unknown[]; uploads: Upload[]; leftOut: number } {
  const out = { plugins: [] as unknown[], uploads: [] as Upload[], leftOut: 0 };
  for (const p of Array.isArray(plugins) ? plugins : []) {
    if (p?.type !== "local") { out.plugins.push(p); continue; }
    const plugin = hostPlugin(typeof p.path === "string" ? p.path : "", cwd);
    if (!plugin) { out.leftOut++; continue; }
    out.plugins.push({ ...p, path: plugin.path });
    out.uploads.push(plugin.upload);
  }
  return out;
}

const isJson = (value: string) => /^\s*[{[]/.test(value);
/** A file's text in place of its path, when it's readable here; else the value as it was. */
const inline = (value: string, cwd: string) => { try { return readFileSync(resolve(cwd, value), "utf8"); } catch { return value; } };

/**
 * Rewrites the command line a local SDK gives `claude` for the claude on the host. Paths on this
 * machine don't exist there: plugins are copied up, settings files are inlined, extra directories and
 * MCP configs stay here. With `stream` (an SDK on the other end), the local tools come in as the `cc`
 * server, so the built-ins they replace are turned off and the transcript is mirrored back; without it
 * (a one-off `-p`), the host's tools are only turned off. With `noBypass` (root on a host that isn't a
 * sandbox, where claude refuses it), bypassPermissions becomes the default mode.
 */
export function hostLaunch(argv: string[], cwd: string, stream: boolean, noBypass = false): HostLaunch {
  const out: string[] = [];
  const launch: HostLaunch = { args: out, uploads: [], addDirs: [], mcpServers: {}, strictMcpConfig: false, mode: "default" };
  const allowed: string[] = [], disallowed: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    const values = (): string[] => {
      if (eq > 0) return [a.slice(eq + 1)];
      const taken: string[] = [];
      if (VARIADIC.has(flag)) while (i + 1 < argv.length && !argv[i + 1]!.startsWith("-")) taken.push(argv[++i]!);
      else if (i + 1 < argv.length) taken.push(argv[++i]!);
      return taken;
    };

    if (flag === "--add-dir") launch.addDirs.push(...values().map((d) => resolve(cwd, d)));
    else if (flag === "--allowedTools" || flag === "--allowed-tools") allowed.push(...values().flatMap((v) => v.split(",")));
    else if (flag === "--disallowedTools" || flag === "--disallowed-tools") disallowed.push(...values().flatMap((v) => v.split(",")));
    else if (flag === "--mcp-config") {
      for (const value of values()) {
        try {
          Object.assign(launch.mcpServers, JSON.parse(isJson(value) ? value : readFileSync(resolve(cwd, value), "utf8")).mcpServers);
        } catch (e) {
          console.error(`cc-remote: ignoring the MCP config ${value.slice(0, 80)}: ${(e as Error).message}`);
        }
      }
    } else if (PLUGIN_FLAGS.has(flag)) {
      const plugin = hostPlugin(values()[0] ?? "", cwd);
      if (plugin) { out.push(`${flag}=${plugin.path}`); launch.uploads.push(plugin.upload); }
    } else if (JSON_OR_FILE.has(flag)) {
      const [value = ""] = values();
      out.push(`${flag}=${isJson(value) ? value : inline(value, cwd)}`);
    } else if (TEXT_FILE[flag]) {
      const [value = ""] = values();
      const text = inline(value, cwd);
      out.push(text === value ? `${flag}=${value}` : `${TEXT_FILE[flag]}=${text}`);
    } else if (flag === "--permission-mode") {
      const [value = "default"] = values();
      launch.mode = noBypass && value === "bypassPermissions" ? "default" : value;
      out.push(`--permission-mode=${launch.mode}`);
    } else if (noBypass && ROOT_BYPASS.has(flag)) {
      continue;
    } else {
      if (flag === "--strict-mcp-config") launch.strictMcpConfig = true;
      // claude's older spelling of bypassPermissions.
      if (flag === "--dangerously-skip-permissions") launch.mode = "bypassPermissions";
      out.push(a);
    }
  }

  // One occurrence each, ours added to the caller's, so nothing depends on how repeats combine.
  if (stream) allowed.push(...READS.map((t) => PREFIX + t));
  if (allowed.length) out.push(`--allowedTools=${allowed.join(",")}`);
  out.push(`--disallowedTools=${[...disallowed, ...REMOVED].join(",")}`);
  if (stream && !out.includes("--session-mirror")) out.push("--session-mirror");
  return launch;
}
