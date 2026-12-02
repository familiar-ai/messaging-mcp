#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { imessageBackend, run, SEND_TIMEOUT_MS, signalAccounts, signalBackend, whatsappBackend, whatsappPaired } from "./backends";
import { bridge, listen, request } from "./mcp";
import {
  CHANNELS,
  currentOrDefault,
  ensurePrivateDir,
  loadAllowlist,
  openMessages,
  openSendLog,
  parseAllowlist,
  parseContactId,
  parseJson,
  paths,
  SEND_POLICIES,
  SERVICE_NAMES,
  serializeAllowlist,
  type Allowlist,
  type Channel,
  type Paths,
  type SendPolicy,
} from "./messages";
import pkg from "./package.json";

const LABEL = "com.familiar.messaging-mcp";
const SERVICE_BINARY = join(homedir(), ".local", "share", "messaging-mcp", "bin", "messaging-mcp");
const DOMAIN = `gui/${userInfo().uid}`;
const KICKSTART = `launchctl kickstart -k ${DOMAIN}/${LABEL}`;
const PLIST = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const LINK = join(homedir(), ".local", "bin", "messaging-mcp");
/** A messaging-mcp command the owner can paste now: from the clone before install, the bare name only when ~/.local/bin is on PATH. */
const onPath = () => process.env.PATH?.split(":").includes(dirname(LINK));
const cmd = (args: string) => `${!existsSync(LINK) ? "bun cli.ts" : onPath() ? "messaging-mcp" : LINK} ${args}`;
/** Loading keeps the binary and so its grants; install-service rebuilds it, which resets them. */
const startCommand = () => (existsSync(PLIST) ? `launchctl bootstrap ${DOMAIN} ${PLIST}` : cmd("install-service"));
const env = process.env;
/** The plist's PATH. Every command looks CLIs up on it, so doctor and setup find the same binaries the service runs. */
const SERVICE_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
const imsgPath = () => Bun.which(env.MESSAGING_MCP_IMSG || "imsg", { PATH: SERVICE_PATH });
const wacliPath = () => Bun.which(env.MESSAGING_MCP_WACLI || "wacli", { PATH: SERVICE_PATH });
const signalCliPath = () => Bun.which(env.MESSAGING_MCP_SIGNAL_CLI || "signal-cli", { PATH: SERVICE_PATH });
/** A missing or invalid policy file turns every service off, so no CLI runs and no grant prompt shows. */
const servicesOf = (p: Paths) => {
  const loaded = loadAllowlist(p.allowlist);
  return "list" in loaded ? loaded.list.services : { imessage: false, whatsapp: false, signal: false };
};
/** A requested row is unknown once the service marked it so, or once it is too old to be in flight; until then the send may still be running. */
const UNKNOWN = "(condition = 'UnknownEffectState' OR requested_at < ?)";
const inFlightCutoff = () => new Date(Date.now() - SEND_TIMEOUT_MS - 10_000).toISOString();

function writePrivateFile(path: string, data: string) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, path);
}

const grantSteps = (binary: string) => [
  `Full Disk Access: System Settings > Privacy & Security > Full Disk Access > + > press Cmd-Shift-G and paste ${binary}`,
  `Automation: at its first start the service asks to control Messages. Click Allow. To change it later: System Settings > Privacy & Security > Automation > ${binary.split("/").pop()} > Messages`,
  `After a change, restart the service: ${KICKSTART}`,
];

type Status = { binary: string; checked_at: string; full_disk_access: string | null; automation: string | null };

/** Records whether this process holds each grant (null) or a fixed reason. Doctor reads it: only the service can check its own grants. */
async function checkGrants(p: Paths) {
  let fullDiskAccess: string | null = null;
  try {
    const db = new Database(env.MESSAGING_MCP_CHAT_DB || join(homedir(), "Library", "Messages", "chat.db"), { readonly: true });
    db.query("PRAGMA schema_version").get();
    db.close();
  } catch (error) {
    fullDiskAccess = `cannot open chat.db (${(error as { code?: string }).code ?? "error"})`;
  }
  const osa = await run([env.MESSAGING_MCP_OSASCRIPT || "/usr/bin/osascript", "-e", 'tell application "Messages" to get name'], 60_000);
  const status: Status = {
    binary: process.execPath,
    checked_at: new Date().toISOString(),
    full_disk_access: fullDiskAccess,
    automation: osa.code === 0 ? null : osa.err.includes("-1743") ? "denied (-1743)" : `osascript exited ${osa.code}`,
  };
  writePrivateFile(p.status, `${JSON.stringify(status, null, 2)}\n`);
}

const SYNC_INTERVAL_MS = Number(env.MESSAGING_MCP_SYNC_INTERVAL_MS) || 30_000;

/** Keeps `wacli sync --follow` running while WhatsApp is on and paired, so reads are fresh. Sends delegate to it while it holds the store lock. */
function keepSyncing(p: Paths) {
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let timer: ReturnType<typeof setTimeout>;
  const tick = async () => {
    const wacli = servicesOf(p).whatsapp ? wacliPath() : undefined;
    if (!wacli) child?.kill();
    else if (!child && existsSync(p.wacliStore) && (await whatsappPaired(wacli, p.wacliStore)))
      try {
        child = Bun.spawn([wacli, `--store=${p.wacliStore}`, "sync", "--follow"], {
          stdio: ["ignore", "ignore", "ignore"],
          onExit: (_, code) => ((child = undefined), console.error(`messaging-mcp: wacli sync exited ${code}`)),
        });
      } catch {
        console.error("messaging-mcp: wacli sync could not start");
      }
    timer = setTimeout(tick, SYNC_INTERVAL_MS);
  };
  void tick();
  return () => (clearTimeout(timer), child?.kill());
}

/** Backends resolve on each call, so a CLI installed or paired after the service started works without a restart. */
function backendFor(p: Paths, channel: Channel) {
  const bin = { imessage: imsgPath, whatsapp: wacliPath, signal: signalCliPath }[channel]();
  if (!bin) return undefined;
  return channel === "imessage" ? imessageBackend(bin) : channel === "whatsapp" ? whatsappBackend(bin, p.wacliStore) : signalBackend(bin, p.signalData);
}

async function serve() {
  const p = paths();
  ensurePrivateDir(p.home);
  let messages: ReturnType<typeof openMessages> | undefined;
  // Claim the socket before touching the send log: a second instance must not mark the live one's in-flight sends unknown.
  const server = await listen(p.socket, { list: () => messages?.list() ?? [], call: (name, args, client) => messages?.call(name, args, client) }, pkg.version);
  messages = openMessages(p, (channel) => backendFor(p, channel));
  const stopSync = keepSyncing(p);
  console.error(`messaging-mcp ${pkg.version} serving ${p.socket}`);
  // Only iMessage needs Full Disk Access and Automation, so the check never prompts an owner who turned it off or has not run setup.
  if (servicesOf(p).imessage) void checkGrants(p).catch(() => console.error("messaging-mcp: grant check failed"));
  const stop = () => {
    stopSync();
    server.close();
    rmSync(p.socket, { force: true });
    messages?.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

const onOff = (flag: string, value: string) => {
  if (value !== "on" && value !== "off") throw new Error(`${flag} takes on or off`);
  return value === "on";
};

const OPEN_WARNING =
  "WARNING: send policy open with messages_recent_incoming on gives one agent your private messages, untrusted text from other people, and a way to send anything to anyone. A message that tricks the agent can make it forward your messages to a stranger.";

/** `open` lets the agent message anyone, so only the owner at a terminal can turn it on, or turn reading on under it. */
function confirmOpen(list: Allowlist) {
  if (!process.stdin.isTTY) throw new Error("Send policy open needs you at a terminal to confirm it. Run setup in a terminal, not from an agent or a script.");
  console.log("Send policy open lets the agent message any contact on the services you turned on, as you, with no approval.");
  if (list.tools.recentIncoming) console.log(OPEN_WARNING);
  if (prompt("Type OPEN to confirm:")?.trim() !== "OPEN") throw new Error("Not confirmed. Nothing was changed.");
}

function promptContacts(list: Allowlist) {
  console.log("Add contacts the agent may message. Use imessage:+14155551212, imessage:sam@icloud.com, whatsapp:+14155551212 or signal:+14155551212.");
  for (;;) {
    const raw = prompt("Contact ID (blank to finish):")?.trim();
    if (!raw) return;
    const id = parseContactId(raw);
    if (!id) {
      console.log(`  ${raw} is not a valid contact ID. Groups are not allowed.`);
      continue;
    }
    const label = prompt(`Label for ${id}:`)?.trim();
    if (label) list.contacts.set(id, label);
  }
}

const LINK_TIMEOUT_MS = Number(env.MESSAGING_MCP_LINK_TIMEOUT_MS) || 180_000;

/** Runs signal-cli link, shows the sgnl:// URI it prints as a QR code, and waits up to 3 minutes for the phone to scan it. */
async function linkSignal(signalCli: string, dataDir: string) {
  console.log("Link Signal: on your phone open Signal > Settings > Linked devices > Link new device, then scan the code below.");
  const proc = Bun.spawn([signalCli, "--config", dataDir, "link", "-n", "messaging-mcp"], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  let timedOut = false;
  const timer = setTimeout(() => ((timedOut = true), proc.kill()), LINK_TIMEOUT_MS);
  let out = "";
  let shown = false;
  for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
    // Printable ASCII only, so no terminal escape in signal-cli's output reaches the terminal or the QR code.
    const uri = shown ? undefined : (out += chunk).match(/sgnl:\/\/linkdevice\?[\x21-\x7e]+(?=[^\x21-\x7e])/)?.[0];
    if (!uri) continue;
    shown = true;
    const qrencode = Bun.which("qrencode");
    if (qrencode) Bun.spawnSync([qrencode, "-t", "ANSIUTF8", uri], { stdout: "inherit", stderr: "inherit" });
    else console.log(`qrencode is not installed, and a phone cannot scan the link as text. Run: brew install qrencode, then setup --signal again. The link:\n${uri}`);
  }
  const code = await proc.exited;
  clearTimeout(timer);
  if (timedOut) throw new Error("No phone linked in time, so linking stopped after 3 minutes. Run setup --signal again.");
  const accounts = signalAccounts(dataDir);
  if (code !== 0 || accounts.length !== 1) throw new Error(`signal-cli link exited ${code} with ${accounts.length} linked accounts`);
  console.log(`Linked as ${accounts[0]}.`);
}

async function setup(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      contact: { type: "string", multiple: true },
      remove: { type: "string", multiple: true },
      sending: { type: "string" },
      "max-sends-per-hour": { type: "string" },
      "contacts-tool": { type: "string" },
      "recent-incoming": { type: "string" },
      "send-policy": { type: "string" },
      "approval-command": { type: "string" },
      service: { type: "string", multiple: true },
      whatsapp: { type: "boolean" },
      signal: { type: "boolean" },
    },
  });
  const p = paths();
  ensurePrivateDir(p.home);
  const loaded = loadAllowlist(p.allowlist);
  if ("error" in loaded && existsSync(p.allowlist)) throw new Error(`${loaded.error}\nFix or delete the file, then run setup again.`);
  const list = currentOrDefault(p.allowlist);
  const wasOpen = list.sendPolicy === "open";
  const wasOpenReading = wasOpen && list.tools.recentIncoming;
  if (!Object.keys(values).length) promptContacts(list);
  for (const entry of values.contact ?? []) {
    const at = entry.indexOf("=");
    const id = parseContactId(at < 0 ? entry : entry.slice(0, at));
    if (!id || at < 0) throw new Error(`--contact ${entry}: use <id>=<label>, for example imessage:+14155551212=Mum. Groups are not allowed.`);
    list.contacts.set(id, entry.slice(at + 1));
  }
  for (const entry of values.remove ?? []) {
    const id = parseContactId(entry);
    if (!id) throw new Error(`--remove ${entry} is not a valid contact ID`);
    list.contacts.delete(id);
  }
  if (values.sending) list.sending = onOff("--sending", values.sending);
  for (const entry of values.service ?? []) {
    const [name = "", value = ""] = entry.split("=");
    if (!CHANNELS.includes(name as Channel)) throw new Error(`--service ${entry}: use imessage, whatsapp or signal, for example signal=on`);
    list.services[name as Channel] = onOff(`--service ${name}`, value);
  }
  if (values.whatsapp) list.services.whatsapp = true;
  if (values.signal) list.services.signal = true;
  if (values["max-sends-per-hour"]) list.maxSendsPerHour = Number(values["max-sends-per-hour"]);
  if (values["contacts-tool"]) list.tools.contacts = onOff("--contacts-tool", values["contacts-tool"]);
  if (values["recent-incoming"]) list.tools.recentIncoming = onOff("--recent-incoming", values["recent-incoming"]);
  if (values["approval-command"]) {
    const argv = parseJson(values["approval-command"]);
    if (!Array.isArray(argv)) throw new Error(`--approval-command takes a JSON list, for example '["/Users/you/bin/approve-message"]', or '[]' to clear it`);
    list.approvalCommand = argv.length ? argv : null;
  }
  const policy = values["send-policy"];
  if (policy) {
    if (!SEND_POLICIES.includes(policy as SendPolicy)) throw new Error("--send-policy takes allowlist, approve or open");
    list.sendPolicy = policy as SendPolicy;
  }
  const isOpen = list.sendPolicy === "open";
  if ((isOpen && !wasOpen) || (isOpen && list.tools.recentIncoming && !wasOpenReading)) confirmOpen(list);
  else if (isOpen && list.tools.recentIncoming) console.log(OPEN_WARNING);
  const text = serializeAllowlist(list);
  parseAllowlist(JSON.parse(text));
  writePrivateFile(p.allowlist, text);
  console.log(`Wrote ${p.allowlist}: ${list.contacts.size} contacts, sending ${list.sending ? "on" : "off"}, at most ${list.maxSendsPerHour} sends per hour.`);
  console.log(`Services: ${CHANNELS.filter((c) => list.services[c]).map((c) => SERVICE_NAMES[c]).join(", ") || "none"}.`);
  console.log(`Send policy ${list.sendPolicy}. Tools: messages_send${list.tools.contacts ? ", messages_contacts" : ""}${list.tools.recentIncoming ? ", messages_recent_incoming" : ""}.`);
  for (const [id, label] of list.contacts) console.log(`  ${label}: ${id}`);
  if (values.whatsapp) {
    const wacli = wacliPath();
    if (!wacli) throw new Error("wacli is not installed. Run: brew install openclaw/tap/wacli");
    ensurePrivateDir(p.wacliStore);
    console.log("Pair WhatsApp: on your phone open WhatsApp > Settings > Linked devices > Link a device, then scan the code below.");
    const code = await Bun.spawn([wacli, "--store", p.wacliStore, "auth"], { stdio: ["inherit", "inherit", "inherit"] }).exited;
    if (code !== 0) throw new Error(`wacli auth exited ${code}`);
    console.log("Paired.");
  }
  if (values.signal) {
    const signalCli = signalCliPath();
    if (!signalCli) throw new Error("signal-cli is not installed. Run: brew install signal-cli");
    ensurePrivateDir(p.signalData);
    const accounts = signalAccounts(p.signalData);
    if (accounts.length > 1) throw new Error(`More than one Signal account is linked in ${p.signalData}. Delete that directory, then run setup --signal again.`);
    if (accounts.length) console.log(`Signal is linked as ${accounts[0]}.`);
    else await linkSignal(signalCli, p.signalData);
  }
}

type Check = { name: string; ok: boolean; detail: string; fix?: string };
const orOff = (channel: Channel) => `, or turn ${SERVICE_NAMES[channel]} off: ${cmd(`setup --service ${channel}=off`)}`;

async function doctor(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { json: { type: "boolean" } } });
  const p = paths();
  const checks: Check[] = [];
  const loaded = loadAllowlist(p.allowlist);
  if ("error" in loaded) checks.push({ name: "allowlist", ok: false, detail: loaded.error, fix: cmd("setup") });
  else {
    const { list } = loaded;
    const empty = list.sendPolicy === "allowlist" && !list.contacts.size;
    checks.push({
      name: "allowlist",
      ok: !empty,
      detail: `${list.contacts.size} contacts, sending ${list.sending ? "on" : "off"}, ${list.maxSendsPerHour} per hour, send policy ${list.sendPolicy}${list.sendPolicy === "approve" ? ` (${list.approvalCommand ? `approval_command ${list.approvalCommand[0]}` : "elicitation if the client supports it, else refused"})` : ""}, contacts tool ${list.tools.contacts ? "on" : "off"}, recent_incoming ${list.tools.recentIncoming ? "on" : "off"}`,
      fix: empty ? cmd("setup --contact '<id>=<label>'") : undefined,
    });
  }
  const services = servicesOf(p);
  const imsg = imsgPath();
  if (services.imessage) checks.push(imsg ? { name: "imsg", ok: true, detail: imsg } : { name: "imsg", ok: false, detail: `not found in ${SERVICE_PATH}`, fix: `brew install steipete/tap/imsg${orOff("imessage")}` });
  if (services.whatsapp) {
    const wacli = wacliPath();
    if (!wacli) checks.push({ name: "whatsapp", ok: false, detail: `wacli not found in ${SERVICE_PATH}`, fix: `brew install openclaw/tap/wacli${orOff("whatsapp")}` });
    else if (existsSync(p.wacliStore) && (await whatsappPaired(wacli, p.wacliStore))) checks.push({ name: "whatsapp", ok: true, detail: `paired, store ${p.wacliStore}` });
    else checks.push({ name: "whatsapp", ok: false, detail: "not paired", fix: `${cmd("setup --whatsapp")}${orOff("whatsapp")}` });
  }
  if (services.signal) {
    const signalCli = signalCliPath();
    const accounts = signalAccounts(p.signalData);
    if (!signalCli) checks.push({ name: "signal", ok: false, detail: `signal-cli not found in ${SERVICE_PATH}`, fix: `brew install signal-cli${orOff("signal")}` });
    else if (accounts.length > 1)
      checks.push({ name: "signal", ok: false, detail: `more than one account is linked: ${accounts.join(", ")}`, fix: `delete ${p.signalData}, then ${cmd("setup --signal")}${orOff("signal")}` });
    else checks.push(accounts.length ? { name: "signal", ok: true, detail: `linked as ${accounts[0]}, data ${p.signalData}` } : { name: "signal", ok: false, detail: "not linked", fix: `${cmd("setup --signal")}${orOff("signal")}` });
  }
  const mode = (path: string) => (existsSync(path) ? statSync(path).mode & 0o777 : undefined);
  let restart = startCommand();
  try {
    const init = await request(p.socket, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "doctor", version: pkg.version } });
    const [sockMode, dirMode] = [mode(p.socket), mode(p.home)];
    restart = KICKSTART;
    const detail = `${init.serverInfo.name} ${init.serverInfo.version} on ${p.socket}, socket ${sockMode?.toString(8)}, directory ${dirMode?.toString(8)}`;
    checks.push(sockMode === 0o600 && dirMode === 0o700 ? { name: "service", ok: true, detail } : { name: "service", ok: false, detail, fix: `chmod 700 ${p.home}, then restart: ${restart}` });
  } catch (error) {
    const last = existsSync(p.serviceLog) ? readFileSync(p.serviceLog, "utf8").trimEnd().split("\n").at(-1) : undefined;
    checks.push({ name: "service", ok: false, detail: `${p.socket}: ${(error as Error).message}${last ? `. Last line of ${p.serviceLog}: ${last}` : ""}`, fix: restart });
  }
  if (services.imessage) {
    const status: Status | undefined = existsSync(p.status) ? JSON.parse(readFileSync(p.status, "utf8")) : undefined;
    if (!status) checks.push({ name: "grants", ok: false, detail: "the service has not checked its grants yet", fix: restart });
    else {
      const [fdaStep, automationStep] = grantSteps(status.binary);
      const at = `checked ${status.checked_at} by ${status.binary}`;
      checks.push({ name: "full disk access", ok: !status.full_disk_access, detail: status.full_disk_access ?? at, fix: `${fdaStep}. Then restart: ${KICKSTART}` });
      checks.push({ name: "automation", ok: !status.automation, detail: status.automation ?? at, fix: `${automationStep}. Then restart: ${KICKSTART}` });
    }
  }
  if (existsSync(p.log)) {
    // Not readonly: a readonly open of a WAL database fails once its -shm file is gone.
    const db = new Database(p.log);
    db.run("PRAGMA busy_timeout=5000");
    const rows = db.query<{ effect_id: string; contact_id: string; requested_at: string; unknown: number | null }, [string]>(
      `SELECT effect_id, contact_id, requested_at, ${UNKNOWN} AS unknown FROM sends WHERE status = 'requested'`,
    ).all(inFlightCutoff());
    db.close();
    if (!rows.length) checks.push({ name: "unknown sends", ok: true, detail: "none" });
    for (const { effect_id, contact_id, requested_at, unknown } of rows) {
      if (!unknown) checks.push({ name: "send in progress", ok: true, detail: `${effect_id} to ${contact_id} since ${requested_at}` });
      else {
        const detail = `${effect_id} to ${contact_id} at ${requested_at} may have been sent. New sends to this contact are refused.`;
        checks.push({ name: "unknown send", ok: false, detail, fix: `check the conversation, then ${cmd(`resolve ${effect_id} sent`)} (or not-sent)` });
      }
    }
  }
  const ok = checks.every((check) => check.ok);
  const next = checks.find((check) => !check.ok && check.fix)?.fix;
  if (values.json) console.log(JSON.stringify({ ok, next, checks }, null, 2));
  else {
    for (const check of checks) console.log(`${check.ok ? "ok  " : "FAIL"} ${check.name}: ${check.detail}${!check.ok && check.fix ? `\n     fix: ${check.fix}` : ""}`);
    console.log(next ? `\nNext: ${next}` : ok ? "\nAll checks passed." : "");
  }
  return ok ? 0 : 1;
}

const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function installService(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { "no-load": { type: "boolean" } } });
  // Every documented command runs a bare messaging-mcp, so link it into ~/.local/bin. Never replace something else there.
  const linked = lstatSync(LINK, { throwIfNoEntry: false });
  if (linked && !(linked.isSymbolicLink() && readlinkSync(LINK) === SERVICE_BINARY))
    throw new Error(`${LINK} exists and is not a link to ${SERVICE_BINARY}. Move it away, then run install-service again. Nothing was changed.`);
  const p = paths();
  ensurePrivateDir(p.home);
  mkdirSync(dirname(SERVICE_BINARY), { recursive: true });
  // Build beside the old binary and rename over it: a new inode, and safe when the running binary installs itself.
  const next = `${SERVICE_BINARY}.new`;
  if (Bun.main.startsWith("/$bunfs/")) copyFileSync(process.execPath, next);
  else {
    const build = await run(["bun", "build", "--compile", join(import.meta.dir, "cli.ts"), "--outfile", next], 300_000, { cwd: dirname(SERVICE_BINARY) });
    if (build.code !== 0) throw new Error(`bun build failed: ${build.err.trim()}`);
  }
  renameSync(next, SERVICE_BINARY);
  mkdirSync(dirname(LINK), { recursive: true });
  if (!linked) symlinkSync(SERVICE_BINARY, LINK);
  mkdirSync(dirname(PLIST), { recursive: true });
  writeFileSync(
    PLIST,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(SERVICE_BINARY)}</string><string>serve</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>MESSAGING_MCP_HOME</key><string>${xml(p.home)}</string>
    <key>PATH</key><string>${SERVICE_PATH}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardErrorPath</key><string>${xml(p.serviceLog)}</string>
</dict>
</plist>
`,
  );
  console.log(`Installed ${SERVICE_BINARY}, linked from ${LINK}\nWrote ${PLIST}`);
  if (!onPath()) console.log(`${dirname(LINK)} is not on your PATH. Add it: echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc`);
  if (!values["no-load"]) {
    await run(["launchctl", "bootout", `${DOMAIN}/${LABEL}`], 30_000);
    const load = await run(["launchctl", "bootstrap", DOMAIN, PLIST], 30_000);
    if (load.code !== 0) throw new Error(`launchctl bootstrap failed: ${load.err.trim()}`);
    console.log(`Loaded ${LABEL}.`);
  }
  if (servicesOf(p).imessage)
    console.log(`\nGrant the service binary, not your terminal. Grants reset when the binary changes, so repeat them after each install.\n${grantSteps(SERVICE_BINARY).map((step) => `- ${step}`).join("\n")}`);
  console.log(`\nNext: ${cmd("doctor")}`);
}

function resolve([effectId, answer]: string[]) {
  if (!effectId || (answer !== "sent" && answer !== "not-sent")) throw new Error("usage: messaging-mcp resolve <effect_id> sent|not-sent");
  const db = openSendLog(paths().log);
  const { changes } = db.run(
    `UPDATE sends SET status = ?, condition = NULL, settled_at = ? WHERE effect_id = ? AND status = 'requested' AND ${UNKNOWN}`,
    [answer === "sent" ? "succeeded" : "failed", new Date().toISOString(), effectId, inFlightCutoff()],
  );
  const running = !changes && db.query("SELECT 1 FROM sends WHERE effect_id = ? AND status = 'requested'").get(effectId);
  db.close();
  if (running) throw new Error(`${effectId} is still being sent. Wait ${(SEND_TIMEOUT_MS + 10_000) / 1000} s, then run messaging-mcp doctor again.`);
  if (!changes) throw new Error(`${effectId} is not an unknown send. Run messaging-mcp doctor to list them.`);
  console.log(`Marked ${effectId} ${answer}.`);
}

const USAGE = `usage:
  messaging-mcp serve
  messaging-mcp setup [--contact <id>=<label>]... [--remove <id>]... [--sending on|off] [--max-sends-per-hour <n>]
                     [--contacts-tool on|off] [--recent-incoming on|off] [--send-policy allowlist|approve|open]
                     [--approval-command '<JSON argv list>'|'[]'] [--service imessage|whatsapp|signal=on|off]...
                     [--whatsapp] [--signal]
  messaging-mcp doctor [--json]
  messaging-mcp mcp
  messaging-mcp resolve <effect_id> sent|not-sent
  messaging-mcp install-service [--no-load]`;

if (import.meta.main) {
  const [command, ...rest] = Bun.argv.slice(2);
  const usage = (code: number) => {
    (code ? console.error : console.log)(USAGE);
    process.exit(code);
  };
  if ([command, ...rest].some((arg) => arg === "--help" || arg === "-h")) usage(0);
  // serve and mcp take nothing; resolve takes two plain words. Anything else is a mistake, never ignored.
  if ((command === "serve" || command === "mcp") && rest.length) usage(64);
  if (command === "resolve" && rest.some((arg) => arg.startsWith("-"))) usage(64);
  // setup with no flags prompts, which needs a terminal.
  if (command === "setup" && !rest.length && !process.stdin.isTTY) usage(64);
  try {
    if (command === "serve") await serve();
    else if (command === "setup") await setup(rest);
    else if (command === "doctor") process.exit(await doctor(rest));
    else if (command === "install-service") await installService(rest);
    else if (command === "resolve") resolve(rest);
    else if (command === "mcp") bridge(paths().socket, `The user starts it with ${startCommand()}, then runs ${cmd("doctor")}.`);
    else usage(64);
  } catch (error) {
    console.error(`messaging-mcp: ${(error as Error).message}`);
    if (String((error as { code?: string }).code).startsWith("ERR_PARSE_ARGS")) usage(64);
    process.exit(1);
  }
}
