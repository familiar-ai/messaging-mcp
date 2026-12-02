import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { isObject, parseJson, type Client, type ToolResult, type Verdict } from "./messages";

type Tools = {
  list(): object[];
  call(name: string, args: Record<string, unknown>, client: Client): Promise<ToolResult> | undefined;
};

const MAX_LINE = 1 << 20;
const idOf = (request: Record<string, unknown>) => (typeof request.id === "string" || typeof request.id === "number" ? request.id : null);

async function dispatch(request: Record<string, unknown>, tools: Tools, version: string, client: Client): Promise<object | undefined> {
  const id = idOf(request);
  const params = isObject(request.params) ? request.params : {};
  const reply = (result: object) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") return fail(-32600, "Invalid Request");
  if (!("id" in request)) return undefined;
  switch (request.method) {
    case "initialize":
      return reply({
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "messaging-mcp", version },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: tools.list() });
    case "tools/call": {
      const result = tools.call(String(params.name), isObject(params.arguments) ? params.arguments : {}, client);
      return result ? reply(await result) : fail(-32602, "Unknown tool");
    }
    default:
      return fail(-32601, "Method not found");
  }
}

/** No input can end the process: every frame gets an answer, an error, or a closed connection. */
export async function listen(path: string, tools: Tools, version: string): Promise<Server> {
  if (existsSync(path)) {
    const live = await new Promise<boolean>((resolve) => {
      const conn = createConnection(path, () => (conn.end(), resolve(true)));
      conn.on("error", () => resolve(false));
    });
    if (live) throw new Error(`another messaging-mcp already serves ${path}`);
    unlinkSync(path);
  }
  const server = createServer((conn) => {
    const answer = (response: object | undefined) => response && !conn.destroyed && conn.write(`${JSON.stringify(response)}\n`);
    let buffered = "";
    // Server request IDs live in their own namespace (JSON-RPC: one per sender), and are random so an answer to a prompt from before a restart matches nothing.
    const pending = new Map<string, (verdict: Verdict) => void>();
    const elicit = (message: string, timeoutMs: number, signal?: AbortSignal) =>
      new Promise<Verdict>((resolve) => {
        if (conn.destroyed) return resolve("error");
        if (signal?.aborted) return resolve("cancel");
        const id = `server-${crypto.randomUUID()}`;
        const done = (verdict: Verdict) => (clearTimeout(timer), signal?.removeEventListener("abort", onAbort), pending.delete(id), resolve(verdict));
        const close = (reason: string, verdict: Verdict) => {
          answer({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason } });
          done(verdict);
        };
        const onAbort = () => close("The tool call was cancelled.", "cancel");
        const timer = setTimeout(() => close("No approval within the time limit.", "timeout"), timeoutMs);
        pending.set(id, done);
        signal?.addEventListener("abort", onAbort, { once: true });
        answer({ jsonrpc: "2.0", id, method: "elicitation/create", params: { message, requestedSchema: { type: "object", properties: {} } } });
      });
    const client: Client = {};
    const calls = new Map<string, AbortController>();
    conn.setEncoding("utf8");
    conn.on("error", () => {});
    conn.on("close", () => {
      for (const done of pending.values()) done("error");
      // A client that left cannot see the result, so an approval still open for it must not send.
      for (const call of calls.values()) call.abort();
    });
    conn.on("data", (chunk: string) => {
      buffered += chunk;
      for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
        const line = buffered.slice(0, end).trim();
        buffered = buffered.slice(end + 1);
        if (line.length > MAX_LINE) return conn.destroy();
        if (!line) continue;
        let request: unknown;
        try {
          request = JSON.parse(line);
        } catch {
          answer({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
          continue;
        }
        if (!isObject(request)) {
          answer({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
          continue;
        }
        if (!("method" in request) && "id" in request && ("result" in request || "error" in request)) {
          // A reply to elicitation/create. Anything but a well-formed action is an error, which denies.
          const action = isObject(request.result) ? request.result.action : undefined;
          pending.get(String(request.id))?.(action === "accept" || action === "decline" || action === "cancel" ? action : "error");
          continue;
        }
        if (request.method === "notifications/cancelled") {
          const params = isObject(request.params) ? request.params : {};
          calls.get(JSON.stringify(params.requestId))?.abort();
          continue;
        }
        if (request.method === "initialize") {
          const params = isObject(request.params) ? request.params : {};
          client.elicit = isObject(params.capabilities) && isObject(params.capabilities.elicitation) ? elicit : undefined;
        }
        const key = JSON.stringify(idOf(request));
        const call = request.method === "tools/call" && "id" in request && !calls.has(key) ? new AbortController() : undefined;
        if (call) calls.set(key, call);
        dispatch(request, tools, version, call ? { ...client, signal: call.signal } : client)
          .finally(() => call && calls.delete(key))
          .catch(() => {
            console.error("messaging-mcp: a request failed");
            return { jsonrpc: "2.0", id: idOf(request), error: { code: -32603, message: "Internal error" } };
          })
          .then(answer);
      }
      if (buffered.length > MAX_LINE) conn.destroy();
    });
  });
  const previous = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, resolve));
  } finally {
    process.umask(previous);
  }
  chmodSync(path, 0o600);
  return server;
}

let nextId = 1;
export function request(path: string, method: string, params: object = {}, timeoutMs = 10_000): Promise<any> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const conn = createConnection(path, () => conn.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`));
    const timer = setTimeout(() => (conn.destroy(), reject(new Error(`${method} timed out`))), timeoutMs);
    let buffered = "";
    conn.setEncoding("utf8");
    conn.on("data", (chunk: string) => {
      buffered += chunk;
      const end = buffered.indexOf("\n");
      if (end < 0) return;
      clearTimeout(timer);
      conn.end();
      const response = JSON.parse(buffered.slice(0, end));
      response.error ? reject(new Error(response.error.message)) : resolve(response.result);
    });
    conn.on("error", (error) => (clearTimeout(timer), reject(error)));
  });
}

const disconnected = "service_disconnected: the call may have completed, so do not assume it failed. Check the result before you retry.";

/** Synthetic id for a replayed initialize after reconnect, so its reply is dropped. */
const REPLAY_ID = "messaging-mcp-replay";

/** Stdio-to-socket JSON-RPC bridge. Replays initialize on reconnect to restore per-connection capabilities. Only JSON-RPC goes to stdout. */
export function bridge(path: string, startHint: string) {
  const inflight = new Set<string>();
  let handshake: string[] = [];
  let conn: Socket | undefined;
  let queue = Promise.resolve();
  const fail = (id: unknown, message: string) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } })}\n`);

  const open = () =>
    new Promise<Socket | undefined>((resolve) => {
      const socket = createConnection(path);
      const timer = setTimeout(() => (socket.destroy(), resolve(undefined)), 2_000);
      socket.on("error", () => (clearTimeout(timer), resolve(undefined)));
      socket.once("connect", () => (clearTimeout(timer), resolve(socket)));
      let buffered = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        buffered += chunk;
        if (buffered.length > 16 * MAX_LINE) return socket.destroy();
        for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
          const line = buffered.slice(0, end);
          buffered = buffered.slice(end + 1);
          const message = parse(line);
          const isResponse = message !== undefined && !("method" in message) && message.id !== undefined;
          if (isResponse && message.id === REPLAY_ID) continue;
          if (isResponse) inflight.delete(JSON.stringify(message.id));
          process.stdout.write(`${line}\n`);
        }
      });
      socket.on("close", () => {
        if (conn !== socket) return;
        conn = undefined;
        for (const id of inflight) fail(JSON.parse(id), disconnected);
        inflight.clear();
        console.error("messaging-mcp mcp: the service closed the connection");
      });
    });

  async function forward(line: string) {
    const message = parse(line);
    if (!message) {
      console.error("messaging-mcp mcp: skipped a line that is not a JSON object");
      return;
    }
    const key = JSON.stringify(message.id);
    const isRequest = typeof message.method === "string" && message.id !== undefined;
    if (!conn) {
      conn = await open();
      if (conn && message.method !== "initialize") for (const frame of handshake) conn.write(`${frame}\n`);
    }
    if (!conn) {
      if (isRequest) fail(message.id, `service_unavailable: the messaging-mcp service is not running on ${path}. ${startHint}`);
      return;
    }
    if (isRequest) inflight.add(key);
    if (message.method === "initialize") {
      handshake = [JSON.stringify({ ...message, id: REPLAY_ID })];
      // A service that accepts but never answers must not hold up the client's start.
      const target = conn;
      setTimeout(() => {
        if (!inflight.delete(key)) return;
        fail(message.id, `service_initialize_timeout: ${path} did not answer within 5 s`);
        target.destroy();
      }, 5_000).unref();
    } else if (message.method === "notifications/initialized") handshake.push(line);
    conn.write(`${line}\n`);
  }

  let buffered = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffered += chunk;
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      if (line.trim()) queue = queue.then(() => forward(line)).catch(() => console.error("messaging-mcp mcp: a line could not be forwarded"));
    }
  });
  process.stdin.on("end", () => void queue.then(() => process.exit(0)));
}

function parse(line: string) {
  const value = parseJson(line);
  return isObject(value) ? value : undefined;
}
