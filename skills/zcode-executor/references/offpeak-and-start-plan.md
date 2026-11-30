# Off-peak dispatch and Start Plan dispatch (zcode-executor detailed reference)

The entry pointer is in the "Off-peak dispatch" section of SKILL.md; what follows is the full detail — read it when you are dealing with these two dispatch modes.

## Off-peak dispatch

Off-peak dispatch runs turns on the free off-peak compute of a Coding Plan subscription and does not use plan quota; the cost is taking a ticket and queueing first — the start time is decided by the server and cannot be estimated.
Acceptance, rework and suspensions work exactly like a normal dispatch. Older versions lack this feature: if `send` reports "不认识的参数 --offpeak" ("unrecognized argument --offpeak"), use a normal dispatch instead.

**When to use**: a dispatch defaults to normal; whether to go off-peak is the user's informed choice.

- Before the first dispatch in each conversation, run `zcode-executor quota` once (zero quota, takes no ticket) and tell the user in one sentence: this one goes out as a normal dispatch;
  they can also switch to off-peak dispatch (free compute from the Coding Plan subscription; the start time is decided by the server and cannot be estimated), this tool has taken tickets N times today
  (about 3 per day; App usage does not count), and whether a ticket can be taken right now (if not, give the time when one can be taken again).
- After saying that, **continue with the normal dispatch right away; don't stop and wait for an answer**. If the user replies that they want off-peak: don't touch the normal dispatch already sent; for later new tasks, open another session per "How to use it"
  and send with `--offpeak`; for rework in the original session, wait for the previous dispatch to finish and then send `--offpeak`.
- Only send `--offpeak` after the user explicitly chose off-peak. Rework also defaults to a normal dispatch; off-peak is only offered as an option.
- When the `quota` verdict is not "normal":
  - "not applicable" (not logged in, team edition): don't offer the off-peak option again in this conversation;
  - the output says "接口变了" ("interface changed") (exit code 1): handle it per the "the off-peak interface may have changed" row in the table below;
  - any other exit code 1 (the reason is on stderr, for example an old version that doesn't know the quota command) or "暂时不可用" ("temporarily unavailable"): tell the user that off-peak status cannot be checked right now, and dispatch normally as usual.
- Later dispatches in the same conversation: don't run `quota` again and don't bring up off-peak; only run it again if the user asks about off-peak, or right before sending `--offpeak`.

**How to use it**: off-peak dispatch requires the session to be idle (no runner, empty queue). For new tasks, open a separate session with its own execution copy and dispatch there;
for rework, the previous dispatch has already finished, so send `send <id> … --offpeak` directly in the original session, keeping the context. One execution copy pairs with exactly one session.

```bash
WT2=~/.zcode-executor/worktrees/<repo-name>-offpeak
git -C <main-repo-absolute-path> worktree add "$WT2" -b task/T-xxx     # Put the task file inside $WT2
zcode-executor new --cwd "$WT2" --title T-xxx-offpeak --tier fast --json
zcode-executor send <id> "Execute tasks/T-xxx.md" --task "$WT2/tasks/T-xxx.md" --offpeak   # Returns right after the ticket: "已取号，排第 N 位" ("ticket taken, position N in the queue")
zcode-executor status <id>    # Queue position; running or finished
```

- It returns immediately after the ticket, and the queue wait can be long: if you need the result, start `follow` as a background task (`run_in_background`), and don't pass `--wait` with an off-peak dispatch.
- Free tickets: about 3 per day, reset at local midnight (measured 2026-09-28); one off-peak dispatch can use up to 3 tickets in the worst case. Don't take tickets repeatedly just to probe.
- The turn's `--timeout` (default 3600 seconds) counts from the moment the turn starts running and includes suspension time: for off-peak turns that will wait for approval, give a more generous `--timeout`.
- Expired or invalidated tickets are re-taken automatically by the runner, at most 3 tickets, and it ends with exit code 4 when they are used up. When it ends with exit code 4, run `status <id>` first:
  if there is an "闲时：投递 … 没收尾" ("off-peak: dispatch … never wrapped up") line, use `--resume` (see below); if not, treat it as a normal turn failure — the changes stay in the execution copy.
- Suspensions: answer them as soon as you can (see the "Exit code 5" section of SKILL.md); off-peak turns can also require approvals. Once a ticket starts running it runs for at most 3 hours; whether a long suspension invalidates the ticket is unverified.
- `--steer` only works once the turn has started running. `cancel` and re-dispatching while queueing takes a new ticket and re-queues, and uses up one free-ticket use; for small direction changes, wait for the turn to start and then `--steer`.

**Exit code 2: refused before or while taking a ticket** — handle it by the reason in the error:

| What the error says | What you should do |
| --- | --- |
| The session is not idle, and you just `cancel`ed | Wait a few seconds; re-dispatch to the same session once `status` no longer shows a runner |
| The session is not idle, a normal dispatch is running | Wait for it to finish; or create another execution copy and `new` another session |
| The session's model is not in the off-peak model table (the error lists the table) | Use `zcode-executor models` to see which tier got one of those models, and `new` a session with that `--tier` |
| Not logged in, team edition not supported, no off-peak eligibility | Tell the user: off-peak requires being logged into an individual Coding Plan subscription account in the ZCode App |
| Quota used up, a ticket can be taken again after <time> | Tell the user that time; for urgent work switch to a normal dispatch |
| The off-peak service is temporarily unavailable / cannot reach the off-peak service | Dispatch again later, or switch to a normal dispatch |
| The off-peak interface may have changed | Run `zcode-executor doctor --offpeak`, relay the verdict to the user, and use a normal dispatch this time |
| Dispatch … never wrapped up, the runner is gone | See "What to do when something goes wrong" below |

**What to do when something goes wrong**: go by the "闲时：投递 … 没收尾，runner 已不在" ("off-peak: dispatch … never wrapped up, the runner is gone") line in `status`; a phase of `exited` by itself is just a normal finish, nothing to recover.

- That line is present (the turn exited or the runner is gone) → `zcode-executor send <id> --offpeak --resume`.
  It only restarts a runner to continue that dispatch; it does not take a new ticket and takes no body or `--task`.
- You don't want it anymore → `zcode-executor cancel <id>`; the ticket is settled automatically at any stage.
- If `status` shows "闲时：号 … 未结算" ("off-peak: ticket … unsettled") → tell the user the ticket numbers; the server failed to settle those tickets.

**Health check**: `zcode-executor doctor --offpeak` checks only the off-peak interface and costs no quota (it does touch the network, starting a fake-ticket turn).
Only exit code 1, "接口变了" ("interface changed"), needs action: the reason is on stderr — tell the user the off-peak route is down for now and dispatch normally. "暂时不可用" ("temporarily unavailable") and "not applicable" exit 0; just relay that line to the user.

If the user wants a periodic check, suggest they hang it on their own cron (this tool does not run it automatically). Cron's PATH is short: use absolute paths for node and the script;
stdout always has one verdict line — discard it and look only at the exit code and stderr:

```cron
0 9 * * * /absolute/path/node /absolute/path/bin/zcode-executor doctor --offpeak >/dev/null
```

When the App version differs from the verified version, stderr gains one warning line per run; each run also leaves one self-check session in the zcode CLI's session store that the App cannot see, so don't run it too often (once a day is enough).

## Start Plan dispatch

Start Plan is another subscription tier inside the ZCode App. `send <id> <body> --start-plan` makes **this turn** use Start Plan quota;
everything else is exactly like a normal dispatch: it starts immediately, there is no ticket, it does not monopolize the session, and acceptance is unchanged. `--offpeak` and `--start-plan` are mutually exclusive,
and `--steer` cannot interject into a start-plan dispatch (it is a fresh dispatch). (On 2026-09-29 it broke because an Aliyun captcha was unavailable on headless hosts;
the server removed the captcha on 2026-10-09 and it recovered.)

- The model table follows the ZCode App's built-in config (a refusal is exit code 2 and the error lists the table); if the session's model is not in it, create a new session with another `--tier`.
- One session can mix both: some dispatches carry `--start-plan` and some don't; they don't affect each other, and a failure does not affect later normal dispatches.
