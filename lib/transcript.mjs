// lib/transcript.mjs — workflow layer: pure function that turns one session's parsed events (in file
// order) into the ordered chat blocks of its transcript; reads no files and imports only
// ./tool-summary.mjs. The block shape is consumed by lib/cli/transcript.mjs and the watch pane.

import { parseTurn } from './tool-summary.mjs';

/**
 * Build the transcript blocks of one session.
 * events: parsed event objects in file order.
 * Returns { blocks, omitted }: blocks in event order (user, assistant, tool, approval, result);
 * omitted is the number of blocks dropped because more than maxBlocks were built (the last
 * maxBlocks are kept). User and assistant text longer than maxText is cut with a trailing ellipsis.
 */
export function buildTranscript(events, { cwd, maxText = 4000, maxBlocks = 120 } = {}) {
  const clip = (text) => (text.length > maxText ? text.slice(0, maxText) + '…' : text);
  const callsById = new Map(parseTurn(events, { cwd }).calls.map((c) => [c.toolCallId, c]));

  // items keep event order; text ids accumulate their deltas and resolve to one assistant block at the end
  const items = [];
  const textById = new Map(); // assistantMessageId → [deltas]
  const seenTools = new Set(); // toolCallIds already placed
  const toolNameByRequestId = new Map(); // permission.requested's requestId → toolName
  const placeTool = (toolCallId) => {
    if (toolCallId === undefined || seenTools.has(toolCallId)) return;
    seenTools.add(toolCallId);
    items.push({ kind: 'tool', id: toolCallId });
  };

  for (const e of events ?? []) {
    const p = e?.payload ?? {};
    if (e?.type === 'executor.send' || e?.type === 'executor.steer') {
      items.push({ kind: 'user', at: e.at, text: clip(e.text), steer: e.type === 'executor.steer' });
    } else if (e?.type === 'model.streaming') {
      if (p.kind === 'text_delta') {
        if (!textById.has(p.assistantMessageId)) {
          textById.set(p.assistantMessageId, []);
          items.push({ kind: 'text', id: p.assistantMessageId });
        }
        textById.get(p.assistantMessageId).push(p.delta);
      } else if (p.kind === 'tool_call') {
        placeTool(p.toolCallId);
      } // reasoning_delta and the like are not wanted
    } else if (e?.type === 'tool.updated' && p.kind !== 'batch') {
      placeTool(p.toolCallId);
    } else if (e?.type === 'permission.requested' && p.requestId !== undefined) {
      toolNameByRequestId.set(p.requestId, p.toolName ?? null);
    } else if (e?.type === 'executor.approve' || e?.type === 'executor.deny') {
      items.push({
        kind: 'approval',
        toolName: toolNameByRequestId.get(e.requestId) ?? null, // executor.approve/deny carry requestId at the top level, not in a payload
        decision: e.decision,
        at: e.at,
      });
    } else if (e?.type === 'executor.result') {
      items.push({ kind: 'result', outcome: e.outcome, reason: e.reason, at: e.at });
    }
  }

  const blocks = [];
  for (const item of items) {
    if (item.kind === 'text') {
      const text = textById.get(item.id).join('').trim();
      if (text) blocks.push({ kind: 'assistant', text: clip(text) }); // whitespace-only messages are dropped
    } else if (item.kind === 'tool') {
      const call = callsById.get(item.id);
      if (call) {
        // ids parseTurn does not return (say an unnamed result line) produce no block
        blocks.push({ kind: 'tool', toolName: call.toolName, summary: call.summary, state: call.state, ok: call.ok });
      }
    } else {
      blocks.push(item);
    }
  }

  const omitted = blocks.length > maxBlocks ? blocks.length - maxBlocks : 0;
  return { blocks: omitted ? blocks.slice(-maxBlocks) : blocks, omitted };
}
