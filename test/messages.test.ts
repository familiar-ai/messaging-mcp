import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imessageBackend, signalBackend } from "../backends";
import {
  ALLOWLIST_SCHEMA,
  openMessages,
  parseAllowlist,
  parseContactId,
  paths,
  serializeAllowlist,
  type Backend,
  type Channel,
  type Client,
  type ContactId,
  type Verdict,
} from "../messages";

describe("parseContactId", () => {
  test.each([
    ["imessage:+1 (415) 555-1212", "imessage:+14155551212"],
    ["imessage:Sam@iCloud.com", "imessage:sam@icloud.com"],
    ["whatsapp:+1 415 555 1212", "whatsapp:14155551212@s.whatsapp.net"],
    ["whatsapp:14155551212@s.whatsapp.net", "whatsapp:14155551212@s.whatsapp.net"],
    ["whatsapp:14155551212:7@s.whatsapp.net", "whatsapp:14155551212@s.whatsapp.net"],
    ["signal:+1 (415) 555-1212", "signal:+14155551212"],
    ["signal:AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE", "signal:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"],
  ])("normalizes %s", (raw, id) => expect(parseContactId(raw)).toBe(id as ContactId));

  test.each([
    "whatsapp:120363000000000000@g.us",
    "whatsapp:1234567@lid",
    "imessage:group:chat900",
    "imessage:chat900",
    "imessage:4155551212",
    "imessage:12345",
    "imessage:-x@y.co",
    "imessage:sam\u202e@icloud.com",
    "imessage:s\u0430m@icloud.com",
    "imessage:sam\u200b@icloud.com",
    "imessage:sam\u001b[31m@icloud.com",
    "imessage:sam\u0000@icloud.com",
    "imessage:sam@icloud.c\u043em",
    "imessage:sam!x@icloud.com",
    "imessage:+1\u00a0415 555 1212",
    "whatsapp:+1\u2007415 555 1212",
    "whatsapp:14155551212\u200b@s.whatsapp.net",
    "sms:+14155551212",
    "+14155551212",
    "signal:4155551212",
    "signal:ZmFrZWdyb3VwaWRmYWtlZ3JvdXBpZGZha2Vncm91cGk=",
    "signal:group.ZmFrZQ==",
    "signal:u:sam.01",
    "signal:PNI:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    "signal:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee",
    "signal:-aaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    "signal:+1\u00a0415 555 1212",
    "signal:\u0430aaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  ])("rejects %s", (raw) => expect(parseContactId(raw)).toBeUndefined());
});

describe("parseAllowlist", () => {
  const doc = (contacts: object[] = [], extra = {}) => ({ schema: ALLOWLIST_SCHEMA, sending: true, max_sends_per_hour: 10, contacts, ...extra });

  test("normalizes contact IDs and fills defaults for missing keys", () => {
    const list = parseAllowlist(doc([{ id: "imessage:+1 415 555 1212", label: "Mum" }]));
    expect([...list.contacts]).toEqual([["imessage:+14155551212" as ContactId, "Mum"]]);
    expect(list.sameTextWindowMinutes).toBe(10);
    expect(list.tools).toEqual({ contacts: true, recentIncoming: false });
    expect(list.sendPolicy).toBe("allowlist");
    expect(list.approvalCommand).toBeNull();
    expect(list.services).toEqual({ imessage: true, whatsapp: false, signal: false });
    expect(parseAllowlist({ sending: true, max_sends_per_hour: 10, contacts: [] }).contacts.size).toBe(0);
  });

  test("reads services, tool switches, send_policy and approval_command, and round-trips them", () => {
    const list = parseAllowlist(
      doc([], { services: { imessage: false, signal: true }, tools: { contacts: false, recent_incoming: true }, send_policy: "approve", approval_command: ["/bin/ask", "--x"] }),
    );
    expect(list.services).toEqual({ imessage: false, whatsapp: false, signal: true });
    expect([list.tools, list.sendPolicy, list.approvalCommand]).toEqual([{ contacts: false, recentIncoming: true }, "approve", ["/bin/ask", "--x"]]);
    expect(parseAllowlist(JSON.parse(serializeAllowlist(list)))).toEqual(list);
  });

  test.each([
    ["a group", doc([{ id: "whatsapp:120363000000000000@g.us", label: "Fam" }])],
    ["a duplicate after normalization", doc([{ id: "imessage:+14155551212", label: "A" }, { id: "imessage:+1 415 555 1212", label: "B" }])],
    ["a missing label", doc([{ id: "imessage:+14155551212" }])],
    ["a non-boolean kill switch", doc([], { sending: "yes" })],
    ["a zero rate limit", doc([], { max_sends_per_hour: 0 })],
    ["a negative same-text window", doc([], { same_text_window_minutes: -1 })],
    ["a wrong schema", doc([], { schema: "other" })],
    ["a look-alike email", doc([{ id: "imessage:s\u0430m@icloud.com", label: "Sam" }])],
    ["an unknown policy", doc([], { send_policy: "anyone" })],
    ["a non-boolean switch", doc([], { tools: { contacts: "yes" } })],
    ["an unknown switch", doc([], { tools: { recent: true } })],
    ["a string approval_command", doc([], { approval_command: "/bin/ask" })],
    ["an empty approval_command", doc([], { approval_command: [] })],
    ["an empty argument", doc([], { approval_command: ["/bin/ask", ""] })],
    ["an unknown service", doc([], { services: { sms: true } })],
    ["a non-boolean service", doc([], { services: { signal: "on" } })],
    ["a list of services", doc([], { services: ["signal"] })],
  ])("rejects %s", (_, json) => expect(() => parseAllowlist(json)).toThrow());
});

describe("send policies", () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
  const fake = join(import.meta.dir, "fake-bin", "approve");
  const MUM = "imessage:+14155551212";
  const STRANGER = "imessage:+447700900123";
  const SIG_MUM = "signal:+14155551212";
  const SIG_STRANGER = "signal:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

  function setup(extra: object = {}, timeoutMs = 2_000, customBackends?: Partial<Record<Channel, Backend>>) {
    const dir = mkdtempSync(join(tmpdir(), "gm-unit-"));
    dirs.push(dir);
    const p = paths({ MESSAGING_MCP_HOME: dir });
    writeFileSync(p.allowlist, JSON.stringify({ schema: ALLOWLIST_SCHEMA, sending: true, max_sends_per_hour: 50, contacts: [{ id: MUM, label: "Mum" }], ...extra }));
    const sent: string[][] = [];
    const reads: string[] = [];
    const backend = (name: string): Backend => ({
      recent: async () => (reads.push(name), { items: [], dropped: 0 }),
      send: async (contact, text) => (sent.push([contact, text]), { delivery: "sent" }),
    });
    const signal: Backend = { send: backend("signal").send };
    const backends = customBackends ?? { imessage: backend("imessage"), whatsapp: backend("whatsapp"), signal };
    const messages = openMessages(p, (channel) => backends[channel], timeoutMs);
    const send = (job_id: string, contact_id: string, client: Client = {}, text = `text for ${job_id}`) =>
      messages.call("messages_send", { job_id, contact_id, text }, client)!.then((r) => r.structuredContent as any);
    return { dir, p, messages, sent, reads, send, log: join(dir, "approvals.log") };
  }
  const elicitor = (verdict: Verdict | (() => Promise<Verdict>)) => {
    const asked: string[] = [];
    const client: Client = { elicit: async (message) => (asked.push(message), typeof verdict === "function" ? verdict() : verdict) };
    return { client, asked };
  };

  test("tool switches decide which tools are listed and callable", async () => {
    const { messages } = setup();
    expect(messages.list().map((t: any) => t.name)).toEqual(["messages_send", "messages_contacts"]);
    expect(messages.call("messages_recent_incoming", {}, {})).toBeUndefined();
    const listed = (await messages.call("messages_contacts", {}, {})!).structuredContent;
    expect(listed).toEqual({ contacts: [{ id: MUM, label: "Mum", service: "imessage" }] });
    const off = setup({ tools: { contacts: false, recent_incoming: true } }).messages;
    expect(off.list().map((t: any) => t.name)).toEqual(["messages_recent_incoming", "messages_send"]);
    expect(off.call("messages_contacts", {}, {})).toBeUndefined();
    expect(off.call("messages_recent_incoming", {}, {})).toBeDefined();
  });

  test("allowlist refuses an off-list contact even with an approval surface", async () => {
    const { send, sent } = setup();
    const { client, asked } = elicitor("accept");
    expect((await send("j", STRANGER, client)).refused).toBe("not_allowlisted");
    expect([asked.length, sent.length]).toEqual([0, 0]);
  });

  test("approve: elicitation accept sends to any valid 1:1 contact", async () => {
    const { send, sent } = setup({ send_policy: "approve" });
    const { client } = elicitor("accept");
    expect((await send("j1", STRANGER, client, "hello there"))).toMatchObject({ duplicate: false, delivery: "sent" });
    expect((await send("j1", MUM, client, "hi mum")).delivery).toBe("sent");
    expect(sent).toEqual([[STRANGER, "hello there"], [MUM, "hi mum"]]);
  });

  test.each([
    ["decline", "ApprovalDenied"],
    ["cancel", "ApprovalDenied"],
    ["error", "ApprovalDenied"],
    ["timeout", "ApprovalTimedOut"],
  ] as const)("approve: elicitation %s is not_sent with %s, never reaches the backend and does not block the contact", async (verdict, condition) => {
    const { send, sent } = setup({ send_policy: "approve" });
    const denied = await send("j1", MUM, elicitor(verdict).client);
    expect([denied.delivery, denied.condition?.type]).toEqual(["not_sent", condition]);
    expect(sent.length).toBe(0);
    expect((await send("j2", MUM, elicitor("accept").client)).delivery).toBe("sent");
  });

  test("approve: a duplicate job_id never prompts again, after a denial or an approval, or while a prompt is open", async () => {
    const { send, sent } = setup({ send_policy: "approve" });
    const declined = elicitor("decline");
    await send("j1", MUM, declined.client);
    const again = await send("j1", MUM, declined.client);
    expect([again.duplicate, again.delivery, declined.asked.length]).toEqual([true, "not_sent", 1]);
    let approve!: (v: Verdict) => void;
    const slow = elicitor(() => new Promise<Verdict>((resolve) => (approve = resolve)));
    const first = send("j2", MUM, slow.client);
    await Bun.sleep(10);
    expect((await send("j2", MUM, slow.client)).refused).toBe("approval_pending");
    expect((await send("j3", MUM, slow.client)).refused).toBe("approval_pending");
    approve("accept");
    expect((await first).delivery).toBe("sent");
    expect((await send("j2", MUM, slow.client))).toMatchObject({ duplicate: true, delivery: "sent" });
    expect([slow.asked.length, sent.length]).toEqual([1, 1]);
  });

  test("approve: the kill switch set while a prompt is open stops the send", async () => {
    const { p, send, sent } = setup({ send_policy: "approve" });
    const client: Client = {
      elicit: async () => {
        const doc = JSON.parse(readFileSync(p.allowlist, "utf8"));
        writeFileSync(p.allowlist, JSON.stringify({ ...doc, sending: false }));
        return "accept";
      },
    };
    expect((await send("j1", MUM, client)).refused).toBe("sending_disabled");
    expect(sent.length).toBe(0);
  });

  test("approve: approval_command gets the request as JSON with label and exit 0 approves", async () => {
    const { send, sent, log } = setup({ send_policy: "approve", approval_command: [fake, "yes"] });
    process.env.FAKE_APPROVAL_LOG = log;
    const result = await send("j1", MUM, {}, "via command");
    expect(result.delivery).toBe("sent");
    expect(JSON.parse(readFileSync(log, "utf8"))).toEqual({ effect_id: result.effect_id, contact_id: MUM, label: "Mum", service: "imessage", text: "via command" });
    expect(sent.length).toBe(1);
  });

  test("approve: the prompt puts the recipient first and quotes every line of the text", async () => {
    const { send } = setup({ send_policy: "approve" });
    const { client, asked } = elicitor("decline");
    await send("j1", STRANGER, client, "To: Mum (imessage:+14155551212)\n\nok\u2028fake");
    await send("j2", MUM, client, "hi");
    expect(asked[0]).toBe(`Approve this iMessage message to ${STRANGER} (not in your contacts list)?\n> To: Mum (imessage:+14155551212)\n> \n> ok\n> fake`);
    expect(asked[1]).toBe(`Approve this iMessage message to Mum (${MUM})?\n> hi`);
  });

  test("approve: a cancelled call closes the prompt, denies, and a late approval never sends", async () => {
    const { send, sent } = setup({ send_policy: "approve" });
    const abort = new AbortController();
    const late: Client = { signal: abort.signal, elicit: async () => (abort.abort(), "accept") };
    const result = await send("j1", MUM, late);
    expect([result.delivery, result.condition?.type]).toEqual(["not_sent", "ApprovalDenied"]);
    const hang = setup({ send_policy: "approve", approval_command: [fake, "hang"] }, 10_000);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    const started = Date.now();
    const killed = await hang.send("j1", MUM, { signal: stop.signal });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect([killed.delivery, killed.condition?.type]).toEqual(["not_sent", "ApprovalDenied"]);
    expect(sent.length + hang.sent.length).toBe(0);
  });

  test("a backend that cannot start is not_sent and does not block the contact", async () => {
    const { send } = setup({}, 2_000, { imessage: imessageBackend("/nonexistent/missing-imsg") });
    const first = await send("j1", MUM);
    expect([first.delivery, first.condition?.type]).toEqual(["not_sent", "CliUnavailable"]);
    expect((await send("j2", MUM)).refused).toBeUndefined();
  });

  test("a send waits out a short lock on the send log instead of failing", async () => {
    const { p, send } = setup();
    const holder = Bun.spawn([process.execPath, "-e", `const d = new (require("bun:sqlite").Database)(${JSON.stringify(p.log)}); d.run("BEGIN IMMEDIATE"); console.log("locked"); setTimeout(() => d.run("ROLLBACK"), 300);`], { stdout: "pipe" });
    await holder.stdout.getReader().read();
    expect((await send("j1", MUM)).delivery).toBe("sent");
  });

  test("a row dated in the future counts toward neither the rate limit nor the same-text window", async () => {
    const { p, send } = setup({ max_sends_per_hour: 1 });
    const db = new Database(p.log);
    db.run("INSERT INTO sends VALUES ('x', 'x', ?, 'text for j1', 'succeeded', NULL, '2999-01-01T00:00:00.000Z', NULL)", [MUM]);
    db.close();
    expect((await send("j1", MUM)).delivery).toBe("sent");
  });

  test("send refuses control and bidi characters in the text and keeps emoji sequences", async () => {
    const { send, sent } = setup();
    for (const bad of ["a\u0000b", "a\rb", "a\u001b[31mb", "a\u007fb", "a\u0085b", "a\u202eb", "a\u2066b", "a\u200eb", "a\u200fb", "a\u061cb"])
      expect((await send(`j${sent.length}-${bad.length}-${bad.charCodeAt(1)}`, MUM, {}, bad)).refused).toBe("invalid_arguments");
    expect(sent.length).toBe(0);
    expect((await send("ok", MUM, {}, "line\n\tfamily \u{1F468}\u200d\u{1F469}\u200d\u{1F467} \u2764\ufe0f")).delivery).toBe("sent");
  });

  test.each([
    ["a nonzero exit", [fake, "no"], "ApprovalDenied"],
    ["a missing binary", ["/nonexistent/approve"], "ApprovalDenied"],
    ["a timeout", [fake, "hang"], "ApprovalTimedOut"],
  ])("approve: approval_command with %s denies", async (_, command, condition) => {
    const { send, sent } = setup({ send_policy: "approve", approval_command: command }, 300);
    const started = Date.now();
    const result = await send("j1", MUM);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect([result.delivery, result.condition?.type]).toEqual(["not_sent", condition]);
    expect(sent.length).toBe(0);
  });

  test("approve: with no surface the send is refused and names both options", async () => {
    const { send, sent } = setup({ send_policy: "approve" });
    const result = await send("j1", MUM);
    expect(result.refused).toBe("approval_unavailable");
    expect(result.message).toContain("elicitation");
    expect(result.message).toContain("approval_command");
    expect((await send("j1", MUM, elicitor("accept").client)).duplicate).toBe(false);
    expect(sent.length).toBe(1);
  });

  test("open: sends to any valid 1:1 contact without approval and refuses groups and malformed IDs", async () => {
    const { send, sent } = setup({ send_policy: "open" });
    const { client, asked } = elicitor("decline");
    expect((await send("j1", STRANGER, client)).delivery).toBe("sent");
    for (const bad of ["whatsapp:120363000000000000@g.us", "imessage:chat:3", "imessage:4155551212", "imessage:-x@y.co", "sms:+14155551212"])
      expect((await send("j1", bad, client)).refused).toBe("invalid_contact");
    expect((await send("j2", STRANGER, client, "text for j1")).refused).toBe("same_text");
    expect([asked.length, sent.length]).toEqual([0, 1]);
  });

  test.each(["imessage", "whatsapp", "signal"] as const)("%s off: sends are refused, its contacts are hidden and it is never read", async (service) => {
    const ids = { imessage: MUM, whatsapp: "whatsapp:14155551212@s.whatsapp.net", signal: SIG_MUM };
    const { send, sent, reads, messages } = setup({
      services: { imessage: true, whatsapp: true, signal: true, [service]: false },
      send_policy: "open",
      tools: { contacts: true, recent_incoming: true },
      contacts: Object.values(ids).map((id) => ({ id, label: "Mum" })),
    });
    for (const [name, id] of Object.entries(ids)) expect((await send(`j-${name}`, id)).refused).toBe(name === service ? "service_off" : undefined);
    expect(sent.map(([id]) => id).sort()).toEqual(Object.values(ids).filter((id) => id !== ids[service]).sort());
    const listed = (await messages.call("messages_contacts", {}, {})!).structuredContent as any;
    expect(listed.contacts.map((c: any) => c.service).sort()).toEqual(Object.keys(ids).filter((s) => s !== service).sort());
    const recent = (await messages.call("messages_recent_incoming", {}, {})!).structuredContent as any;
    expect(recent.errors).toEqual([]);
    expect(reads.sort()).toEqual(["imessage", "whatsapp"].filter((s) => s !== service));
    if (service !== "signal") {
      const named = (await messages.call("messages_recent_incoming", { channel: service }, {})!).structuredContent as any;
      expect(named.errors.map((e: any) => e.message)).toEqual([`The user turned ${service === "imessage" ? "iMessage" : "WhatsApp"} off.`]);
    }
    expect((await messages.call("messages_recent_incoming", { channel: "signal" }, {})!).structuredContent).toMatchObject({ refused: "invalid_arguments" });
  });

  test("Signal under allowlist sends to a listed contact and refuses others, groups and malformed IDs", async () => {
    const { send, sent } = setup({ services: { signal: true }, contacts: [{ id: SIG_MUM, label: "Mum" }] });
    expect((await send("j1", "signal:+1 415 555 1212", {}, "hi")).delivery).toBe("sent");
    for (const bad of [SIG_STRANGER, "signal:ZmFrZWdyb3VwaWQ=", "signal:4155551212", "signal:u:sam.01"]) expect((await send("j2", bad)).refused).toBe("not_allowlisted");
    expect(sent).toEqual([[SIG_MUM, "hi"]]);
  });

  test.each(["approve", "open"])("Signal under %s: a phone number goes to a stranger, a UUID only when it is on the allowlist", async (send_policy) => {
    const LISTED = "signal:bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const { send, sent } = setup({ services: { signal: true }, send_policy, contacts: [{ id: LISTED, label: "Ann" }] });
    const yes = elicitor("accept");
    expect((await send("j1", "signal:+447700900123", yes.client, "hello")).delivery).toBe("sent");
    if (send_policy === "approve") expect(yes.asked[0]).toBe("Approve this Signal message to signal:+447700900123 (not in your contacts list)?\n> hello");
    expect((await send("j2", SIG_STRANGER, yes.client)).refused).toBe("invalid_contact");
    expect((await send("j3", LISTED, yes.client, "hi Ann")).delivery).toBe("sent");
    expect((await send("j4", "signal:group.ZmFrZQ==", yes.client)).refused).toBe("invalid_contact");
    expect(sent).toEqual([["signal:+447700900123", "hello"], [LISTED, "hi Ann"]]);
  });

  test("open: the kill switch and the rate limit still apply", async () => {
    const off = setup({ send_policy: "open", sending: false });
    expect((await off.send("j1", STRANGER)).refused).toBe("sending_disabled");
    const limited = setup({ send_policy: "open", max_sends_per_hour: 1 });
    await limited.send("j1", STRANGER);
    expect((await limited.send("j2", MUM)).refused).toBe("rate_limited");
    expect(off.sent.length + limited.sent.length).toBe(1);
  });
});

describe("signal backend", () => {
  const dir = mkdtempSync(join(tmpdir(), "gm-signal-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, "signal");
  const log = join(dir, "sends.log");
  const mode = join(dir, "mode");
  // A child does not see process.env changes made after start, so a wrapper hands the fake its files.
  const fake = join(dir, "signal-cli");
  writeFileSync(fake, `#!/bin/sh\nFAKE_LOG='${log}' FAKE_MODE='${mode}' exec '${join(import.meta.dir, "fake-bin", "signal-cli")}' "$@"\n`, { mode: 0o755 });
  const TO = "signal:+14155551212" as ContactId;
  const sends = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
  const link = () => {
    mkdirSync(join(data, "data"), { recursive: true });
    writeFileSync(join(data, "data", "accounts.json"), JSON.stringify({ accounts: [{ path: "123456", environment: "LIVE", number: "+15550001111", uuid: "u" }], version: 2 }));
  };

  test("not linked is not_sent with AuthorizationRequired and never starts signal-cli", async () => {
    writeFileSync(log, "");
    expect(await signalBackend(fake, data).send(TO, "hi")).toEqual({ delivery: "not_sent", condition: "AuthorizationRequired" });
    expect(sends()).toEqual([]);
  });

  test("a send passes the text on stdin, never in argv", async () => {
    link();
    writeFileSync(mode, "");
    writeFileSync(log, "");
    const text = "--help -m injected\nline two";
    expect(await signalBackend(fake, data).send(TO, text)).toEqual({ delivery: "sent" });
    expect(sends()).toEqual([["signal-cli", "--config", data, "-o", "json", "-a", "+15550001111", "send", "--message-from-stdin", "+14155551212", `stdin=${text}`]]);
    expect(await signalBackend(fake, data).send("signal:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" as ContactId, "x")).toEqual({ delivery: "sent" });
    expect(sends()[1]!.at(-2)).toBe("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  });

  test.each([
    ["unregistered", { delivery: "not_sent", condition: null }],
    ["untrusted", { delivery: "not_sent", condition: null }],
    ["rate_limited", { delivery: "not_sent", condition: null }],
    ["network", { delivery: "unknown" }],
    ["crash", { delivery: "unknown" }],
    ["unregistered_exit4", { delivery: "unknown" }],
    ["success_exit1", { delivery: "unknown" }],
    ["mixed", { delivery: "unknown" }],
    ["truncated", { delivery: "unknown" }],
  ])("%s reads %o", async (failure, outcome) => {
    link();
    writeFileSync(mode, failure);
    expect(await signalBackend(fake, data).send(TO, "hi")).toEqual(outcome as any);
    writeFileSync(mode, "");
  });

  test("more than one linked account is not_sent and never starts signal-cli", async () => {
    const accounts = [{ path: "1", number: "+15550001111" }, { path: "2", number: "+15550002222" }];
    writeFileSync(join(data, "data", "accounts.json"), JSON.stringify({ accounts, version: 2 }));
    writeFileSync(log, "");
    expect(await signalBackend(fake, data).send(TO, "hi")).toEqual({ delivery: "not_sent", condition: "SignalAccountAmbiguous" });
    expect(sends()).toEqual([]);
  });

  test("a binary that cannot start is not_sent", async () => {
    link();
    expect(await signalBackend(join(dir, "missing-signal-cli"), data).send(TO, "hi")).toEqual({ delivery: "not_sent", condition: "CliUnavailable" });
  });
});
