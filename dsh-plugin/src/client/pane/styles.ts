// src/client/pane/styles.ts — the watch pane's entire stylesheet, a template-string CSS injected
// once by client/index.tsx's apply into <style data-plugin="dsh-zcode-executor"> (the same
// mechanism as zen-remote). Layout and colors were ported section by section against
// mockup/pane.html (the visual baseline confirmed by the user on 2026-10-06), with two
// systematic changes:
//   1. All class names get the zxe- prefix — the pane mounts inside the host page's DOM tree, so
//      the mockup's bare names like .pane/.card/.row would collide with host styles in both
//      directions;
//   2. Colors use only the official var(--dsw-alias-*) tokens (values provided by the host; the
//      names follow the list measured in the 2026-10-07 host app.asar — status colors are the
//      three-part state-*-primary form, no suffixed-free short names exist); the status-derived
//      colors --zxe-* are defined on the pane root class, all aliased to the status tokens with
//      literal fallbacks — dark/light themes follow automatically when the tokens flip under
//      body[data-ds-dark-theme], no second set of values needed (the values carried in the
//      mockup exist only so it can be opened standalone). The only values that leave the token
//      system are the rgba/white shadow tweaks the mockup also uses, copied as-is.
// Intentional differences from the mockup (three rounds of live-device feedback, 2026-10-07): the
// summary row does not go inside the scroll container (in the mockup it is sticky at the top of
// the scroll container) but becomes a fixed row in the flex column — the on-screen effect is the
// same (the summary stays at the top) and section headers can stick visibly at the top of their
// own scroll container (in the mockup both sticky layers sit at top:0, so section headers would
// be covered by the summary); horizontal padding 12 -> 14px (real devices felt cramped against
// the window edge); the muted gray label-dimmed was upgraded to label-tertiary throughout
// (dimmed lacks contrast on dark backgrounds); the icon chip's 6px square radius became a 50%
// circle (the square backing looked jarring on real devices).
// Icons have been uniformly self-drawn since 2026-10-07 (see the icons.tsx header note); the
// mockup remains the historical baseline and is no longer synced value by value.

/** The pane stylesheet in full; mounted in one piece by apply, removed with the style tag on dispose. */
export const PANE_CSS = `
.zxe-pane {
  /* Status colors: the host tokens' real names carry a -primary suffix (measured from the host
     app.asar on 2026-10-07: state-success-primary / warn-primary / error-primary / idle-primary /
     business-primary — the short names without a suffix do not exist; using one voids the whole
     declaration and the color falls back to black, which once produced an all-grayscale pane on
     a real device); the fallback literals come from the mockup palette, so a future host rename
     degrades to the fallback instead of smearing black */
  --zxe-ok: var(--dsw-alias-state-success-primary, #1a7f37);
  --zxe-warn: var(--dsw-alias-state-warn-primary, #9a6700);
  --zxe-err: var(--dsw-alias-state-error-primary, #cf222e);
  --zxe-dim: var(--dsw-alias-state-idle-primary, #6e7681);
  --zxe-acc: var(--dsw-alias-state-business-primary, #4f6ef7);
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  font: 12.5px/1.55 -apple-system, "SF Pro Text", "PingFang SC", "Segoe UI", system-ui, sans-serif;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-1);
}
.zxe-pane .zxe-mono { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 11.5px; }

/* ---- Scroll area: everything below the summary row ---- */
.zxe-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.zxe-scroll::-webkit-scrollbar { width: 8px; }
.zxe-scroll::-webkit-scrollbar-thumb { background: var(--dsw-alias-border-l2); border-radius: 4px; }

/* ---- Summary row: three section counts + live indicator ---- */
.zxe-summary {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 16px 8px;
  flex-wrap: wrap; /* when the sidebar is narrow the counts and clock wrap as a whole instead of squeezing the chips flat (the root cause of vertically stacked text) */
  row-gap: 6px;
  background: var(--dsw-alias-bg-layer-1);
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.zxe-count {
  display: inline-flex;
  flex: none; /* excluded from shrinking: shrinking would squeeze "Pending 1" into vertical text */
  white-space: nowrap;
  align-items: center;
  gap: 5px;
  padding: 1px 8px 1px 6px;
  border-radius: 999px;
  text-decoration: none;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.zxe-count b { font-weight: 600; color: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }
.zxe-count .zxe-dot { width: 6px; height: 6px; border-radius: 50%; }
.zxe-count.zxe-c-todo .zxe-dot { background: var(--zxe-warn); }
.zxe-count.zxe-c-doing .zxe-dot { background: var(--zxe-ok); }
.zxe-count.zxe-c-done .zxe-dot { background: var(--zxe-dim); }
.zxe-count:hover { background: var(--dsw-alias-interactive-bg-hover); }
.zxe-live {
  margin-left: auto;
  display: inline-flex;
  flex: none;
  white-space: nowrap;
  align-items: center;
  gap: 6px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.zxe-live .zxe-mono { letter-spacing: .2px; }
.zxe-dclock { white-space: nowrap; }
.zxe-live[data-link="down"], .zxe-live[data-link="failed"] { color: var(--zxe-err); }

/* ---- Scope switch (this project / all projects) ---- */
.zxe-scopebar {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 8px 16px 0;
}
.zxe-seg {
  display: inline-flex;
  padding: 2px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
}
.zxe-seg button {
  border: 0;
  background: none;
  cursor: pointer;
  border-radius: 6px;
  padding: 2px 10px;
  font: inherit;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
}
.zxe-seg button[aria-pressed="true"] {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 1px 2px rgba(0,0,0,.10);
  font-weight: 500;
}
.zxe-scope-note { font-size: 11px; color: var(--dsw-alias-label-tertiary); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* ---- Disconnect / failure banner ---- */
.zxe-banner {
  display: none;
  margin: 8px 16px 0;
  padding: 6px 10px;
  border-radius: 8px;
  font-size: 11.5px;
  color: var(--zxe-err);
  background: color-mix(in srgb, var(--zxe-err) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--zxe-err) 28%, transparent);
}
.zxe-pane[data-link="down"] .zxe-banner, .zxe-pane[data-link="failed"] .zxe-banner { display: block; }

/* ---- Section headers (sticky, stuck to the top of their own scroll area) ---- */
.zxe-sechead {
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 14px 16px 6px;
  background: var(--dsw-alias-bg-layer-1);
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: .04em;
  color: var(--dsw-alias-label-secondary);
}
.zxe-sechead .zxe-n { color: var(--dsw-alias-label-tertiary); font-weight: 400; }

/* ---- Empty state ---- */
.zxe-empty { padding: 10px 16px 14px; font-size: 11.5px; color: var(--dsw-alias-label-tertiary); }

/* ---- Cards ---- */
.zxe-cards { padding: 8px 16px 4px; display: flex; flex-direction: column; gap: 8px; }
.zxe-card {
  --c: var(--zxe-dim);
  --tint: color-mix(in srgb, var(--c) 6%, transparent);
  border: 1px solid var(--dsw-alias-border-l1);
  border-left: 3px solid var(--c);
  background: linear-gradient(90deg, var(--tint), transparent 42%), var(--dsw-alias-bg-layer-1);
  border-radius: 10px;
  padding: 9px 10px 9px 11px;
}
.zxe-card.zxe-k-pend  { --c: var(--zxe-warn); }
.zxe-card.zxe-k-stale { --c: var(--zxe-err); }
.zxe-card.zxe-k-run   { --c: var(--zxe-ok); }
.zxe-card.zxe-k-queue { --c: var(--zxe-acc); }
.zxe-card.zxe-k-recent { --c: var(--zxe-dim); }
.zxe-card.zxe-k-recent[data-outcome="done"]    { --c: var(--zxe-ok); }
.zxe-card.zxe-k-recent[data-outcome="timeout"] { --c: var(--zxe-warn); }
.zxe-card.zxe-k-recent[data-outcome="failed"]  { --c: var(--zxe-err); }
/* exited (no outcome record / unrecognized) gets no separate override: it falls back to the default dim of .zxe-k-recent above, matching the row-side zxe-r-exited */

.zxe-chead { display: flex; align-items: center; gap: 7px; min-width: 0; }
/* The icon backing was removed on 2026-10-07 per user feedback (neither square nor round wanted): only the 22px slot remains to align the icon, colored via --c */
.zxe-sticon {
  flex: none;
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  color: var(--c);
}
.zxe-clabel { font-weight: 600; font-size: 12.5px; flex: none; white-space: nowrap; }
.zxe-ctitle { font-weight: 600; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.zxe-corner {
  margin-left: auto;
  flex: none;
  max-width: 46%;
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  padding: 0 7px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.zxe-meta {
  margin-top: 3px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.zxe-repotag { display: none; }
.zxe-pane[data-scope="all"] .zxe-repotag { display: inline; }

/* Pending body: command/parameter code block */
.zxe-pend-body { margin-top: 7px; }
.zxe-pend-body pre {
  margin: 0;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  white-space: pre-wrap;
  word-break: break-all;
  color: var(--dsw-alias-label-secondary);
}
.zxe-reason { margin-top: 6px; font-size: 11.5px; color: var(--dsw-alias-label-secondary); }
.zxe-hint { margin-top: 6px; font-size: 11px; color: var(--dsw-alias-label-tertiary); }

/* Reply area (Markdown): at most 2 lines render flat as a whole (zxe-flat, mirroring CC mod's
   no-fold full display); beyond that the first two lines show collapsed by default and the
   "Expand reply" button reveals the full text. zxe-full is visible only in the expanded and flat
   states — hidden while folded (the button lives in the cards layer) */
.zxe-reply { margin-top: 8px; border-left: 2px solid color-mix(in srgb, var(--zxe-ok) 45%, transparent); padding-left: 9px; }
.zxe-reply .zxe-peek, .zxe-reply .zxe-full { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.zxe-reply .zxe-peek p { margin: 0 0 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.zxe-reply .zxe-peek p:last-child::after { content: " …"; color: var(--dsw-alias-label-tertiary); }
.zxe-reply .zxe-full { display: none; }
.zxe-reply.zxe-open .zxe-full, .zxe-reply.zxe-flat .zxe-full { display: block; }
.zxe-reply.zxe-open .zxe-peek { display: none; }
.zxe-reply .zxe-full p { margin: 0 0 6px; }
.zxe-reply .zxe-full ul, .zxe-reply .zxe-full ol { margin: 0 0 6px; padding-left: 18px; }
.zxe-reply .zxe-full li { margin: 2px 0; }
.zxe-reply code {
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 4px;
  padding: 0 4px;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 11.5px;
}
.zxe-reply pre {
  margin: 4px 0 6px;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  overflow-x: auto;
  color: var(--dsw-alias-label-secondary);
}
.zxe-reply pre code { background: none; border: 0; padding: 0; }
.zxe-fold {
  margin-top: 4px;
  border: 0;
  background: none;
  cursor: pointer;
  padding: 1px 0;
  font: inherit;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.zxe-fold:hover { color: var(--dsw-alias-label-primary); text-decoration: underline; }
.zxe-fold:focus-visible { outline: 2px solid var(--dsw-focus-ring-color); outline-offset: 1px; border-radius: 4px; }

/* Tool rows */
.zxe-tools { margin-top: 7px; display: flex; flex-direction: column; gap: 2px; }
.zxe-tool { display: flex; gap: 7px; align-items: baseline; min-width: 0; font-size: 11.5px; }
.zxe-tool .zxe-g { flex: none; width: 14px; text-align: center; font-weight: 700; }
.zxe-tool .zxe-tn { flex: none; font-weight: 600; }
.zxe-tool .zxe-ts { flex: 1; min-width: 0; color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.zxe-tool.zxe-active .zxe-g, .zxe-tool.zxe-active .zxe-tn { color: var(--zxe-ok); }
.zxe-tool.zxe-ok .zxe-g { color: var(--dsw-alias-label-tertiary); }
.zxe-tool.zxe-ok .zxe-tn { color: var(--dsw-alias-label-secondary); }
.zxe-tool.zxe-bad .zxe-g, .zxe-tool.zxe-bad .zxe-tn { color: var(--zxe-err); }
.zxe-tool.zxe-active .zxe-ts { color: var(--dsw-alias-label-secondary); }

/* Ended: one row each; click a row to expand into a card (to see the reply), the card carries "Collapse" to fold back */
.zxe-rows { padding: 4px 16px 14px; display: flex; flex-direction: column; }
.zxe-rows .zxe-card { margin: 6px 0; }
.zxe-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 4px;
  border-radius: 6px;
  cursor: pointer;
  border-bottom: 1px solid color-mix(in srgb, var(--dsw-alias-border-l1) 60%, transparent);
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.zxe-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.zxe-row:focus-visible { outline: 2px solid var(--dsw-focus-ring-color); outline-offset: -2px; }
.zxe-row:last-child { border-bottom: 0; }
.zxe-row .zxe-ric { flex: none; display: grid; place-items: center; width: 18px; height: 18px; border-radius: 5px; }
.zxe-row .zxe-rl { flex: none; width: 52px; font-weight: 600; font-size: 11.5px; }
.zxe-row .zxe-rt { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary); }
.zxe-row .zxe-rrepo { flex: none; font-size: 11px; color: var(--dsw-alias-label-tertiary); display: none; }
.zxe-pane[data-scope="all"] .zxe-row .zxe-rrepo { display: inline; }
.zxe-row .zxe-rat { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 11px; font-variant-numeric: tabular-nums; }
.zxe-row.zxe-r-done .zxe-ric, .zxe-row.zxe-r-done .zxe-rl { color: var(--zxe-ok); }
.zxe-row.zxe-r-timeout .zxe-ric, .zxe-row.zxe-r-timeout .zxe-rl { color: var(--zxe-warn); }
.zxe-row.zxe-r-failed .zxe-ric, .zxe-row.zxe-r-failed .zxe-rl { color: var(--zxe-err); }
.zxe-row.zxe-r-cancel .zxe-ric, .zxe-row.zxe-r-cancel .zxe-rl,
.zxe-row.zxe-r-idle .zxe-ric, .zxe-row.zxe-r-idle .zxe-rl,
.zxe-row.zxe-r-exited .zxe-ric, .zxe-row.zxe-r-exited .zxe-rl { color: var(--zxe-dim); }

/* ---- Icon family ---- */
.zxe-icon { display: block; }

/* Dynamic icon: running pulse (breathing dot + expanding ring, green) */
.zxe-apulse .zxe-p-dot { animation: zxe-breathe 1.6s ease-in-out infinite; }
.zxe-apulse .zxe-p-ring { transform-origin: 10px 10px; animation: zxe-ring 1.6s ease-out infinite; }
@keyframes zxe-breathe { 0%, 100% { opacity: 1; } 50% { opacity: .6; } }
@keyframes zxe-ring { 0% { transform: scale(1); opacity: .5; } 75%, 100% { transform: scale(2.05); opacity: 0; } }
/* Dynamic icon: off-peak queue (constant-speed spinner arc, blue) */
.zxe-aqueue .zxe-q-arc { transform-origin: 10px 10px; animation: zxe-spin 1.4s linear infinite; }
@keyframes zxe-spin { to { transform: rotate(360deg); } }
.zxe-apulse .zxe-p-ring { fill: none; stroke: var(--zxe-ok); stroke-width: 1.6; }
.zxe-apulse .zxe-p-dot { fill: var(--zxe-ok); stroke: none; }
.zxe-aqueue circle { fill: none; stroke-width: 2; }
.zxe-aqueue .zxe-q-track { stroke: color-mix(in srgb, var(--zxe-acc) 25%, transparent); }
.zxe-aqueue .zxe-q-arc { stroke: var(--zxe-acc); stroke-linecap: round; }
@media (prefers-reduced-motion: reduce) {
  .zxe-apulse .zxe-p-dot, .zxe-apulse .zxe-p-ring, .zxe-aqueue .zxe-q-arc { animation: none; }
}
`;
