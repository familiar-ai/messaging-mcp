import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BackendError, handleOf, isObject, parseContactId, parseJson, type Backend, type RawIncoming, type SendOutcome } from "./messages";

/** A send that outlives this is reported as unknown, never as not sent. */
export const SEND_TIMEOUT_MS = Number(process.env.MESSAGING_MCP_SEND_TIMEOUT_MS) || 90_000;

/** `started` is false when the program could not be spawned at all, so it did nothing. */
export async function run(argv: string[], timeoutMs: number, opts?: { cwd?: string; input?: string }) {
  let proc;
  try {
    proc = Bun.spawn(argv, { cwd: opts?.cwd, stdin: opts?.input === undefined ? "ignore" : new Blob([opts.input]), stdout: "pipe", stderr: "pipe", timeout: timeoutMs, killSignal: "SIGKILL" });
  } catch {
    return { out: "", err: "", code: -1, started: false };
  }
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code, started: true };
}

/** Never let the CLI's stderr or a JSON parser error out: either can quote message text. */
async function read(argv: string[], name: string) {
  const { out, code } = await run(argv, 30_000);
  if (code !== 0) throw new BackendError(`${name} failed with exit code ${code}.`);
  return out;
}

const lines = (out: string) => out.split("\n").filter((line) => line.trim()).map(parseJson);
const isTime = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

// Shapes read from imsg 0.21.0 source: ChatPayload and MessagePayload in Sources/imsg/OutputModels.swift.
type ImsgChat = { id: number; identifier: string; service: string; is_group: boolean; last_message_at: string };
const isImsgChat = (v: unknown): v is ImsgChat =>
  isObject(v) && Number.isInteger(v.id) && typeof v.identifier === "string" && typeof v.service === "string" &&
  typeof v.is_group === "boolean" && isTime(v.last_message_at);
type ImsgMessage = { sender: string; is_from_me: boolean; text: string; created_at: string; attachments: unknown[]; is_reaction?: boolean; unsent_at?: string };
const isImsgMessage = (v: unknown): v is ImsgMessage =>
  isObject(v) && typeof v.sender === "string" && typeof v.is_from_me === "boolean" && typeof v.text === "string" &&
  isTime(v.created_at) && Array.isArray(v.attachments);

export function imessageBackend(imsg: string): Backend {
  return {
    async recent(since, limit) {
      let dropped = 0;
      const items: RawIncoming[] = [];
      const chats = lines(await read([imsg, "chats", "--limit=50", "--no-contacts", "--json"], "imsg chats"));
      for (const chat of chats) {
        if (!isImsgChat(chat)) {
          dropped++;
          continue;
        }
        if (Date.parse(chat.last_message_at) < since.getTime()) continue;
        const history = await read(
          [imsg, "history", `--chat-id=${chat.id}`, `--start=${since.toISOString()}`, `--limit=${limit}`, "--no-contacts", "--json"],
          "imsg history",
        );
        // 1:1 only when imsg says so and the chat identifier and the sender are the same plain handle.
        const handle = chat.is_group === false && chat.service === "iMessage" ? parseContactId(`imessage:${chat.identifier}`) : undefined;
        for (const message of lines(history)) {
          if (!isImsgMessage(message)) {
            dropped++;
            continue;
          }
          if (message.is_from_me || message.is_reaction || message.unsent_at) continue;
          const sender = parseContactId(`imessage:${message.sender}`);
          const isPrivate = handle !== undefined && sender === handle;
          items.push({
            contact_id: isPrivate ? handle : `imessage:chat:${chat.id}`,
            received_at: message.created_at,
            text: message.text || (message.attachments.length ? "[attachment]" : ""),
            private: isPrivate,
          });
        }
      }
      return { items, dropped };
    },
    async send(contact, text): Promise<SendOutcome> {
      const { out, err, code, started } = await run(
        [imsg, "send", `--to=${handleOf(contact)}`, `--text=${text}`, "--service=imessage", "--json"],
        SEND_TIMEOUT_MS,
      );
      if (!started) return { delivery: "not_sent", condition: "CliUnavailable" };
      if (code === 0 && lines(out).some((line) => isObject(line) && line.status === "sent")) return { delivery: "sent" };
      // DeliveryFailure.description in IMsgCore/DeliveryFailure.swift names the disposition; only not_started proves nothing was sent.
      if (code !== 0 && err.includes("(not_started)"))
        return { delivery: "not_sent", condition: /-1743|not authori[sz]ed/i.test(err) ? "PermissionRequired" : null };
      return { delivery: "unknown" };
    },
  };
}

// Shapes read from wacli 0.26.0 source: the envelope in internal/out/out.go (errors go to stderr),
// store.Message in internal/store/types.go (no JSON tags, so Go field names), send text in cmd/wacli/send.go.
type WacliMessage = { ChatJID: string; MsgID: string; SenderJID: string; Timestamp: string; FromMe: boolean; Text: string; DisplayText: string; MediaType: string; ReactionEmoji: string; Revoked: boolean };
const isWacliMessage = (v: unknown): v is WacliMessage =>
  isObject(v) && typeof v.ChatJID === "string" && typeof v.MsgID === "string" && typeof v.SenderJID === "string" && isTime(v.Timestamp) && typeof v.FromMe === "boolean" &&
  typeof v.Text === "string" && typeof v.DisplayText === "string" && typeof v.MediaType === "string" &&
  typeof v.ReactionEmoji === "string" && typeof v.Revoked === "boolean";
const textOf = (m: WacliMessage) => m.Text || m.DisplayText || (m.MediaType ? `[${m.MediaType}]` : "");
const envelope = (out: string) => {
  const value = parseJson(out.trim());
  return isObject(value) && typeof value.success === "boolean" ? value : undefined;
};

export function whatsappBackend(wacli: string, store: string): Backend {
  const base = [wacli, `--store=${store}`, "--json"];
  return {
    async recent(since, limit, allowlisted) {
      const list = async (filter: string[]) => {
        const reply = envelope(
          await read([...base, "--read-only", "messages", "list", "--from-them", ...filter, `--after=${since.toISOString()}`, `--limit=${limit}`], "wacli messages list"),
        );
        // An empty result is "messages": null, a nil Go slice (ListMessages in internal/store/retrieval.go).
        const messages = isObject(reply?.data) ? reply.data.messages : undefined;
        if (!reply?.success || (messages !== null && !Array.isArray(messages))) throw new BackendError("wacli messages list returned an unrecognized reply.");
        return (messages ?? []) as unknown[];
      };
      let dropped = 0;
      const byId = new Map<string, RawIncoming>();
      for (const m of await list([])) {
        if (!isWacliMessage(m)) {
          dropped++;
          continue;
        }
        if (m.FromMe || m.ReactionEmoji || m.Revoked) continue;
        const chat = parseContactId(`whatsapp:${m.ChatJID}`);
        byId.set(m.MsgID, {
          contact_id: chat ?? `whatsapp:${m.ChatJID}`,
          received_at: new Date(m.Timestamp).toISOString(),
          text: textOf(m),
          private: chat !== undefined && parseContactId(`whatsapp:${m.SenderJID}`) === chat,
        });
      }
      // `--chat=<phone JID>` also returns the rows wacli stored under that contact's @lid JID ("LID mapping" in docs/messages.md),
      // so each allowlisted contact's own chat is read once more and its rows are attributed through wacli's mapping.
      for (const contact of allowlisted) {
        const jid = handleOf(contact);
        for (const m of await list([`--chat=${jid}`])) {
          if (!isWacliMessage(m) || m.FromMe || m.ReactionEmoji || m.Revoked) continue;
          if (m.ChatJID !== jid && !m.ChatJID.endsWith("@lid")) continue;
          byId.set(m.MsgID, { contact_id: contact, received_at: new Date(m.Timestamp).toISOString(), text: textOf(m), private: true });
        }
      }
      return { items: [...byId.values()], dropped };
    },
    async send(contact, text): Promise<SendOutcome> {
      const { out, err, code, started } = await run([...base, "send", "text", `--to=${handleOf(contact)}`, `--message=${text}`, "--no-preview"], SEND_TIMEOUT_MS);
      if (!started) return { delivery: "not_sent", condition: "CliUnavailable" };
      const reply = envelope(out);
      if (code === 0 && reply?.success === true && isObject(reply.data) && reply.data.sent === true) return { delivery: "sent" };
      const failure = envelope(err);
      const error = code !== 0 && failure?.success === false && typeof failure.error === "string" ? failure.error : "";
      // Both errors happen before wacli connects: App.EnsureAuthed and lock.ErrLocked with no running sync to delegate to.
      if (error.startsWith("not authenticated")) return { delivery: "not_sent", condition: "AuthorizationRequired" };
      if (error.includes("store locked")) return { delivery: "not_sent", condition: null };
      return { delivery: "unknown" };
    },
  };
}

/** True only when wacli reports a paired session. `session.db` alone is not proof: `auth status` creates it. */
export async function whatsappPaired(wacli: string, store: string) {
  const { out, code } = await run([wacli, `--store=${store}`, "--read-only", "--json", "auth", "status"], 30_000);
  const reply = envelope(out);
  return code === 0 && reply?.success === true && isObject(reply.data) && reply.data.authenticated === true;
}

/**
 * The linked accounts in signal-cli's data directory, read from data/accounts.json as signal-cli writes it after `link`.
 * Only this service's own data directory is read, never Signal's message or contact store.
 */
export function signalAccounts(dataDir: string): string[] {
  try {
    const accounts = (JSON.parse(readFileSync(join(dataDir, "data", "accounts.json"), "utf8")) as { accounts?: unknown }).accounts;
    return Array.isArray(accounts) ? accounts.map((a) => (isObject(a) ? a.number : undefined)).filter((n): n is string => typeof n === "string" && /^\+[1-9]\d{6,14}$/.test(n)) : [];
  } catch {
    return [];
  }
}

// signal-cli -o json send prints {"timestamp", "results": [{"recipientAddress", "type"}]} before it exits, also on failure
// (SendMessageResultUtils.outputResult). With no SUCCESS it exits 4 when every failure is an untrusted identity, 5 when every
// failure is a rate limit or a CAPTCHA proof, else 1 (exit codes in man/signal-cli.1.adoc). Each pair below is the server or
// signal-cli refusing this recipient; NETWORK_FAILURE or any other exit may have reached Signal, so it is unknown.
const SIGNAL_REFUSALS: Record<string, number> = { UNREGISTERED_FAILURE: 1, IDENTITY_FAILURE: 4, RATE_LIMIT_FAILURE: 5 };

export function signalBackend(signalCli: string, dataDir: string): Backend {
  return {
    async send(contact, text): Promise<SendOutcome> {
      // With two accounts linked, picking one could send from the wrong number.
      const [account, ...more] = signalAccounts(dataDir);
      if (!account || more.length) return { delivery: "not_sent", condition: account ? "SignalAccountAmbiguous" : "AuthorizationRequired" };
      // Text goes on stdin so it can never be parsed as an option or appear in argv.
      const { out, code, started } = await run(
        [signalCli, "--config", dataDir, "-o", "json", "-a", account, "send", "--message-from-stdin", handleOf(contact)],
        SEND_TIMEOUT_MS,
        { input: text },
      );
      if (!started) return { delivery: "not_sent", condition: "CliUnavailable" };
      const reply = parseJson(out.trim());
      const types = isObject(reply) && Array.isArray(reply.results) ? reply.results.map((r) => (isObject(r) ? r.type : undefined)) : [];
      if (code === 0 && types.length && types.every((type) => type === "SUCCESS")) return { delivery: "sent" };
      if (types.length && types.every((type) => SIGNAL_REFUSALS[type as string] === code)) return { delivery: "not_sent", condition: null };
      return { delivery: "unknown" };
    },
  };
}
