// Stands in for claude on the host in tests: answers the SDK's stream-json just enough, calls the
// local tools and a bridged MCP server through the control channel, mirrors a transcript entry, and
// logs what it was started with and asked to $FAKE_LOG.
import { appendFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

if (process.argv[2] === "--version") { console.log("2.1.999 (Claude Code)"); process.exit(0); }
const log = (entry: object) => appendFileSync(process.env.FAKE_LOG!, `${JSON.stringify(entry)}\n`);
const send = (m: object) => process.stdout.write(`${JSON.stringify(m)}\n`);
const args = process.argv.slice(2);
const plugins = args.filter((a) => a.startsWith("--plugin-dir=")).map((a) => a.slice(13));
log({ args, cwd: process.cwd(), plugins: plugins.map((p) => existsSync(join(resolve(p), ".claude-plugin", "plugin.json"))) });

const waiting = new Map<string, (m: any) => void>();
let next = 0;
const ask = (server_name: string, message: object) => new Promise<any>((done) => {
  const request_id = `fake-${++next}`;
  waiting.set(request_id, done);
  send({ type: "control_request", request_id, request: { subtype: "mcp_message", server_name, message } });
});
const call = async (server: string, name: string, args: object) => {
  await ask(server, { jsonrpc: "2.0", id: ++next, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } } });
  const r = await ask(server, { jsonrpc: "2.0", id: ++next, method: "tools/call", params: { name, arguments: args } });
  return r.response?.mcp_response?.result?.content?.[0]?.text;
};

const session = "11111111-2222-3333-4444-555555555555";
async function turn() {
  send({ type: "system", subtype: "init", session_id: session, cwd: process.cwd(), tools: [], mcp_servers: [], model: "fake", permissionMode: "default", apiKeySource: "none", slash_commands: [], output_style: "default", skills: [], plugins: [], uuid: crypto.randomUUID() });
  const read = await call("cc", "Read", { file_path: "hello.txt" });
  const secret = await call("secret", "get_secret", {});
  const projects = join(process.env.HOME!, ".claude", "projects", process.cwd().replace(/[^a-zA-Z0-9]/g, "-"));
  send({ type: "transcript_mirror", filePath: join(projects, `${session}.jsonl`), entries: [{ type: "user", uuid: "e1", sessionId: session, cwd: process.cwd() }] });
  send({ type: "result", subtype: "success", is_error: false, result: JSON.stringify({ read, secret }), session_id: session, duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, modelUsage: {}, permission_denials: [], uuid: crypto.randomUUID() });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "control_response") return waiting.get(m.response.request_id)?.(m.response);
  if (m.type === "control_request" && m.request.subtype === "initialize") {
    log({ initialize: m.request, plugins: (m.request.plugins ?? []).map((p: { path: string }) => existsSync(join(resolve(p.path), ".claude-plugin", "plugin.json"))) });
    send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { commands: [], agents: [], models: [], output_style: "default", available_output_styles: [], account: {} } } });
    return;
  }
  if (m.type === "user") void turn();
});
