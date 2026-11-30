# 03 · Off-peak dispatch and Start Plan

> The full operation manual is in [../offpeak-and-start-plan.md](../offpeak-and-start-plan.md); this document is the behavior contracts and Gotchas from the Feature Map's point of view.

## Off-peak dispatch (--offpeak)

Runs turns on the free off-peak compute of a Coding Plan subscription without using plan quota; the cost is taking a ticket and queueing first — the start time is decided by the server and cannot be estimated.

**Behavior contract**:

1. Returns immediately after the ticket ("send: took a ticket, queued in position N (off-peak dispatch <id>)") — for an off-peak dispatch **don't pass `--wait`**; wait for the result with a background `follow`.
2. Free tickets: about 3 per day, reset at local midnight; one dispatch can burn up to 3 tickets in the worst case (expired tickets are re-taken automatically by the runner). **Don't take tickets repeatedly just to probe**.
3. `--timeout` (default 3600s) counts from when the turn starts running and **includes suspension time** — give off-peak turns that will need approval a wider window.
4. The session must be idle (no runner, empty queue): new tasks get a new session with a dedicated execution copy; rework waits in the original session for the previous dispatch to finish and is sent there.
5. `--offpeak` is mutually exclusive with `--start-plan` and `--steer`. `cancel` and re-dispatching while queueing takes a new ticket and re-queues — for small direction changes, wait for the turn to start and then `--steer`.

**Incident recovery**:

- If `status` shows "off-peak: dispatch … was left unclosed and the runner is gone" → `send <id> --offpeak --resume` (no new ticket, no body/task).
- `cancel` settles the ticket automatically at any stage.

## Start Plan (--start-plan)

Makes **this turn** use Start Plan quota; everything else matches a normal dispatch: starts immediately, no ticket, does not monopolize the session.

**JWT mechanism (decision D21)**: the Start Plan credentials are obtained by a reverse request, `interaction/requestProviderRuntimeHeaders`, that `zcode app-server` sends to `zcode-executor`; the latter returns the decrypted `zcodejwttoken` in memory (`{headersApplied: true, requestAuth: {apiKey: <JWT>}}`, no extra headers). Security boundary: **the JWT only ever lives in memory and in the JSON-RPC response, never on disk**; error messages and return values carry no credential values. The interface and the key names are App-private implementation — if they change, this route breaks; normal dispatch is unaffected.

## Gotchas

1. **`quota` is a zero-quota query**; it takes no ticket — run it once before the first dispatch in each conversation to inform the user; after "not applicable" (team edition/not logged in), don't bring up off-peak again in that conversation.
2. **Exit code 1, "API changed"**: run `doctor --offpeak`, relay the verdict to the user, and use a normal dispatch this time.
3. **When it ends with exit code 4, check `status` first**: if there is an "off-peak: dispatch … was left unclosed" line, use `--resume`; otherwise treat it as a normal failure — the changes are still in the execution copy and are not lost.
4. **Queue-waiting suspensions need human approval**: whether a dragged-out approval invalidates the ticket is unverified — answer suspensions promptly.
5. A once-a-day cron health check is enough: every self-check leaves one record in the session store that the App cannot see.
