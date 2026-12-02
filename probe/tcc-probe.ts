#!/usr/bin/env bun
// TCC experiment from DESIGN.md. Sends no message.
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

const LABEL = "com.familiar.messaging-mcp-probe";
const HOME = join(homedir(), ".messaging-mcp-probe");
const SOCKET = join(HOME, "probe.sock");
const PLIST = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const CHAT_DB = join(homedir(), "Library", "Messages", "chat.db");
const domain = `gui/${userInfo().uid}`;
const sh = (argv: string[]) => {
  const out = Bun.spawnSync(argv, { stdin: "ignore" });
  return { code: out.exitCode, text: `${out.stdout}${out.stderr}`.trim() };
};

function probe() {
  let chat_db: string;
  try {
    const db = new Database(CHAT_DB, { readonly: true });
    chat_db = `count=${db.query<{ n: number }, []>("SELECT count(*) AS n FROM message").get()!.n}`;
    db.close();
  } catch (error) {
    chat_db = `error: ${(error as Error).message}`;
  }
  const osa = sh(["/usr/bin/osascript", "-e", 'tell application "Messages" to get name']);
  return { pid: process.pid, binary: process.execPath, chat_db, osascript: osa.code === 0 ? osa.text : `error: ${osa.text}` };
}

function serve() {
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  rmSync(SOCKET, { force: true });
  createServer((conn) => conn.end(`${JSON.stringify(probe())}\n`)).listen(SOCKET, () => chmodSync(SOCKET, 0o600));
  console.error(`tcc-probe ${process.pid} on ${SOCKET}`);
}

function install(sign?: string) {
  uninstall();
  const binary = join(HOME, `build-${Date.now()}`, "tcc-probe");
  const build = sh(["bun", "build", "--compile", import.meta.path, "--outfile", binary]);
  if (build.code !== 0) throw new Error(build.text);
  if (sign) {
    const signed = sh(["codesign", "--force", "--options", "runtime", "--sign", sign, binary]);
    if (signed.code !== 0) throw new Error(signed.text);
  }
  writeFileSync(PLIST, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${binary}</string><string>serve</string></array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>${join(HOME, "probe.log")}</string>
</dict></plist>
`);
  const load = sh(["launchctl", "bootstrap", domain, PLIST]);
  if (load.code !== 0) throw new Error(load.text);
  console.log(`Loaded ${binary}\nSigning: ${sh(["codesign", "-dv", binary]).text.split("\n").find((l) => l.startsWith("Signature")) ?? "unknown"}`);
  console.log(`Grant Full Disk Access and Automation > Messages to exactly this path, then: launchctl kickstart -k ${domain}/${LABEL}`);
}

function uninstall() {
  sh(["launchctl", "bootout", `${domain}/${LABEL}`]);
  rmSync(PLIST, { force: true });
}

const STEPS = `TCC experiment. Write down each "Record" line.
"Agent host" below means the app that runs your agent: your terminal, or the agent's desktop app.

1. Build and load the probe:  bun probe/tcc-probe.ts install
   Record: the binary path it prints.
2. System Settings > Privacy & Security > Full Disk Access > + > that binary.
   Then: launchctl kickstart -k ${domain}/${LABEL}   (macOS asks once for Automation > Messages: click Allow)
   Check: nc -U ${SOCKET}   shows chat_db count=... and osascript "Messages".
3. Remove the agent host from Full Disk Access and from Automation (System Settings > Privacy & Security, both pages).
   Then quit and restart the agent host.
4. In an agent session, ask the agent to run:  sqlite3 ~/Library/Messages/chat.db 'select count(*) from message'
   Record: the exact output. Expected: "authorization denied".
5. Ask the agent to run:  osascript -e 'tell application "Messages" to get name'
   Record: the output, and whether a prompt appeared and which app it names. Expected: error -1743 or a prompt naming the agent host.
6. Ask the agent to run:  nc -U ${SOCKET}
   Record: the JSON line. Expected: chat_db count=... and osascript "Messages".
7. Find the probe pid in that JSON line, then run:  sudo launchctl procinfo <pid> | grep -i responsible
   Record: the responsible pid and path. Expected: the probe itself, not the agent host or the agent.
8. Reinstall at a new path and repeat step 6, twice:
   a. bun probe/tcc-probe.ts install                 (ad-hoc signed)
   b. bun probe/tcc-probe.ts install --sign "Developer ID Application: <your team>"
   Record for each: does step 6 still show count=... without a new grant? Do the Settings entries still point at the old path?

Clean up: bun probe/tcc-probe.ts uninstall, remove the probe from both Settings pages, rm -rf ${HOME}, and re-grant the agent host if you need it.`;

const [command, flag, value] = Bun.argv.slice(2);
if (command === "serve") serve();
else if (command === "install") install(flag === "--sign" ? value : undefined);
else if (command === "uninstall") uninstall();
else console.log(STEPS);
