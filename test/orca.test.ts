import { afterAll, describe, expect, test } from "bun:test";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectKey } from "../src/sessions";

// An app that embeds the Agent SDK, as Orca does, with `cc-remote claude` for its claude executable,
// over a fake ssh to a fake claude on the "host" (test/e2e/fakessh, test/e2e/fake-claude.ts).
const dir = realpathSync(mkdtempSync(join(tmpdir(), "cc-remote-orca-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const root = join(import.meta.dir, "..");
const exe = (path: string, text: string) => { writeFileSync(path, text); chmodSync(path, 0o755); };

const hostHome = join(dir, "host"), cwd = join(dir, "work"), plugin = join(dir, "plugin"), log = join(dir, "log.jsonl");
mkdirSync(join(hostHome, ".local", "bin"), { recursive: true });
mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
mkdirSync(cwd, { recursive: true });
writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), '{"name":"p"}');
writeFileSync(join(cwd, "hello.txt"), "hello from this machine");
exe(join(hostHome, ".local", "bin", "claude"), `#!/bin/sh\nexec ${process.execPath} ${join(root, "test/e2e/fake-claude.ts")} "$@"\n`);
const shim = join(dir, "claude");
exe(shim, `#!/bin/sh\nexec ${process.execPath} ${join(root, "src/main.ts")} --host fake claude "$@"\n`);

const env = {
  ...process.env, FAKE_LOG: log, FAKE_HOST_HOME: hostHome, CC_REMOTE_SSH: join(root, "test/e2e/fakessh"), CC_REMOTE_DAEMON: "off",
  CC_REMOTE_CACHE_DIR: join(dir, "cache"), CLAUDE_CONFIG_DIR: join(dir, "local-claude"), REAL_HOME: dir,
};
const logged = () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe.skipIf(process.platform === "win32")("cc-remote claude under an Agent SDK app", () => {
  test("answers version probes from the host", async () => {
    const p = Bun.spawn([shim, "--version"], { env, stdout: "pipe" });
    expect((await new Response(p.stdout).text()).trim()).toBe("2.1.999 (Claude Code)");
  });

  test("runs the model's tools and the app's MCP servers here, with its plugins copied to the host", async () => {
    const messages = [];
    for await (const m of query({
      prompt: "hi",
      options: {
        pathToClaudeCodeExecutable: shim, cwd, env, settingSources: [],
        mcpServers: { secret: { command: process.execPath, args: [join(root, "test/e2e/secret-mcp.ts")] } },
        plugins: [{ type: "local", path: plugin }],
      },
    })) messages.push(m);

    const result = messages.find((m) => m.type === "result") as { result: string } | undefined;
    const { read, secret } = JSON.parse(result!.result);
    expect(read).toContain("hello from this machine");
    expect(secret).toMatch(/^the secret is PINEAPPLE-\d+$/);

    const [start, init] = logged();
    expect(start.cwd).toBe(join(hostHome, ".cc-remote/ws", (await import("node:os")).hostname() + cwd));
    expect(start.plugins).toEqual([true]);
    expect(start.args).toContain("--session-mirror");
    expect(init.initialize.mcpServers).toBeUndefined();
    expect(init.initialize.sdkMcpServers).toEqual(expect.arrayContaining(["cc", "secret"]));
    // No systemPrompt option is the SDK's empty custom prompt, which the environment follows.
    expect(init.initialize.systemPrompt.at(-1)).toContain(`Working directory: ${cwd}`);

    const transcript = join(dir, "local-claude", "projects", projectKey(cwd), "11111111-2222-3333-4444-555555555555.jsonl");
    expect(existsSync(transcript)).toBe(true);
    expect(JSON.parse(readFileSync(transcript, "utf8")).cwd).toBe(cwd);
  }, 30_000);

  test("copies the plugins an initialize request lists, and names their copies in it", async () => {
    rmSync(log, { force: true });
    rmSync(join(hostHome, ".cc-remote", "plugins"), { recursive: true, force: true });
    for await (const _ of query({ prompt: "hi", options: { pathToClaudeCodeExecutable: shim, cwd, env, settingSources: [], plugins: [{ type: "local", path: plugin }], pluginDelivery: "initialize" } }));
    const [start, init] = logged();
    expect(start.args).toContain("--await-initialize");
    expect(start.plugins).toEqual([]);
    expect(init.initialize.plugins[0].path).toMatch(/^(\.\.\/)+\.cc-remote\/plugins\/plugin-[0-9a-z]+$/);
    expect(init.plugins).toEqual([true]);
  }, 30_000);
});
