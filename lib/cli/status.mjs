// lib/cli/status.mjs — the status subcommand (shell layer): a read-only snapshot of runs/<id>/ and
// the registry, non-blocking, zero tokens. Phase judgment uses lib/runs's phaseOf; tool call merging
// and summaries share lib/tool-summary.mjs (SPEC-watch-pane B).
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { ExecutorError } from '../errors.mjs';
import { loadConfig } from '../config.mjs';
import { phaseOf, readLast, readState, runsDirOf, tailEvents } from '../runs.mjs';
import { getSession, sessionModeOf } from '../registry.mjs';
import { PATH_TOOLS, parseTurn, toolSummary } from '../tool-summary.mjs';
import { offPeakLines, parseFlags, planApprovalHint, planTextLines, readPendingChecked, repoOf } from './common.mjs';
import { readOffPeak } from '../offpeak-send.mjs';
import { investigateSteerHint, proofSummaryOf } from '../proof.mjs';

export async function run(argv) {
  const flags = parseFlags(argv, { value: ['--tools'], boolean: ['--json'] });
  const id = flags.positional[0];
  const { json, tools: toolsN } = flags;
  if (id === undefined) throw new ExecutorError('missing the session id. Usage: status <id> [--tools N] [--json]', 1);
  let toolCount = 5;
  if (toolsN !== undefined) {
    toolCount = Number(toolsN);
    if (!Number.isInteger(toolCount) || toolCount <= 0) {
      throw new ExecutorError(`--tools takes a positive integer, got: ${toolsN}`, 1);
    }
  }
  const config = loadConfig();
  const entry = getSession(config.home, id); // not in the registry → throws 2

  const dir = runsDirOf(config.home, id);
  const phase = phaseOf(config.home, id);
  const state = readState(config.home, id);
  const last = readLast(config.home, id);
  const pending = readPendingChecked(path.join(dir, 'pending.json')); // bad JSON gets a clear error
  const queue = existsSync(path.join(dir, 'queue'))
    ? readdirSync(path.join(dir, 'queue')).filter((f) => f.endsWith('.json')).length
    : 0;
  const events = tailEvents(config.home, id, { fromOffset: 0 }).events;
  // Call merging shares lib/tool-summary.mjs (SPEC-watch-pane B): the source is still the whole
  // event file (not limited to this turn),
  // and after merging into per-call records we go back to the event lines to fetch. result/batch
  // lines carry no toolName and are looked back up by toolCallId;
  // lines that cannot be looked up and carry no toolName of their own are skipped. Lines without an
  // id use the line's own input (same as the old behavior)
  const { calls } = parseTurn(events, { cwd: entry.cwd });
  const callById = new Map();
  for (const call of calls) {
    if (call.toolCallId !== null) callById.set(call.toolCallId, call);
  }
  const tools = events
    .filter((e) => e.type === 'tool.updated')
    .map((e) => {
      const p = e.payload ?? {};
      const call = p.toolCallId !== undefined ? callById.get(p.toolCallId) : undefined;
      const toolName = p.toolName ?? call?.toolName ?? null;
      if (!toolName) return null;
      // file still only carries the basename for the Write/Edit family (same meaning); arguments use
      // the merged input, so the 3.12+ shape has values too;
      // file_path is a model-generated argument and a non-string counts as absent
      const input = call ? call.input : p.input;
      const filePath = PATH_TOOLS.has(toolName) && typeof input?.file_path === 'string' ? input.file_path : null;
      return {
        toolName,
        kind: p.kind ?? null,
        file: filePath ? path.basename(filePath) : null,
        summary: toolSummary(toolName, input, entry.cwd),
      };
    })
    .filter(Boolean)
    .slice(-toolCount);
  const completed = [...events].reverse().find((e) => e.type === 'turn.completed');
  const totalTokens = completed?.payload?.usage?.totalTokens ?? null;

  const current = state?.current
    ? { text: String(state.current.text ?? '').slice(0, 80), task: state.current.task ?? null }
    : null;
  // Steer-path availability (2026-09-21, checked against ZCode source: since 3.12.2 a mid-turn
  // session/send is rejected outright with -32010,
  // and the runner records a failed steer here): non-null means steering is unavailable and status
  // must show it honestly; capped at 200 characters so a long reason cannot flood the screen
  const steerUnavailable = state?.steerUnavailable ? String(state.steerUnavailable).slice(0, 200) : null;
  // pending carries the redacted operation summary directly, so an upstream foreman need not dig
  // through runs/<id>/pending.json.
  // Redaction only follows generic shapes (Bearer/JWT/key-value secrets/private key blocks), no
  // "looks like one so blur it" guessing — when an approval decision truly needs the full arguments,
  // read pending.json itself.
  const redact = (text) => String(text)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer <redacted>')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '<redacted-jwt>')
    .replace(/((?:api[_-]?key|token|secret|password|passwd|authorization)["'=:\s]{1,4})[^\s"']{4,}/gi, '$1<redacted>')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '<redacted-private-key>');
  const truncate = (text, max = 240) => (text.length > max ? `${text.slice(0, max)}…` : text);
  const commandOf = (input) => {
    if (typeof input?.command === 'string') return input.command;
    if (typeof input?.cmd === 'string') return input.cmd;
    if (Array.isArray(input?.command)) return input.command.map(String).join(' ');
    return null;
  };
  const pendingSummary = pending
    ? pending.kind === 'question'
      ? { kind: 'question', questions: (pending.questions ?? []).length }
      : pending.kind === 'plan'
        ? { kind: 'plan', plan: typeof pending.plan === 'string' ? pending.plan : null } // the whole plan: the reader has to judge it
        : {
        kind: 'permission',
        toolName: pending.toolName ?? null,
        reason: pending.reason ?? null,
        commandPreview: (() => {
          const raw = commandOf(pending.input);
          return raw === null ? null : truncate(redact(raw));
        })(),
        filePath: typeof pending.input?.file_path === 'string' ? pending.input.file_path : null,
      }
    : null;
  const lastSummary = last ? { outcome: last.outcome ?? null, reason: last.reason ?? null, endedAt: last.endedAt ?? null } : null;
  // The evidence summary is folded live from proof.json (same source as last.json, stored once);
  // the resume command reuses the one written at settle time (workspace state was judged then; git
  // is not run again here); the investigate cut-loss hint is computed only while still running
  const proofSummary = proofSummaryOf(dir);
  const resumeHint = typeof last?.resumeHint === 'string' ? last.resumeHint : null;
  const steerHint = phase === 'running' ? investigateSteerHint({ state, sessionId: id }) : null;
  // The session mode (new --mode); an entry that predates it reads as build
  const mode = sessionModeOf(entry);

  if (json) {
    // id is the local dispatch id, sessionId is zcode's sess_ (null before the first turn), same as list
    console.log(
      JSON.stringify({
        id,
        sessionId: entry.sessionId ?? null,
        phase,
        mode,
        cwd: entry.cwd,
        repo: repoOf(entry), // the owning repository (SPEC-watch-pane C): --json only adds fields, the human-readable output is untouched
        current,
        tools,
        queue,
        steerUnavailable,
        pending: pendingSummary,
        last: lastSummary,
        proofSummary, // this turn's evidence summary, null when there is none
        resumeHint, // the copyable resume command for timed-out/cancelled turns, otherwise null
        steerHint, // the --steer cut-loss hint when an investigate turn is over its threshold, otherwise null
        totalTokens,
        offpeak: readOffPeak(config.home, id), // offpeak.json verbatim (no credentials), null with no off-peak dispatch (SPEC-offpeak E)
      }),
    );
    return;
  }
  const lines = [
    `status: ${id}`,
    `  phase=${phase}  mode=${mode}  cwd=${entry.cwd}`,
  ];
  if (current) lines.push(`  current: ${current.text}${current.task ? ` (task brief ${current.task})` : ''}`);
  if (calls.length > 0) {
    // The human-readable recent tools are deduped by call (SPEC-watch-pane B): one entry per call,
    // written as tool(summary) with a summary, or just the tool name without
    const recent = calls
      .slice(-toolCount)
      .map((c) => (c.summary ? `${c.toolName}(${c.summary})` : c.toolName ?? '?'))
      .join(', ');
    lines.push(`  recent tools: ${recent}`);
  }
  lines.push(`  queue: ${queue} item(s)`);
  // Only hinted while this turn is still running: the mark resets when the turn starts, and a mark
  // left over from an old turn must not scare anyone (the --json field is still given verbatim)
  if (steerUnavailable && state?.phase === 'running') lines.push(`  steer: unavailable (${steerUnavailable})`);
  if (pendingSummary?.kind === 'plan') {
    // A plan approval is the one pending item whose content has to be read in full before answering
    lines.push(`  pending: plan approval — ${planApprovalHint(id)}`, ...planTextLines(pendingSummary.plan, '    '));
  } else if (pendingSummary) {
    lines.push(
      pendingSummary.kind === 'question'
        ? `  pending: ${pendingSummary.questions} question(s)`
        : `  pending: approval ${pendingSummary.toolName} — ${pendingSummary.reason ?? 'no reason given'}`,
    );
  }
  if (lastSummary) {
    lines.push(`  last: ${lastSummary.outcome}${lastSummary.reason ? ` (${lastSummary.reason})` : ''} @ ${lastSummary.endedAt ?? '?'}`);
  }
  // prematureStop or a failed command is a send-back signal, called out separately
  if (proofSummary) {
    lines.push(
      `  evidence: ${proofSummary.commands} command(s) (${proofSummary.failed} failed), ${proofSummary.artifacts} artifact(s), ${proofSummary.unverified} unverified`
        + (proofSummary.prematureStop ? ' — ⚠ the executor self-reported stopping early; acceptance will be strict' : ''),
    );
  }
  if (resumeHint) lines.push(`  resume: ${resumeHint}`);
  if (steerHint) lines.push(`  cut losses: investigate has run ${steerHint.elapsedSec}s (threshold ${steerHint.thresholdSec}s) without settling; steer it back to report: ${steerHint.command}`);
  if (totalTokens !== null) lines.push(`  context: ${totalTokens} tokens`);
  for (const line of offPeakLines(config.home, id)) lines.push(`  ${line}`);
  console.log(lines.join('\n'));
}
