import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { PassThrough, type Readable } from "node:stream";

/**
 * The SDK's `*Delivery: 'initialize'` options: claude starts with --await-initialize, and plugins, MCP
 * servers and extra directories come in the first initialize request on stdin instead of as flags.
 * All of them name things on this machine, so `cc-remote claude` reads that first line before claude
 * starts: plugins get copied up and renamed to their host paths, MCP servers and directories come out
 * of it, to be bridged and named in the prompt here, as their flags would be.
 */
export type Initialize = {
  /** The stdin to pass on: the first line, rewritten if it was such a request, then the rest. */
  input: Readable;
  /** The request's id, when it was rewritten. */
  id?: string;
  /** The MCP servers the request named, which it goes on without. */
  mcpServers?: Record<string, McpServerConfig>;
  /** The additional directories the request named, which it goes on without. */
  additionalDirectories?: string[];
};

type Taken = Omit<Initialize, "input"> & { line: Buffer };

/** An initialize request, rewritten, when the line is one that lists something to take care of. */
function initializeRequest(line: Buffer, plugins: (list: unknown) => unknown[]): Taken | undefined {
  const text = line.toString("utf8");
  if (!text.includes('"initialize"')) return undefined;
  let m;
  try { m = JSON.parse(text); } catch { return undefined; }
  const req = m?.type === "control_request" && m.request?.subtype === "initialize" ? m.request : undefined;
  if (!req || !["plugins", "mcpServers", "additionalDirectories"].some((k) => Object.hasOwn(req, k))) return undefined;
  const taken: Omit<Taken, "line"> = { id: typeof m.request_id === "string" ? m.request_id : undefined };
  if (Object.hasOwn(req, "plugins")) req.plugins = plugins(req.plugins);
  if (Object.hasOwn(req, "mcpServers")) {
    const servers = req.mcpServers;
    taken.mcpServers = servers && typeof servers === "object" && !Array.isArray(servers) ? servers : {};
    delete req.mcpServers;
  }
  if (Object.hasOwn(req, "additionalDirectories")) {
    taken.additionalDirectories = Array.isArray(req.additionalDirectories) ? req.additionalDirectories.filter((d: unknown) => typeof d === "string") : [];
    delete req.additionalDirectories;
  }
  return { ...taken, line: Buffer.from(`${JSON.stringify(m)}\n`) };
}

/**
 * Reads the SDK's stdin up to the end of its first line, which `plugins` gives the request's plugin
 * list to rewrite when it is an initialize request. Only that line: claude waits for it as well, and
 * whatever else comes first starts the session as it is.
 */
export function readInitialize(input: Readable, plugins: (list: unknown) => unknown[]): Promise<Initialize> {
  return new Promise((done) => {
    let read: Buffer[] = [];
    const finish = (taken?: Taken, ended = false) => {
      input.off("data", onData).off("end", onEnd).off("error", onEnd);
      input.pause();
      const out = new PassThrough();
      for (const b of read) out.write(b);
      if (ended) out.end();
      else input.pipe(out);
      const { line: _, ...rest } = taken ?? {};
      done({ input: out, ...rest });
    };
    const onData = (chunk: Buffer) => {
      const nl = chunk.indexOf(10);
      if (nl < 0) return void read.push(chunk);
      const line = Buffer.concat([...read, chunk.subarray(0, nl + 1)]);
      const taken = initializeRequest(line, plugins);
      read = [taken?.line ?? line, chunk.subarray(nl + 1)];
      finish(taken);
    };
    const onEnd = () => finish(undefined, true);
    input.on("data", onData).once("end", onEnd).once("error", onEnd);
  });
}

/**
 * claude's answer to the initialize request `id`, with `fields` set in it: what cc-remote took care of
 * and claude never saw to report, such as MCP servers bridged here (`mcp_servers_applied: true`) or a
 * plugin that couldn't be copied up (`plugins_applied: false`). The SDK ends a session whose answer
 * leaves out `mcp_servers_applied` for servers it sent, taking claude for one too old to read them.
 */
export function initializeApplied(id: string, fields: Record<string, boolean>): (line: string) => string {
  let waiting = true;
  return (line) => {
    if (!waiting || !line.includes('"control_response"') || !line.includes(JSON.stringify(id))) return line;
    const m = JSON.parse(line);
    if (m.type !== "control_response" || m.response?.request_id !== id) return line;
    waiting = false;
    if (m.response.subtype === "success") m.response.response = { ...m.response.response, ...fields };
    return JSON.stringify(m);
  };
}
