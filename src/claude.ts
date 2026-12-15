import type { SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { resolve } from "node:path";
import { hostLaunch, hostPluginList } from "./args";
import { bridgeAll } from "./bridge";
import { sdkHost } from "./control";
import { type Initialize, initializeApplied, readInitialize } from "./initialize";
import { localMcpServers } from "./mcp";
import { environment } from "./prompt";
import { argument, daemonEnabled, hostVersion, probeHost, remoteCommand, rsh, runRemote, spawner, uploadPlugins } from "./ssh";
import { localTools, type ToolStash } from "./tools";

const only = (argv: string[], ...flags: string[]) => argv.length === 1 && flags.includes(argv[0]!);

/**
 * The environment claude gets from the SDK that started it, which ssh would drop: its own variables
 * and Claude Code's settings. Never the login or the provider, which belong to the host, and never
 * CLAUDE_CONFIG_DIR, which names a folder on this machine.
 */
export function forwardedEnv(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(
    (e): e is [string, string] => e[1] !== undefined && /^CLAUDE_(CODE|AGENT_SDK)_/.test(e[0]) && !/_(TOKEN|KEY|SECRET|PASSWORD)(_|$)|^CLAUDE_CODE_USE_/.test(e[0]),
  ));
}

/**
 * cc-remote as the `claude` executable itself, for an app that embeds the Claude Agent SDK and lets the
 * user pick the executable, such as Orca. That SDK starts this with claude's own arguments and speaks
 * stream-json to it; cc-remote starts claude on the host instead and sits on the stream, as the proxy
 * does under claude-agent-acp, and also plays the SDK's part for the local tools.
 */
export async function claudeCompat(host: string, argv: string[]): Promise<void> {
  const cwd = process.cwd();
  if (only(argv, "--version", "-v")) {
    // From the cache: Orca asks before every chat.
    const version = await hostVersion(host);
    if (version) await new Promise((written) => process.stdout.write(`${version}\n`, written));
    process.exit(version ? 0 : 1);
  }
  if (only(argv, "--help", "-h")) process.exit(await runRemote(host, argv, cwd));
  for (const k of ["log", "info", "warn", "debug"] as const) console[k] = console.error;

  const stream = argument(argv, "--input-format") === "stream-json";
  if (!stream && !argv.includes("-p") && !argv.includes("--print")) {
    // claude's own subcommands, such as `auth status`, are about the host's claude: run them there.
    if (argv[0] && !argv[0].startsWith("-")) process.exit(await runRemote(host, argv, cwd));
    console.error(
      "cc-remote: `cc-remote claude` stands in for claude under an app that embeds the Claude Agent SDK, such as Orca. " +
        "An interactive claude would work on the host's folder, not this machine's. Use an ACP client here, " +
        "or `cc-remote --cli` to run claude on the host itself.",
    );
    process.exit(1);
  }

  // With the SDK's `*Delivery: 'initialize'`, plugins, MCP servers and directories are in its first request: read it first.
  let listed: ReturnType<typeof hostPluginList> | undefined;
  const [init, probe] = await Promise.all([
    stream && argv.includes("--await-initialize")
      ? readInitialize(process.stdin, (list) => (listed = hostPluginList(list, cwd)).plugins)
      : (undefined as Initialize | undefined),
    probeHost(host),
  ]);
  const plan = hostLaunch(argv, cwd, stream, Boolean(probe.root && !probe.sandbox));
  plan.uploads.push(...(listed?.uploads ?? []));
  plan.addDirs.push(...(init?.additionalDirectories ?? []).map((d) => resolve(cwd, d)));
  const env = forwardedEnv(process.env);
  await uploadPlugins(host, plan.uploads);

  if (!stream) {
    // A one-off `-p`, such as a title: no SDK on the other end, so no local tools either.
    const child = Bun.spawn([...rsh(), "-T", host, remoteCommand(plan.args, env, cwd)], { stdio: ["inherit", "inherit", "inherit"], windowsHide: true });
    process.exit(await child.exited);
  }

  const [prompt, local] = await Promise.all([environment(cwd, plan.addDirs), plan.strictMcpConfig ? {} : localMcpServers(cwd)]);
  const closing = new AbortController(), stash: ToolStash = new Map();
  process.on("exit", () => closing.abort());
  // The command line's servers, and the initialize request's, win over the local config's, as the ACP client's do.
  const servers = { ...bridgeAll({ ...local, ...plan.mcpServers, ...init?.mcpServers }, cwd, closing.signal), cc: localTools(cwd, stash) };
  // What claude never saw of the initialize request to answer for.
  const applied = {
    ...(listed?.leftOut ? { plugins_applied: false } : {}),
    ...(init?.mcpServers ? { mcp_servers_applied: true } : {}),
    ...(init?.additionalDirectories ? { additional_directories_applied: true } : {}),
  };
  const patch = init?.id && Object.keys(applied).length ? initializeApplied(init.id, applied) : undefined;
  const useDaemon = daemonEnabled() && Boolean(probe.version);

  const child = spawner(host, cwd, { ...env, CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" }, useDaemon, undefined, stash, (toClaude) => {
    const layer = sdkHost(servers, prompt, toClaude);
    return patch ? { inbound: layer.inbound, outbound: (line) => { const out = layer.outbound(line); return out === null ? null : patch(out); } } : layer;
  })({ command: "claude", args: plan.args, cwd, env: {}, signal: closing.signal } as SpawnOptions);

  const input = init?.input ?? process.stdin;
  input.pipe(child.stdin);
  // claude sees the end of its input over ssh; over the daemon's channel it is told to stop.
  if (useDaemon) input.on("end", () => child.kill("SIGTERM"));
  child.stdout.pipe(process.stdout);

  let ended = false, code: number | undefined;
  const done = () => { if (ended && code !== undefined) process.stdout.write("", () => process.exit(code)); };
  child.stdout.on("end", () => { ended = true; done(); });
  child.on("exit", (status: number | null, signal: NodeJS.Signals | null) => { code = status ?? (signal ? 1 : 0); done(); });
  child.on("error", (e: Error) => { console.error(`cc-remote: ${e.message}`); process.exit(1); });
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => child.kill("SIGTERM"));
}
