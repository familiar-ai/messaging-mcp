# messaging-mcp design

Why the code is built the way it is. Setup, configuration and limits are in [README.md](README.md).

## Why a separate launchd service

macOS gives Full Disk Access (`chat.db`) and Automation (Messages) to the "responsible" application of a process, and child processes inherit it. If an MCP client started the server itself, the grants would belong to the terminal or the agent app, and every shell the agent ran could read all messages and send with no policy.

A LaunchAgent is its own responsible process. The grants stay on the service binary, and an agent reaches Messages only through the socket, where the policy is enforced. For the same reason `wacli sync --follow` can run all the time, which a per-session process could not do.

Three TCC assumptions are not tested on a real Mac. `bun probe/tcc-probe.ts` tests them in 8 steps and sends no message:

1. A LaunchAgent is its own responsible process, and its `imsg` child uses its grants.
2. A request that arrives over a Unix socket does not move the grant check to the client.
3. An ad-hoc signed `bun build --compile` binary loses its grants when it is rebuilt. A Developer ID signature may keep them. Until this is known, `install-service` tells the owner to grant again after each install, and every other fix names `launchctl kickstart`, or `launchctl bootstrap` when the service is not loaded. Both keep the binary.

## Socket and bridge

- **Claim the socket before the send log (tested).** At start the service marks each leftover `requested` row unknown. A second instance must fail on the live socket first, or it would mark the live instance's in-flight sends unknown.
- **Replay `initialize` on reconnect (tested).** The service keeps client capabilities, such as elicitation, per connection. After a service restart the bridge opens a new connection on the next request, replays the client's `initialize` and `notifications/initialized`, and drops the reply to the replay.
- **Random elicitation ids (tested).** Ids that count from 1 per connection would let an answer to a dialog from before a restart approve a different message.

## Backends resolve on each call

The service looks up `imsg`, `wacli` and `signal-cli` on every call, on the fixed PATH in the plist. A CLI installed or paired after the service started then works at once. Doctor and setup look up on the same PATH, so they find the binaries the service runs. The start does not wait on a WhatsApp pairing check. A loop checks every 30 s whether WhatsApp is on and paired, and starts or stops `wacli sync --follow` to match. The grant check and the sync loop treat a missing or invalid policy file as every service off. The grant check runs only when iMessage is on, so a WhatsApp-only or Signal-only owner never sees the Automation prompt.

## Three delivery states

- **No row while approval is open.** An open prompt lives only in memory, so a crash while waiting cannot send and leaves no row that blocks the contact.
- **A `requested` row before the CLI starts (tested with `SIGKILL`).** A crash after the CLI started never causes a resend. The next start marks the row unknown.
- **Why three states.** With two, a timeout or a crash forces a wrong answer. `not_sent` invites a double send, and `sent` is false when nothing went out. `unknown` blocks the contact until the owner checks and runs `resolve`, so a person confirms before more messages go to that recipient.
- **Send log.** SQLite in WAL mode with a 5 s busy timeout, so doctor can read during a send and a short lock does not turn a sent message into `unknown`.
- **Why `approval_command` wins over elicitation.** A program the owner configured does not depend on the MCP client.

## Signal

- Unlisted Signal contacts must be phone numbers under `approve` and `open`: a UUID tells the owner nothing about who gets the message.
- With more than one account in `accounts.json`, the service refuses to pick one, so it never sends from the wrong number.

## Assumed CLI behavior (not tested against the real CLIs)

The delivery rules follow output shapes read from the source of `imsg` 0.21.0, `wacli` 0.26.0 and `signal-cli` (`SendMessageResultUtils` and its man page). They assume that:

- These formats stay the same.
- Signal refused the message on `UNREGISTERED_FAILURE` with exit 1, `IDENTITY_FAILURE` with 4 and `RATE_LIMIT_FAILURE` with 5. Any other mix of result and exit code reads `unknown`.
- Sends keep working without `signal-cli receive`.
- `signal-cli link` prints its `sgnl://` URI on stdout before it waits for the phone.

## Security boundary

- **No text or stderr leaks by construction.** Backend reads throw only `BackendError` with fixed text. CLI stderr and JSON parser errors, which can quote message text, never reach the agent or the service log. This is not asserted on the log file.
- **An agent with a shell.** Real isolation needs the service under a separate macOS user, or a policy file signed with a key the agent cannot reach. Neither is built. Client rules such as `permissions.deny` are assumed to hold in every permission mode.

## Rejected options

- **A stdio MCP server that holds the grants:** the grants would go to the agent app and to every shell the agent runs.
- **Sends applied by the host:** every host would need a schema, an applier and result tools. It gives no stronger boundary against an agent with a shell, still needs MCP for reads, and cannot send and report in one turn.
- **Policy only in the MCP client:** each client has different rules, and an agent with a shell gets past most of them. Policy in the service that holds the grants covers every client the same way.
