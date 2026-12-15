import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { z } from "zod";
import { hostLaunch, hostPluginList } from "../src/args";
import { forwardedEnv } from "../src/claude";
import { initialize, sdkHost } from "../src/control";
import { initializeApplied, readInitialize } from "../src/initialize";
import { REMOVED } from "../src/names";
import { mirrorKey, projectsDir } from "../src/sessions";
import { argument, hostDir } from "../src/ssh";

const dir = mkdtempSync(join(tmpdir(), "cc-remote-claude-"));
const configDir = process.env.CLAUDE_CONFIG_DIR;
beforeAll(() => { process.env.CLAUDE_CONFIG_DIR = join(dir, "claude"); });
afterAll(() => {
  if (configDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = configDir;
  rmSync(dir, { recursive: true, force: true });
});
const cwd = join(dir, "work");
mkdirSync(cwd, { recursive: true });
const toHome = "../".repeat(hostDir(cwd).split("/").filter(Boolean).length);

describe("argument", () => {
  test("reads both `--flag value` and the SDK's `--flag=value`", () => {
    expect(argument(["--resume", "s1"], "--resume")).toBe("s1");
    expect(argument(["--resume=s2"], "--resume", "-r")).toBe("s2");
    expect(argument(["-r", "s3"], "--resume", "-r")).toBe("s3");
    expect(argument(["--resumed=x"], "--resume")).toBeUndefined();
  });
});

describe("hostLaunch", () => {
  const plugin = join(dir, "my plugin");
  mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
  writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), "{}");
  writeFileSync(join(cwd, "settings.json"), '{"model":"x"}');
  writeFileSync(join(cwd, "append.md"), "be brief");
  writeFileSync(join(cwd, "mcp.json"), JSON.stringify({ mcpServers: { file: { command: "f" } } }));

  test("keeps local paths off the host's command line", () => {
    const plan = hostLaunch([
      "--output-format", "stream-json", "--input-format", "stream-json", "--permission-mode=acceptEdits",
      `--plugin-dir=${plugin}`, "--add-dir", "../other", "--mcp-config", "mcp.json", '{"mcpServers":{"inline":{"type":"http","url":"https://x"}}}',
      "--settings", "settings.json", "--append-system-prompt-file=append.md", "--allowedTools=WebFetch", "--disallowedTools", "Task",
    ], cwd, true);
    const remote = plan.uploads[0]!.remote;
    expect(remote).toMatch(/^\.cc-remote\/plugins\/my_plugin-[0-9a-z]+$/);
    expect(plan.uploads).toEqual([{ local: plugin, remote }]);
    expect(plan.args).toEqual([
      "--output-format", "stream-json", "--input-format", "stream-json", "--permission-mode=acceptEdits",
      `--plugin-dir=${toHome}${remote}`, '--settings={"model":"x"}', "--append-system-prompt=be brief",
      "--allowedTools=WebFetch,mcp__cc__Read,mcp__cc__Glob,mcp__cc__Grep", `--disallowedTools=Task,${REMOVED.join(",")}`, "--session-mirror",
    ]);
    expect(plan.addDirs).toEqual([join(dir, "other")]);
    expect(Object.keys(plan.mcpServers)).toEqual(["file", "inline"]);
    expect(plan.mode).toBe("acceptEdits");
  });

  test("a one-off -p only turns the host's tools off", () => {
    expect(hostLaunch(["-p", "title this"], cwd, false).args).toEqual(["-p", "title this", `--disallowedTools=${REMOVED.join(",")}`]);
  });

  test("leaves bypassPermissions out where the host's claude refuses it", () => {
    const plan = hostLaunch(["--permission-mode", "bypassPermissions", "--allow-dangerously-skip-permissions"], cwd, true, true);
    expect(plan.mode).toBe("default");
    expect(plan.args.slice(0, 2)).toEqual(["--permission-mode=default", expect.stringMatching(/^--allowedTools=/)]);
  });

  test("names listed plugins by their copies, and counts those it can't copy", () => {
    const listed = hostPluginList([{ type: "local", path: plugin }, { type: "local", path: join(dir, "missing") }, { type: "local", path: "" }, { type: "other" }], cwd);
    expect(listed.leftOut).toBe(2);
    expect(listed.plugins).toEqual([{ type: "local", path: `${toHome}${listed.uploads[0]!.remote}` }, { type: "other" }]);
  });
});

describe("readInitialize", () => {
  const read = async (lines: string[]) => {
    const input = new PassThrough();
    const pending = readInitialize(input, (list) => (list as unknown[]).map((p) => ({ ...(p as object), path: "copied" })));
    input.end(lines.map((l) => `${l}\n`).join(""));
    const init = await pending;
    return { init, text: await new Response(init.input as unknown as ReadableStream).text() };
  };

  test("takes MCP servers and directories out of the first initialize request, and renames its plugins", async () => {
    const request = { type: "control_request", request_id: "i1", request: { subtype: "initialize", plugins: [{ type: "local", path: "/p" }], mcpServers: { s: { command: "x" } }, additionalDirectories: ["/d"], hooks: {} } };
    const { init, text } = await read([JSON.stringify(request), '{"type":"user"}']);
    expect(init.id).toBe("i1");
    expect(init.mcpServers).toEqual({ s: { command: "x" } });
    expect(init.additionalDirectories).toEqual(["/d"]);
    const [first, second] = text.trim().split("\n").map((l) => JSON.parse(l));
    expect(first.request).toEqual({ subtype: "initialize", plugins: [{ type: "local", path: "copied" }], hooks: {} });
    expect(second).toEqual({ type: "user" });
  });

  test("passes any other first line on as it is", async () => {
    const { init, text } = await read(['{"type":"control_request","request_id":"i1","request":{"subtype":"initialize","hooks":{}}}', "x"]);
    expect(init.id).toBeUndefined();
    expect(text).toBe('{"type":"control_request","request_id":"i1","request":{"subtype":"initialize","hooks":{}}}\nx\n');
  });

  test("answers for claude what it never saw, in the first answer only", () => {
    const patch = initializeApplied("i1", { mcp_servers_applied: true });
    const answer = JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "i1", response: { models: [] } } });
    expect(JSON.parse(patch(answer)).response.response).toEqual({ models: [], mcp_servers_applied: true });
    expect(patch(answer)).toBe(answer);
  });
});

describe("initialize", () => {
  const served = { cc: { instance: { connect: async () => {} }, timeout: 5 }, other: { instance: { connect: async () => {} } } };

  test("adds the served servers, the tool aliases, wider hooks and the environment to claude's preset", () => {
    const out = initialize({ subtype: "initialize", sdkMcpServers: ["app"], hooks: { PreToolUse: [{ matcher: "Edit", hookCallbackIds: ["h"] }] }, appendSystemPrompt: "app's" }, served, "ENV");
    expect(out.sdkMcpServers).toEqual(["app", "cc", "other"]);
    expect(out.sdkMcpServerConfigs).toEqual({ cc: { timeout: 5 } });
    expect(out.toolAliases.Read).toBe("mcp__cc__Read");
    expect(out.hooks.PreToolUse[0].matcher).toBe("Edit|mcp__cc__Edit");
    expect(out).toMatchObject({ excludeDynamicSections: true, appendSystemPrompt: "app's\n\nENV" });
  });

  test("appends the environment to a custom prompt", () => {
    expect(initialize({ systemPrompt: ["mine"] }, {}, "ENV").systemPrompt).toEqual(["mine", "ENV"]);
  });
});

describe("sdkHost", () => {
  const setup = () => {
    const echo = createSdkMcpServer({ name: "echo", tools: [tool("say", "says it", { text: z.string() }, async ({ text }) => ({ content: [{ type: "text", text }] }))] });
    const sent: any[] = [];
    const layer = sdkHost({ echo: echo as any }, "ENV", (line) => sent.push(JSON.parse(line)));
    return { sent, layer };
  };
  const mcp = (id: string, server: string, message: object) => JSON.stringify({ type: "control_request", request_id: id, request: { subtype: "mcp_message", server_name: server, message } });

  test("answers claude's messages for its own servers once they're declared, and passes the app's on", async () => {
    const { sent, layer } = setup();
    const init = JSON.parse(layer.inbound(JSON.stringify({ type: "control_request", request_id: "i", request: { subtype: "initialize", sdkMcpServers: ["app"] } }))!);
    expect(init.request.sdkMcpServers).toEqual(["app", "echo"]);
    const app = mcp("r0", "app", { jsonrpc: "2.0", id: 0, method: "tools/list" });
    expect(layer.outbound(app)).toBe(app);
    expect(layer.outbound(mcp("r1", "echo", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }))).toBeNull();
    expect(layer.outbound(mcp("r2", "echo", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "say", arguments: { text: "hi" } } }))).toBeNull();
    await Bun.sleep(50);
    const reply = sent.find((m) => m.response?.request_id === "r2");
    expect(reply.response.response.mcp_response.result.content).toEqual([{ type: "text", text: "hi" }]);
  });

  test("writes transcript mirror frames locally instead of passing them on", () => {
    const { layer } = setup();
    const filePath = join(projectsDir(), "-cc-remote-test", "s1.jsonl");
    expect(layer.outbound(JSON.stringify({ type: "transcript_mirror", filePath, entries: [{ type: "user", uuid: "u" }] }))).toBeNull();
    expect(filePath.startsWith(dir)).toBe(true);
    expect(readFileSync(filePath, "utf8")).toBe('{"type":"user","uuid":"u"}\n');
  });
});

describe("mirrorKey", () => {
  test("reads sessions and subagent transcripts under the projects folder", () => {
    expect(mirrorKey(join(projectsDir(), "p", "s.jsonl"))).toEqual({ projectKey: "p", sessionId: "s" });
    expect(mirrorKey(join(projectsDir(), "p", "s", "subagents", "a.jsonl"))).toEqual({ projectKey: "p", sessionId: "s", subpath: "subagents/a" });
    expect(mirrorKey(join(dir, "s.jsonl"))).toBeUndefined();
  });
});

describe("forwardedEnv", () => {
  test("passes Claude Code's settings, never logins or providers", () => {
    expect(forwardedEnv({ CLAUDE_CODE_ENTRYPOINT: "sdk-ts", CLAUDE_CODE_OAUTH_TOKEN: "t", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CONFIG_DIR: "/x", PATH: "/bin" }))
      .toEqual({ CLAUDE_CODE_ENTRYPOINT: "sdk-ts" });
  });
});
