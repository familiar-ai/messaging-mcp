// Starts the real service on a temp MESSAGING_MCP_HOME with fake imsg, wacli, signal-cli and osascript, then drives it over its socket.
// The fixture lines copy the JSON shapes of imsg 0.21.0 and wacli 0.26.0. Run: bun test/e2e.ts
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { request } from "../mcp";

const root = join(import.meta.dir, "..");
const fake = join(import.meta.dir, "fake-bin");
const dir = mkdtempSync(join(tmpdir(), "gm-"));
const mmHome = join(dir, "messaging-mcp");
const socket = join(mmHome, "messages.sock");
const allowlistPath = join(mmHome, "allowlist.json");
const log = join(dir, "sends.log");
const modeFile = join(dir, "mode");
const env = {
  ...process.env,
  HOME: dir,
  MESSAGING_MCP_HOME: mmHome,
  MESSAGING_MCP_IMSG: join(fake, "imsg"),
  MESSAGING_MCP_WACLI: join(fake, "wacli"),
  MESSAGING_MCP_SIGNAL_CLI: join(fake, "signal-cli"),
  MESSAGING_MCP_OSASCRIPT: join(fake, "osascript"),
  MESSAGING_MCP_CHAT_DB: join(dir, "chat.db"),
  MESSAGING_MCP_SEND_TIMEOUT_MS: "1500",
  MESSAGING_MCP_READ_TIMEOUT_MS: "1000",
  MESSAGING_MCP_APPROVAL_TIMEOUT_MS: "1500",
  MESSAGING_MCP_SYNC_INTERVAL_MS: "200",
  FAKE_APPROVAL_LOG: join(dir, "approvals.log"),
  FAKE_DATA: join(dir, "data.json"),
  FAKE_LOG: log,
  FAKE_MODE: modeFile,
};

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const chat = (id: number, identifier: string, service: string, group: boolean, name: string) => ({
  id, name, identifier, service, last_message_at: ago(5), guid: `${service};${group ? "+" : "-"};${identifier}`,
  display_name: name, is_group: group, participants: [identifier], unread_count: 1,
});
const im = (chatId: number, sender: string, text: string, is_from_me = false) => ({
  id: Math.floor(Math.random() * 1e6), chat_id: chatId, guid: crypto.randomUUID(), sender, is_from_me, text, created_at: ago(5),
  attachments: [], reactions: [], chat_identifier: sender, chat_guid: `iMessage;-;${sender}`, chat_name: sender,
  participants: [sender], is_group: false, ...(is_from_me ? {} : { is_read: false }),
});
const wa = (ChatJID: string, SenderJID: string, ChatName: string, Text: string) => ({
  ChatJID, ChatName, MsgID: crypto.randomUUID(), SenderJID, SenderName: ChatName, Timestamp: ago(4).replace(/\.\d+Z$/, "Z"),
  FromMe: false, Text, DisplayText: Text, IsForwarded: false, ForwardingScore: 0, ReactionToID: "", ReactionEmoji: "",
  MediaType: "", MediaCaption: "", Filename: "", MimeType: "", DirectPath: "", LocalPath: "", DownloadedAt: "0001-01-01T00:00:00Z",
  Starred: false, StarredAt: "0001-01-01T00:00:00Z", Edited: false, Revoked: false, DeletedForMe: false, DeliveredTo: 0, ReadBy: 0, Snippet: "",
});
const MUM = "+14155551212";
const { is_group: _, ...noGroupFlag } = chat(6, "+14155559999", "iMessage", false, "x");
const { Revoked: __, ...noRevoked } = wa("14155551212@s.whatsapp.net", "14155551212@s.whatsapp.net", "Mum", "WA-MALFORMED-TEXT");
writeFileSync(
  env.FAKE_DATA,
  JSON.stringify({
    imsg: {
      chats: [
        chat(1, MUM, "iMessage", false, MUM),
        chat(2, "+447700900123", "iMessage", false, "Stranger Name"),
        chat(3, "chat900", "iMessage", true, "Family Group"),
        chat(4, MUM, "SMS", false, MUM),
        { ...chat(5, "+14155550000", "iMessage", false, "x"), last_message_at: ago(600) },
        noGroupFlag,
        chat(7, "chat777", "iMessage", false, "Odd Chat"),
      ],
      history: {
        "1": [im(1, MUM, "MUM-IMESSAGE"), im(1, MUM, "MY-OWN-REPLY", true), "oops RAW-LINE-TEXT"],
        "2": [im(2, "+447700900123", "STRANGER-TEXT")],
        "3": [im(3, MUM, "GROUP-TEXT")],
        "4": [im(4, MUM, "SMS-TEXT")],
        "5": [im(5, "+14155550000", "OLD-TEXT")],
        "6": [im(6, "+14155559999", "NOGROUPFLAG-TEXT")],
        "7": [im(7, MUM, "NOT-A-HANDLE-TEXT")],
      },
    },
    wacli: [
      wa("14155551212@s.whatsapp.net", "14155551212@s.whatsapp.net", "Mum WA", "MUM-WHATSAPP"),
      wa("120363000000000000@g.us", "14155551212@s.whatsapp.net", "WA Family", "WA-GROUP-TEXT"),
      wa("447700900123@s.whatsapp.net", "447700900123@s.whatsapp.net", "WA Stranger", "WA-STRANGER"),
      wa("14155551212@s.whatsapp.net", "98765432101234@lid", "Mum WA", "MUM-WA-LID-SENDER"),
      wa("98765432101234@lid", "98765432101234@lid", "Mum LID", "MUM-WA-LID-CHAT"),
      wa("55555555555555@lid", "55555555555555@lid", "Unmapped", "WA-UNMAPPED-LID"),
      noRevoked,
    ],
    wacliLid: { "98765432101234@lid": "14155551212@s.whatsapp.net" },
  }),
);
new Database(env.MESSAGING_MCP_CHAT_DB, { create: true }).close();
/** Holds only bun, so a test can set a PATH without the host's CLIs. */
const bunDir = join(dir, "bun-bin");
mkdirSync(bunDir);
symlinkSync(process.execPath, join(bunDir, "bun"));
mkdirSync(join(mmHome, "wacli"), { recursive: true, mode: 0o700 });

let passed = 0;
async function check(name: string, body: () => unknown) {
  await body();
  passed++;
  console.log(`ok ${passed} - ${name}`);
}

const cliIn = (envIn: Record<string, string | undefined>, ...args: string[]) => Bun.spawnSync([process.execPath, join(root, "cli.ts"), ...args], { env: envIn, stdin: "ignore" });
const cli = (...args: string[]) => cliIn(env, ...args);
const linesOf = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);
const sends = (path = log) => linesOf(path).map((line) => JSON.parse(line) as string[]);
const setMode = (mode: string) => writeFileSync(modeFile, mode);
const call = (name: string, args: object) => request(socket, "tools/call", { name, arguments: args }, 20_000);
const send = (job_id: string, contact_id: string, text = `text for ${job_id}`) => call("messages_send", { job_id, contact_id, text });
async function untilSends(count: number) {
  for (const deadline = Date.now() + 5_000; sends().length < count; await Bun.sleep(20)) assert.ok(Date.now() < deadline, "send never reached the CLI");
}
const refusal = async (result: Promise<any>, refused: string) => {
  const { isError, structuredContent } = await result;
  assert.equal(isError, true);
  assert.equal(structuredContent.refused, refused);
  assert.equal(structuredContent.delivery, "not_sent");
};

/** Writes raw frames on one connection and collects reply lines until it closes or goes quiet. */
function rawFrames(frames: string[]): Promise<{ lines: any[]; closed: boolean }> {
  return new Promise((resolve) => {
    const conn = createConnection(socket, () => {
      for (const frame of frames) conn.write(frame);
    });
    let buffered = "";
    let closed = false;
    conn.setEncoding("utf8");
    conn.on("data", (chunk: string) => (buffered += chunk));
    conn.on("end", () => (closed = true));
    conn.on("close", () => (closed = true));
    conn.on("error", () => (closed = true));
    setTimeout(() => {
      conn.destroy();
      resolve({ lines: buffered.split("\n").filter(Boolean).map((line) => JSON.parse(line)), closed });
    }, 500);
  });
}

const bridges: Bun.Subprocess[] = [];
/** Services started for other owners, killed at the end. */
const extra: Bun.Subprocess[] = [];
/** Runs `messaging-mcp mcp` the way a stdio MCP client does. Every stdout line must be JSON-RPC. */
function stdioClient(home = mmHome) {
  const proc = Bun.spawn(["bun", join(root, "cli.ts"), "mcp"], { env: { ...env, MESSAGING_MCP_HOME: home }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  bridges.push(proc);
  const lines: any[] = [];
  const client = { onElicit: (_params: any): object | undefined => undefined };
  void (async () => {
    let buffered = "";
    for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
      buffered += chunk;
      for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
        const line = JSON.parse(buffered.slice(0, end));
        lines.push(line);
        buffered = buffered.slice(end + 1);
        const result = line.method === "elicitation/create" ? client.onElicit(line.params) : undefined;
        if (result) proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: line.id, result })}\n`), proc.stdin.flush();
      }
    }
  })();
  let nextId = 0;
  const rpc = async (method: string, params: object = {}, id: string | number = ++nextId) => {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    proc.stdin.flush();
    for (const deadline = Date.now() + 20_000; Date.now() < deadline; await Bun.sleep(20)) {
      const reply = lines.find((line) => line.id === id && !("method" in line));
      if (reply) return assert.equal(reply.jsonrpc, "2.0"), reply;
    }
    throw new Error(`${method} got no reply through mcp`);
  };
  return { proc, rpc, lines, client };
}

async function start(envIn: Record<string, string | undefined> = env, at = socket) {
  const proc = Bun.spawn(["bun", join(root, "cli.ts"), "serve"], { env: envIn, stdio: ["ignore", "inherit", "inherit"] });
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await Bun.sleep(50)) {
    try {
      await request(at, "ping");
      return proc;
    } catch {}
  }
  throw new Error("service never answered ping");
}

let server!: Bun.Subprocess;
try {
  await check("setup writes the allowlist from flags and refuses a group", () => {
    const ok = cli("setup", "--contact", "imessage:+1 (415) 555-1212=Mum", "--contact", "imessage:Sam@iCloud.com=Sam",
      "--contact", "whatsapp:+14155551212=Mum", "--contact", "imessage:+14155550101=Ann", "--contact", "imessage:+14155550102=Bob",
      "--contact", "imessage:+14155550103=Cat", "--max-sends-per-hour", "50", "--recent-incoming", "on", "--service", "whatsapp=on");
    assert.equal(ok.exitCode, 0, ok.stderr.toString());
    const list = JSON.parse(readFileSync(allowlistPath, "utf8"));
    assert.deepEqual(list.contacts.map((c: { id: string }) => c.id).slice(0, 3),
      ["imessage:+14155551212", "imessage:sam@icloud.com", "whatsapp:14155551212@s.whatsapp.net"]);
    assert.equal(list.same_text_window_minutes, 10);
    assert.equal(cli("setup", "--contact", "whatsapp:120363000000000000@g.us=Family").exitCode, 1);
    const saved = readFileSync(allowlistPath, "utf8");
    const bare = cli("setup");
    assert.equal(bare.exitCode, 64, "setup with no flags and no terminal must not write an empty policy");
    assert.match(bare.stderr.toString(), /usage:/);
    assert.equal(readFileSync(allowlistPath, "utf8"), saved);
    assert.equal(statSync(allowlistPath).mode & 0o777, 0o600);
  });
  server = await start();

  await check("socket is 0600 in a 0700 directory", () => {
    assert.equal(statSync(socket).mode & 0o777, 0o600);
    assert.equal(statSync(mmHome).mode & 0o777, 0o700);
  });

  await check("initialize and tools/list match the contract", async () => {
    const init = await request(socket, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } });
    assert.equal(init.serverInfo.name, "messaging-mcp");
    assert.deepEqual(init.capabilities, { tools: {} });
    const { tools } = await request(socket, "tools/list");
    assert.deepEqual(tools.map((t: { name: string }) => t.name), ["messages_recent_incoming", "messages_send", "messages_contacts"]);
    const [recent, sendTool] = tools;
    assert.deepEqual(recent.inputSchema.properties.channel.enum, ["imessage", "whatsapp"]);
    assert.equal(recent.inputSchema.properties.since_minutes.maximum, 1440);
    assert.equal(recent.inputSchema.properties.limit.maximum, 50);
    assert.deepEqual(sendTool.inputSchema.required, ["job_id", "contact_id", "text"]);
    assert.equal(sendTool.inputSchema.properties.text.maxLength, 2000);
  });

  await check("null, a string, an array, bad JSON and an oversized line never stop the service", async () => {
    const { lines } = await rawFrames(["null\n", '"hello"\n', "[1,2]\n", "{bad json\n", '{"jsonrpc":"2.0","method":"ping"}\n', "5\n"]);
    assert.deepEqual(lines.map((line) => line.error?.code), [-32600, -32600, -32600, -32700, -32600]);
    const oversized = await rawFrames([`${"x".repeat(2 << 20)}\n`]);
    assert.equal(oversized.closed, true);
    const unterminated = await rawFrames(["y".repeat(2 << 20)]);
    assert.equal(unterminated.closed, true);
    assert.equal(server.exitCode, null);
    assert.deepEqual(await request(socket, "ping"), {});
  });

  await check("recent_incoming shows text and labels only for validated 1:1 allowlisted contacts", async () => {
    const result = await call("messages_recent_incoming", { since_minutes: 60 });
    const raw = JSON.stringify(result);
    for (const hidden of [
      "STRANGER-TEXT", "GROUP-TEXT", "SMS-TEXT", "WA-GROUP-TEXT", "WA-STRANGER", "MY-OWN-REPLY", "OLD-TEXT", "RAW-LINE-TEXT",
      "NOGROUPFLAG-TEXT", "NOT-A-HANDLE-TEXT", "WA-UNMAPPED-LID", "Mum LID", "Unmapped", "WA-MALFORMED-TEXT", "Stranger Name", "Family Group", "WA Family", "Odd Chat", "Mum WA",
    ])
      assert.ok(!raw.includes(hidden), `${hidden} must not appear`);
    const { items, errors } = result.structuredContent;
    assert.deepEqual(errors, [
      { source: "imessage", message: "2 messages were skipped because their format was not recognized." },
      { source: "whatsapp", message: "1 messages were skipped because their format was not recognized." },
    ]);
    const shown = items.filter((item: { text: string | null }) => item.text !== null);
    assert.deepEqual(
      shown.map((i: any) => [i.channel, i.contact_id, i.label, i.allowlisted, i.text]).sort(),
      [
        ["imessage", "imessage:+14155551212", "Mum", true, "MUM-IMESSAGE"],
        ["whatsapp", "whatsapp:14155551212@s.whatsapp.net", "Mum", true, "MUM-WA-LID-CHAT"],
        ["whatsapp", "whatsapp:14155551212@s.whatsapp.net", "Mum", true, "MUM-WA-LID-SENDER"],
        ["whatsapp", "whatsapp:14155551212@s.whatsapp.net", "Mum", true, "MUM-WHATSAPP"],
      ],
    );
    assert.equal(items.length, 11);
    for (const item of items) if (item.text === null) assert.deepEqual([item.allowlisted, item.label], [false, null]);
    assert.ok(items.some((i: any) => i.contact_id === "imessage:chat:3"));
  });

  await check("an empty WhatsApp window (messages: null) reads as no messages", async () => {
    const { structuredContent } = await call("messages_recent_incoming", { channel: "whatsapp", since_minutes: 1 });
    assert.deepEqual(structuredContent, { items: [], errors: [] });
  });

  await check("a hanging backend read returns a fixed error within the read timeout", async () => {
    setMode("hang-read");
    const started = Date.now();
    const { structuredContent } = await call("messages_recent_incoming", { channel: "imessage" });
    setMode("");
    assert.ok(Date.now() - started < 5_000);
    assert.deepEqual(structuredContent, { items: [], errors: [{ source: "imessage", message: "No answer within 1 s." }] });
  });

  await check("tool switches remove a tool from tools/list and make a call to it an unknown tool", async () => {
    const { structuredContent } = await call("messages_contacts", {});
    assert.deepEqual(structuredContent.contacts[0], { id: "imessage:+14155551212", label: "Mum", service: "imessage" });
    assert.equal(cli("setup", "--contacts-tool", "off", "--recent-incoming", "off").exitCode, 0);
    assert.deepEqual((await request(socket, "tools/list")).tools.map((t: { name: string }) => t.name), ["messages_send"]);
    for (const name of ["messages_contacts", "messages_recent_incoming"]) await assert.rejects(call(name, {}), /Unknown tool/);
    assert.equal(cli("setup", "--recent-incoming", "maybe").exitCode, 1);
    assert.equal(cli("setup", "--remove", "imessage:12345").exitCode, 1);
    assert.equal(cli("setup", "--contacts-tool", "on", "--recent-incoming", "on").exitCode, 0);
    assert.equal((await request(socket, "tools/list")).tools.length, 3);
  });

  await check("--help prints usage with no side effects and unknown flags exit 64", () => {
    const home = join(dir, "untouched");
    const run = (...args: string[]) => Bun.spawnSync(["bun", join(root, "cli.ts"), ...args], {
      // Bun 1.4.4 writes its transpiler cache under HOME. Turn it off so the check sees only what the CLI writes.
      env: { ...env, MESSAGING_MCP_HOME: home, HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, stdin: "ignore", timeout: 10_000,
    });
    for (const command of ["serve", "setup", "doctor", "mcp", "install-service", "resolve"]) {
      const help = run(command, "--help");
      assert.equal(help.exitCode, 0, command);
      assert.match(help.stdout.toString(), /usage:/);
      assert.equal(run(command, "-h").exitCode, 0, command);
    }
    for (const args of [["serve", "--bogus"], ["serve", "extra"], ["doctor", "--bogus"], ["mcp", "--bogus"], ["mcp", "extra"], ["setup", "--bogus"], ["install-service", "--bogus"], ["resolve", "--bogus", "x"]])
      assert.equal(run(...args).exitCode, 64, args.join(" "));
    assert.equal(existsSync(home), false);
  });

  let first: any;
  await check("one send succeeds, normalizes the contact and passes values as --flag=value", async () => {
    first = (await send("job_1", "imessage:+1 415-555-1212", "--help Running late")).structuredContent;
    assert.deepEqual(Object.keys(first).sort(), ["delivery", "duplicate", "effect_id", "summary"]);
    assert.deepEqual([first.duplicate, first.delivery], [false, "sent"]);
    assert.match(first.effect_id, /^msg\.[0-9a-f]{32}$/);
    assert.deepEqual(sends(), [["imsg", "send", "--to=+14155551212", "--text=--help Running late", "--service=imessage", "--json"]]);
  });

  await check("a duplicate job_id and contact returns duplicate: true and sends nothing", async () => {
    const again = (await send("job_1", "imessage:+14155551212", "different text")).structuredContent;
    assert.equal(again.effect_id, first.effect_id);
    assert.deepEqual([again.duplicate, again.delivery], [true, "sent"]);
    assert.equal(sends().length, 1);
  });

  await check("a contact outside the allowlist, a group and an option-like handle are refused", async () => {
    for (const contact of ["imessage:+447700900123", "whatsapp:120363000000000000@g.us", "imessage:chat:3", "imessage:-x@y.co"])
      await refusal(send("job_1", contact), "not_allowlisted");
    assert.equal(sends().length, 1);
  });

  await check("WhatsApp sends to the normalized JID", async () => {
    const result = (await send("job_1", "whatsapp:+1 415 555 1212", "hi on WhatsApp")).structuredContent;
    assert.equal(result.delivery, "sent");
    assert.deepEqual(sends()[1], [
      "wacli", `--store=${join(mmHome, "wacli")}`, "--json", "send", "text", "--to=14155551212@s.whatsapp.net",
      "--message=hi on WhatsApp", "--no-preview",
    ]);
  });

  await check("the rate limit refuses a new send but a retry at the limit still gets its first result", async () => {
    assert.equal(cli("setup", "--max-sends-per-hour", "2").exitCode, 0);
    await refusal(send("job_2", "imessage:+14155551212"), "rate_limited");
    assert.equal((await send("job_1", "imessage:+14155551212")).structuredContent.duplicate, true);
    assert.equal(cli("setup", "--max-sends-per-hour", "50").exitCode, 0);
    assert.equal(sends().length, 2);
  });

  await check("an invalid allowlist refuses sends and falls back to the default tools, so no text can show", async () => {
    const saved = readFileSync(allowlistPath, "utf8");
    writeFileSync(allowlistPath, "{ not json");
    await refusal(send("job_2", "imessage:+14155551212"), "allowlist_invalid");
    await assert.rejects(call("messages_recent_incoming", {}), /Unknown tool/);
    assert.equal((await call("messages_contacts", {})).isError, true);
    writeFileSync(allowlistPath, saved);
    assert.equal(sends().length, 2);
  });

  await check("a definite CLI failure reads not_sent and does not block the contact", async () => {
    setMode("not_started");
    const failed = (await send("job_3", "imessage:sam@icloud.com")).structuredContent;
    assert.deepEqual([failed.delivery, failed.summary], ["not_sent", "Not sent to Sam"]);
    setMode("");
    assert.equal((await send("job_4", "imessage:sam@icloud.com")).structuredContent.delivery, "sent");
    assert.equal(sends().length, 4);
  });

  await check("an uncertain CLI failure reads unknown", async () => {
    setMode("may_have_completed");
    const unsure = (await send("job_5", "imessage:+14155550103")).structuredContent;
    setMode("");
    assert.equal(unsure.delivery, "unknown");
    assert.equal(cli("resolve", unsure.effect_id, "not-sent").exitCode, 0);
    assert.equal(sends().length, 5);
  });

  await check("doctor passes against the running service in text and JSON", () => {
    const text = cli("doctor");
    assert.equal(text.exitCode, 0, text.stdout.toString());
    assert.match(text.stdout.toString(), /ok {3}service: messaging-mcp/);
    assert.ok(text.stdout.toString().endsWith("\nAll checks passed.\n"), text.stdout.toString());
    const json = cli("doctor", "--json");
    assert.equal(json.exitCode, 0, json.stdout.toString());
    const report = JSON.parse(json.stdout.toString());
    assert.equal(report.ok, true);
    assert.ok(report.checks.some((c: { name: string; ok: boolean }) => c.name === "service" && c.ok));
  });

  await check("a send timeout reads unknown, blocks the contact until resolved, and never reads not_sent", async () => {
    setMode("hang");
    const timedOut = (await send("job_t", "imessage:+14155550101")).structuredContent;
    setMode("");
    assert.equal(timedOut.delivery, "unknown");
    assert.equal(timedOut.condition?.type, "UnknownEffectState");
    assert.match(timedOut.condition.message, /Do not retry/);
    assert.match(timedOut.summary, /May have been sent/);
    await refusal(send("job_t2", "imessage:+14155550101"), "contact_unresolved");
    const doctor = cli("doctor");
    assert.equal(doctor.exitCode, 1);
    assert.ok(doctor.stdout.toString().includes(timedOut.effect_id));
    assert.equal(cli("resolve", timedOut.effect_id, "not-sent").exitCode, 0);
    assert.equal((await send("job_t2", "imessage:+14155550101")).structuredContent.delivery, "sent");
    assert.equal(sends().length, 7);
  });

  await check("two concurrent sends with the same key send once", async () => {
    setMode("hang");
    const firstCall = send("job_c", "imessage:+14155550102");
    await untilSends(8);
    const second = (await send("job_c", "imessage:+14155550102")).structuredContent;
    assert.deepEqual([second.duplicate, second.delivery], [true, "unknown"]);
    assert.equal(second.summary, "A send to Bob is in progress. Do not retry.");
    setMode("");
    assert.equal((await firstCall).structuredContent.delivery, "sent");
    assert.equal(sends().length, 8);
  });

  await check("two concurrent sends to one contact with different job_ids send once", async () => {
    setMode("hang");
    const firstCall = send("job_d1", "imessage:+14155550102");
    await untilSends(9);
    const loser = (await send("job_d2", "imessage:+14155550102")).structuredContent;
    assert.deepEqual([loser.refused, loser.message], ["contact_unresolved", "A send to Bob is in progress. Do not retry."]);
    setMode("");
    assert.equal((await firstCall).structuredContent.delivery, "sent");
    assert.equal(sends().length, 9);
  });

  await check("a send whose result cannot be written reads unknown and is never resent", async () => {
    setMode("hang");
    const pending = send("job_s", "imessage:+14155550103");
    await untilSends(10);
    const blocker = new Database(join(mmHome, "sends.sqlite"));
    blocker.run("BEGIN EXCLUSIVE");
    setMode("");
    const result = (await pending).structuredContent;
    blocker.run("ROLLBACK");
    blocker.close();
    assert.equal(result.delivery, "unknown");
    assert.equal((await send("job_s", "imessage:+14155550103")).structuredContent.delivery, "unknown");
    const blocked = (await send("job_s2", "imessage:+14155550103")).structuredContent;
    assert.equal(blocked.refused, "contact_unresolved");
    assert.ok(blocked.message.includes(result.effect_id), blocked.message);
    assert.ok(cli("doctor").stdout.toString().includes(result.effect_id));
    // Young and not marked unknown, so it may still be in flight: resolve waits until the send timeout has passed.
    assert.match(cli("resolve", result.effect_id, "not-sent").stderr.toString(), /still being sent/);
    const db = new Database(join(mmHome, "sends.sqlite"));
    db.run("UPDATE sends SET requested_at = ? WHERE effect_id = ?", [ago(1), result.effect_id]);
    db.close();
    assert.equal(cli("resolve", result.effect_id, "not-sent").exitCode, 0);
    assert.equal(sends().length, 10);
  });

  await check("kill -9 between requested and settle leaves UnknownEffectState and never resends", async () => {
    setMode("hang");
    void send("job_crash", "imessage:sam@icloud.com").catch(() => {});
    await untilSends(11);
    const db = new Database(join(mmHome, "sends.sqlite"), { readonly: true });
    assert.equal(db.query<{ status: string }, []>("SELECT status FROM sends WHERE job_id = 'job_crash'").get()?.status, "requested");
    db.close();
    server.kill("SIGKILL");
    await server.exited;
    setMode("");
    server = await start();
    const again = (await send("job_crash", "imessage:sam@icloud.com")).structuredContent;
    assert.equal(again.duplicate, true);
    assert.equal(again.delivery, "unknown");
    assert.equal(again.condition?.type, "UnknownEffectState");
    await Bun.sleep(300);
    assert.equal(sends().length, 11);
  });

  await check("a second serve leaves the live instance's in-flight row alone", async () => {
    setMode("hang");
    const pending = send("job_live", "imessage:+14155550102", "live one");
    await untilSends(12);
    const second = cli("serve");
    assert.equal(second.exitCode, 1);
    const db = new Database(join(mmHome, "sends.sqlite"), { readonly: true });
    const row = db.query<{ condition: string | null }, []>("SELECT condition FROM sends WHERE job_id = 'job_live'").get();
    db.close();
    assert.equal(row?.condition, null);
    setMode("");
    await pending;
  });

  await check("doctor shows a send in flight as in progress and resolve refuses it, so it never goes out twice", async () => {
    setMode("hang");
    const before = sends().length;
    const pending = send("job_f", "imessage:+14155550102", "resolve races this");
    await untilSends(before + 1);
    const doctor = cli("doctor").stdout.toString();
    const line = doctor.match(/ok {3}send in progress: (msg\.[0-9a-f]{32}) to imessage:\+14155550102/);
    assert.ok(line, doctor);
    const resolved = cli("resolve", line[1]!, "not-sent");
    assert.equal(resolved.exitCode, 1);
    assert.match(resolved.stderr.toString(), /still being sent/);
    await refusal(send("job_f2", "imessage:+14155550102", "resolve races this"), "contact_unresolved");
    setMode("");
    assert.equal((await pending).structuredContent.delivery, "sent");
    assert.equal(sends().length, before + 1);
  });

  await check("setup refuses open, or reading under open, without a terminal", async () => {
    const refused = cli("setup", "--send-policy", "open");
    assert.equal(refused.exitCode, 1);
    assert.match(refused.stderr.toString(), /needs you at a terminal/);
    const saved = readFileSync(allowlistPath, "utf8");
    assert.equal(JSON.parse(saved).send_policy, "allowlist");
    // Turning reading on under open needs the same confirmation as turning open on.
    const openQuiet = JSON.stringify({ ...JSON.parse(saved), send_policy: "open", tools: { contacts: true, recent_incoming: false } });
    writeFileSync(allowlistPath, openQuiet);
    const reading = cli("setup", "--recent-incoming", "on");
    assert.equal(reading.exitCode, 1);
    assert.match(reading.stderr.toString(), /needs you at a terminal/);
    assert.equal(readFileSync(allowlistPath, "utf8"), openQuiet);
    writeFileSync(allowlistPath, saved);
  });

  await check("mcp answers a clear error within 5 s when the service is not running", async () => {
    const { proc, rpc } = stdioClient(join(dir, "no-service"));
    const started = Date.now();
    const { error } = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } });
    assert.ok(Date.now() - started < 5_000);
    assert.equal(error.code, -32000);
    assert.match(error.message, /^service_unavailable: the messaging-mcp service is not running/);
    proc.stdin.end();
    assert.equal(await proc.exited, 0);
  });

  await check("mcp pipes initialize, tools/list, a read and a send, and survives a service restart", async () => {
    const { proc, rpc } = stdioClient();
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } });
    assert.equal(init.result.serverInfo.name, "messaging-mcp");
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const { result: list } = await rpc("tools/list");
    assert.deepEqual(list.tools.map((t: { name: string }) => t.name), ["messages_recent_incoming", "messages_send", "messages_contacts"]);
    const read = await rpc("tools/call", { name: "messages_recent_incoming", arguments: { channel: "imessage", since_minutes: 60 } });
    assert.ok(read.result.structuredContent.items.some((i: { text: string | null }) => i.text === "MUM-IMESSAGE"));
    const before = sends().length;
    const sent = await rpc("tools/call", { name: "messages_send", arguments: { job_id: "job_m1", contact_id: "imessage:+14155550101", text: "via mcp" } });
    assert.equal(sent.result.structuredContent.delivery, "sent");
    assert.equal(sends().length, before + 1);

    setMode("hang");
    const pending = rpc("tools/call", { name: "messages_send", arguments: { job_id: "job_m2", contact_id: "imessage:+14155550102", text: "in flight" } });
    await untilSends(before + 2);
    server.kill("SIGKILL");
    await server.exited;
    const { error } = await pending;
    assert.match(error.message, /^service_disconnected: the call may have completed/);
    setMode("");
    assert.match((await rpc("ping")).error.message, /^service_unavailable/);
    server = await start();
    assert.deepEqual((await rpc("ping")).result, {});
    const after = await rpc("tools/call", { name: "messages_send", arguments: { job_id: "job_m1", contact_id: "imessage:+14155550101", text: "via mcp" } });
    assert.equal(after.result.structuredContent.duplicate, true);
    proc.stdin.end();
    assert.equal(await proc.exited, 0);
  });

  await check("mcp passes elicitation both ways, keeps server and client ids apart, and replays initialize after a restart", async () => {
    // A configured approval_command wins over elicitation until setup clears it.
    assert.equal(cli("setup", "--send-policy", "approve", "--approval-command", JSON.stringify([join(fake, "approve"), "no"])).exitCode, 0);
    const { proc, rpc, lines, client } = stdioClient();
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: { elicitation: {} }, clientInfo: { name: "e2e", version: "0" } });
    assert.equal(init.result.serverInfo.name, "messaging-mcp");
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const to = "imessage:+447700900125";
    const sendVia = (job_id: string, text: string, id?: string) => rpc("tools/call", { name: "messages_send", arguments: { job_id, contact_id: to, text } }, id);
    const prompts = () => lines.filter((line) => line.method === "elicitation/create");
    const before = sends().length;

    client.onElicit = () => ({ action: "accept" });
    const commanded = (await sendVia("job_e0", "command decides")).result.structuredContent;
    assert.deepEqual([commanded.delivery, commanded.condition?.type, prompts().length], ["not_sent", "ApprovalDenied", 0]);
    assert.equal(cli("setup", "--approval-command", "[]").exitCode, 0);
    assert.equal("approval_command" in JSON.parse(readFileSync(allowlistPath, "utf8")), false);
    assert.equal((await sendVia("job_e1", "elicit accept")).result.structuredContent.delivery, "sent");
    assert.equal(prompts()[0].params.message, "Approve this iMessage message to imessage:+447700900125 (not in your contacts list)?\n> elicit accept");

    client.onElicit = () => ({ action: "decline" });
    const declined = (await sendVia("job_e2", "elicit decline")).result.structuredContent;
    assert.deepEqual([declined.delivery, declined.condition?.type], ["not_sent", "ApprovalDenied"]);
    assert.equal((await sendVia("job_e2", "elicit decline")).result.structuredContent.duplicate, true);
    assert.equal(prompts().length, 2);

    client.onElicit = () => undefined;
    const timedOut = (await sendVia("job_e3", "elicit timeout")).result.structuredContent;
    assert.deepEqual([timedOut.delivery, timedOut.condition?.type], ["not_sent", "ApprovalTimedOut"]);
    assert.ok(lines.some((line) => line.method === "notifications/cancelled" && line.params.requestId === prompts()[2].id));

    // A client request may use a server-style id. It must still fail cleanly.
    const pending = sendVia("job_e4", "elicit crash", "server-1");
    for (const deadline = Date.now() + 5_000; prompts().length < 4; await Bun.sleep(20)) assert.ok(Date.now() < deadline, "no prompt");
    server.kill("SIGKILL");
    await server.exited;
    assert.match((await pending).error.message, /^service_disconnected/);
    server = await start();

    // An answer to a prompt from before the restart must not approve a new prompt.
    const stale = sendVia("job_e4s", "elicit stale");
    for (const deadline = Date.now() + 5_000; prompts().length < 5; await Bun.sleep(20)) assert.ok(Date.now() < deadline, "no prompt");
    for (const old of prompts().slice(0, 4)) proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: old.id, result: { action: "accept" } })}\n`);
    assert.equal((await stale).result.structuredContent.delivery, "not_sent");

    client.onElicit = () => ({ action: "accept" });
    assert.equal((await sendVia("job_e5", "elicit after restart")).result.structuredContent.delivery, "sent");
    assert.equal(prompts().length, 6);
    assert.equal(lines.filter((line) => line.result?.serverInfo).length, 1, "the replayed initialize reply must not reach the client");
    // job_e4 was waiting for approval when the service died: nothing was sent and no row blocks the contact.
    assert.equal(sends().length, before + 2);
    assert.equal((await sendVia("job_e4", "elicit crash")).result.structuredContent.duplicate, false);

    // The client cancels a call that waits on approval: the prompt closes, the send is denied, and a late accept sends nothing.
    client.onElicit = () => undefined;
    const cancelled = sendVia("job_e6", "elicit cancelled", "call-e6");
    for (const deadline = Date.now() + 5_000; prompts().length < 8; await Bun.sleep(20)) assert.ok(Date.now() < deadline, "no prompt");
    const open = prompts()[7];
    const mark = lines.length;
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "call-e6" } })}\n`);
    for (const deadline = Date.now() + 1_000; !lines.slice(mark).some((l) => l.method === "notifications/cancelled" && l.params.requestId === open.id); await Bun.sleep(20))
      assert.ok(Date.now() < deadline, "the prompt was not closed");
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: open.id, result: { action: "accept" } })}\n`);
    const denied = (await cancelled).result.structuredContent;
    assert.deepEqual([denied.delivery, denied.condition?.type], ["not_sent", "ApprovalDenied"]);
    await Bun.sleep(100);
    assert.equal(sends().length, before + 3);
    assert.equal(cli("setup", "--send-policy", "allowlist").exitCode, 0);
    proc.stdin.end();
    assert.equal(await proc.exited, 0);
  });

  await check("SIGTERM removes the socket", async () => {
    server.kill("SIGTERM");
    await server.exited;
    assert.equal(existsSync(socket), false);
  });
  /** A second owner on its own MESSAGING_MCP_HOME. FAKE_CALLS records every fake CLI the service or doctor runs. */
  const owner = (name: string, extra: Record<string, string> = {}) => {
    const home = join(dir, name);
    const ownerEnv = { ...env, MESSAGING_MCP_HOME: home, FAKE_LOG: join(dir, `${name}.sends`), FAKE_CALLS: join(dir, `${name}.calls`), ...extra };
    mkdirSync(join(home, "wacli"), { recursive: true, mode: 0o700 });
    return { home, env: ownerEnv, socket: join(home, "messages.sock"), dir: home, calls: () => linesOf(ownerEnv.FAKE_CALLS) };
  };
  const doctorOf = (envIn: Record<string, string | undefined>) => {
    const run = cliIn(envIn, "doctor");
    return { code: run.exitCode, out: run.stdout.toString() };
  };

  await check("Signal only: setup guides linking, doctor needs a link, sends go over stdin, and imsg and wacli never run", async () => {
    const o = owner("signal-only");
    const setup = cliIn(o.env, "setup", "--service", "imessage=off", "--service", "whatsapp=off", "--service", "signal=on", "--recent-incoming", "on", "--contact", "signal:+14155551212=Mum");
    assert.equal(setup.exitCode, 0, setup.stderr.toString());
    const signalData = join(o.dir, "signal");
    assert.ok(!/Full Disk Access|Automation/.test(setup.stdout.toString()));
    assert.deepEqual(JSON.parse(readFileSync(join(o.dir, "allowlist.json"), "utf8")).services, { imessage: false, whatsapp: false, signal: true });
    const proc = await start(o.env, o.socket);
    extra.push(proc);
    const unlinked = doctorOf(o.env);
    assert.equal(unlinked.code, 1);
    assert.match(unlinked.out, /FAIL signal: not linked\n {5}fix: bun cli.ts setup --signal/);
    // No qrencode on this PATH: setup prints the link URI and how to get a QR code, then waits for the link.
    const link = cliIn({ ...o.env, PATH: `${bunDir}:/usr/bin:/bin` }, "setup", "--signal");
    assert.equal(link.exitCode, 0, link.stderr.toString());
    assert.match(link.stdout.toString(), /a phone cannot scan[^]*brew install qrencode[^]*sgnl:\/\/linkdevice\?uuid=FAKE[^]*Linked as \+15550001111/);
    assert.equal(statSync(signalData).mode & 0o777, 0o700);
    const linked = doctorOf(o.env);
    assert.equal(linked.code, 0, linked.out);
    assert.match(linked.out, /ok {3}signal: linked as \+15550001111/);
    assert.ok(!/imsg|full disk|automation|grants|whatsapp/.test(linked.out), linked.out);

    const at = (name: string, args: object) => request(o.socket, "tools/call", { name, arguments: args }, 20_000);
    const sent = (await at("messages_send", { job_id: "s1", contact_id: "signal:+1 415 555 1212", text: "--help hi\nthere" })).structuredContent;
    assert.deepEqual([sent.duplicate, sent.delivery], [false, "sent"]);
    assert.deepEqual(sends(o.env.FAKE_LOG), [
      ["signal-cli", "--config", signalData, "-o", "json", "-a", "+15550001111", "send", "--message-from-stdin", "+14155551212", "stdin=--help hi\nthere"],
    ]);
    assert.deepEqual((await at("messages_recent_incoming", {})).structuredContent, { items: [], errors: [] });

    assert.ok(o.calls().every((line) => line.startsWith("signal-cli ")), o.calls().join("\n"));
    assert.equal(existsSync(join(o.dir, "status.json")), false, "no grant check, so no Automation prompt");
    proc.kill("SIGTERM");
    await proc.exited;
    const accounts = [{ path: "1", number: "+15550001111" }, { path: "2", number: "+15550002222" }];
    writeFileSync(join(signalData, "data", "accounts.json"), JSON.stringify({ accounts, version: 2 }));
    assert.match(doctorOf(o.env).out, /FAIL signal: more than one account is linked: \+15550001111, \+15550002222/);
    // A terminal escape after the URI never reaches the terminal or the QR code.
    setMode("link-escape");
    const qr = cliIn({ ...owner("signal-qr").env, PATH: `${fake}:${bunDir}:/usr/bin:/bin` }, "setup", "--signal");
    assert.match(qr.stdout.toString(), /QR:-t ANSIUTF8 sgnl:\/\/linkdevice\?uuid=FAKE&pub_key=FAKE\n/);
    assert.ok(!qr.stdout.toString().includes("\x1b"));
    setMode("link-hang");
    const stuck = cliIn({ ...owner("signal-hang").env, MESSAGING_MCP_LINK_TIMEOUT_MS: "500" }, "setup", "--signal");
    setMode("");
    assert.equal(stuck.exitCode, 1);
    assert.match(stuck.stderr.toString(), /No phone linked in time/);
  });

  await check("WhatsApp only: the service picks up setup and a late wacli without a restart, runs no grant check, and syncs only while WhatsApp is on", async () => {
    const late = join(dir, "late-wacli");
    const o = owner("whatsapp-only", { MESSAGING_MCP_IMSG: join(dir, "no-imsg"), MESSAGING_MCP_OSASCRIPT: join(dir, "no-osascript"), MESSAGING_MCP_WACLI: late });
    // The service starts before the owner writes the allowlist or installs wacli.
    const proc = await start(o.env, o.socket);
    extra.push(proc);
    const setup = cliIn(o.env, "setup", "--service", "imessage=off", "--service", "whatsapp=on", "--contact", "whatsapp:+14155551212=Mum");
    assert.equal(setup.exitCode, 0, setup.stderr.toString());
    assert.ok(!/Full Disk Access|Automation/.test(setup.stdout.toString()));
    const at = (job_id: string) => request(o.socket, "tools/call", { name: "messages_send", arguments: { job_id, contact_id: "whatsapp:+14155551212", text: job_id } }, 20_000);
    assert.equal((await at("w1")).structuredContent.refused, "channel_unavailable");
    symlinkSync(join(fake, "wacli"), late);
    assert.equal((await at("w2")).structuredContent.delivery, "sent");
    const doctor = doctorOf(o.env);
    assert.equal(doctor.code, 0, doctor.out);
    assert.match(doctor.out, /ok {3}whatsapp: paired/);
    assert.ok(!/imsg|full disk|automation|grants|signal/.test(doctor.out), doctor.out);
    const until = async (line: string) => {
      for (const deadline = Date.now() + 5_000; !o.calls().some((call) => call.endsWith(line)); await Bun.sleep(50)) assert.ok(Date.now() < deadline, `never saw ${line}`);
    };
    await until("sync --follow");
    assert.equal(cliIn(o.env, "setup", "--service", "whatsapp=off").exitCode, 0);
    await until("sync stopped");
    assert.ok(o.calls().every((line) => line.startsWith("wacli ")), o.calls().join("\n"));
    assert.equal(existsSync(join(o.dir, "status.json")), false);
    proc.kill("SIGTERM");
    await proc.exited;
  });

  await check("iMessage is the only service on by default, so an iMessage-only owner gets a clean doctor", async () => {
    const o = owner("imessage-only");
    assert.equal(cliIn(o.env, "setup", "--contact", "imessage:+14155551212=Mum").exitCode, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(o.dir, "allowlist.json"), "utf8")).services, { imessage: true, whatsapp: false, signal: false });
    const proc = await start(o.env, o.socket);
    extra.push(proc);
    for (const deadline = Date.now() + 5_000; !existsSync(join(o.dir, "status.json")); await Bun.sleep(50)) assert.ok(Date.now() < deadline, "no grant check");
    const doctor = doctorOf(o.env);
    assert.equal(doctor.code, 0, doctor.out);
    assert.ok(!/whatsapp|signal/i.test(doctor.out), doctor.out);
    proc.kill("SIGTERM");
    await proc.exited;
  });

  await check("an invalid allowlist turns every service off for processes: no grant check and no wacli", async () => {
    const o = owner("invalid-config");
    writeFileSync(join(o.dir, "allowlist.json"), '{ "services": { "whatsapp": true } ');
    const proc = await start(o.env, o.socket);
    extra.push(proc);
    await Bun.sleep(1_000);
    assert.deepEqual(o.calls(), []);
    assert.equal(existsSync(join(o.dir, "status.json")), false);
    proc.kill("SIGTERM");
    await proc.exited;
  });

  await check("doctor checks WhatsApp whenever it is on, even with no WhatsApp contacts", () => {
    const o = owner("wa-no-contacts", { MESSAGING_MCP_WACLI: join(dir, "no-wacli") });
    assert.equal(cliIn(o.env, "setup", "--service", "whatsapp=on").exitCode, 0);
    assert.match(doctorOf(o.env).out, /FAIL allowlist: 0 contacts/);
    assert.equal(cliIn(o.env, "setup", "--contact", "imessage:+14155551212=Mum").exitCode, 0);
    writeFileSync(join(o.dir, "service.log"), "first\nlast words\n");
    const { out } = doctorOf(o.env);
    assert.match(out, /FAIL whatsapp: wacli not found/);
    assert.match(out, /service\.log: last words\n {5}fix: bun cli.ts install-service\n/);
    const fix = "brew install openclaw/tap/wacli, or turn WhatsApp off: bun cli.ts setup --service whatsapp=off";
    assert.ok(out.endsWith(`\nNext: ${fix}\n`), out);
    assert.equal(JSON.parse(cliIn(o.env, "doctor", "--json").stdout.toString()).next, fix);
  });

  await check("doctor looks up a CLI on the service's PATH, not the shell's", () => {
    const bin = join(dir, "shell-only-bin");
    mkdirSync(bin);
    symlinkSync(join(fake, "imsg"), join(bin, "shell-only-imsg"));
    const o = owner("shell-path", { MESSAGING_MCP_IMSG: "shell-only-imsg", PATH: `${bin}:${process.env.PATH}` });
    assert.equal(cliIn(o.env, "setup", "--contact", "imessage:+14155551212=Mum").exitCode, 0);
    assert.match(doctorOf(o.env).out, /FAIL imsg: not found in \/opt\/homebrew\/bin:/);
  });

  await check("install-service --no-load replaces the binary by rename, also from the installed binary, and pins no CLI paths", () => {
    const home = join(dir, "install-home");
    const installEnv = { ...env, HOME: home, MESSAGING_MCP_HOME: join(home, "messaging-mcp") };
    const binary = join(home, ".local", "share", "messaging-mcp", "bin", "messaging-mcp");
    const setup = cliIn(installEnv, "setup", "--contact", "imessage:+14155551212=Mum");
    assert.equal(setup.exitCode, 0, setup.stderr.toString());
    assert.ok(!/Full Disk Access/.test(setup.stdout.toString()), "grant steps print at install-service, where the binary exists");
    const built = cliIn(installEnv, "install-service", "--no-load");
    assert.equal(built.exitCode, 0, built.stderr.toString());
    assert.equal(built.stdout.toString().split("Grant the service binary").length, 2, built.stdout.toString());
    const inode = statSync(binary).ino;
    const link = join(home, ".local", "bin", "messaging-mcp");
    assert.ok(built.stdout.toString().endsWith(`\nNext: ${link} doctor\n`), built.stdout.toString());
    const again = Bun.spawnSync([binary, "install-service", "--no-load"], { env: { ...installEnv, PATH: `${dirname(link)}:${process.env.PATH}` }, stdin: "ignore" });
    assert.ok(again.stdout.toString().endsWith("\nNext: messaging-mcp doctor\n"), again.stdout.toString());
    assert.equal(again.exitCode, 0, again.stderr.toString());
    assert.notEqual(statSync(binary).ino, inode);
    assert.equal(Bun.spawnSync([binary, "--help"]).exitCode, 0);
    assert.equal(readlinkSync(join(home, ".local", "bin", "messaging-mcp")), binary);
    assert.match(built.stdout.toString(), /\.local\/bin is not on your PATH/);
    const plist = readFileSync(join(home, "Library", "LaunchAgents", "com.familiar.messaging-mcp.plist"), "utf8");
    assert.ok(!/MESSAGING_MCP_(IMSG|WACLI|SIGNAL_CLI)/.test(plist), plist);
    const doctor = cliIn(installEnv, "doctor").stdout.toString();
    assert.match(doctor, /FAIL service: [^]*\n {5}fix: launchctl bootstrap gui\/\d+ \S+\/com\.familiar\.messaging-mcp\.plist\n/);
  });

  await check("install-service changes nothing when another file or link holds ~/.local/bin/messaging-mcp", () => {
    for (const [name, make] of [["file", (at: string) => writeFileSync(at, "mine")], ["link", (at: string) => symlinkSync("/bin/echo", at)]] as const) {
      const home = join(dir, `taken-${name}`);
      const at = join(home, ".local", "bin", "messaging-mcp");
      mkdirSync(join(home, ".local", "bin"), { recursive: true });
      make(at);
      const run = cliIn({ ...env, HOME: home, MESSAGING_MCP_HOME: join(home, "mm"), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, "install-service", "--no-load");
      assert.equal(run.exitCode, 1);
      assert.match(run.stderr.toString(), /Nothing was changed/);
      assert.equal(existsSync(join(home, ".local", "share")), false);
      assert.equal(existsSync(join(home, "Library")), false);
      assert.equal(existsSync(join(home, "mm")), false);
      assert.equal(name === "file" ? readFileSync(at, "utf8") : readlinkSync(at), name === "file" ? "mine" : "/bin/echo");
    }
  });

  console.log(`# ${passed} passed, 0 failed`);
} catch (error) {
  console.error(`not ok ${passed + 1} -`, error);
  console.log(`# ${passed} passed, 1 failed`);
  process.exitCode = 1;
} finally {
  server?.kill("SIGKILL");
  for (const proc of [...bridges, ...extra]) proc.kill();
  rmSync(dir, { recursive: true, force: true });
}
