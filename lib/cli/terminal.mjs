// This file is responsible for: neutralizing terminal control characters in CLI output (audit
// D9-①). Text the executor side controls — the approval request's tool name and reason, questions,
// model replies, file names, verbatim zcode errors — is printed to the terminal as-is, and a
// smuggled ANSI/OSC escape inside it could clear the screen, rewrite the pending line a human is
// looking at, or touch the clipboard. There are dozens of print sites; filtering each one will
// eventually miss one, so at the entry point the stdout/stderr write functions are wrapped wholesale:
// these characters become visible \uXXXX, nothing is lost, and a human can see something was smuggled in.
// The meaning of --json output is unchanged: these characters only appear inside JSON strings, where
// \uXXXX is a legal escape and parses back to the original character.
// Not responsible: secret scrubbing (lib/scrub.mjs); the truthfulness of output content — model
// replies are printed line by line verbatim.
// Depended on by: bin/zcode-executor. No dependencies.

// Newlines and tabs stay, the output's line structure depends on them. Everything else is escaped:
// C0; DEL; C1 (the 8-bit CSI and OSC live in this range, which JSON.stringify does not escape);
// bidirectional formatting controls U+202A-202E and U+2066-2069 (make a line of text look reversed).
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;

/**
 * Replace the terminal control characters in text with \uXXXX literals. `\r\n` collapses to `\n`
 * (that `\r` has no display effect); a lone `\r` is still escaped — it sends the cursor back to the
 * start of the line, and the following characters would overwrite the line already printed.
 */
export function neutralizeControls(text) {
  return text
    .replace(/\r\n/g, '\n')
    .replace(UNSAFE, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** Wrap a stream's write: strings go through neutralizeControls first; Buffers, other arguments, and the return value pass through unchanged. */
export function guardOutput(...streams) {
  for (const stream of streams) {
    const write = stream.write.bind(stream);
    stream.write = (chunk, ...rest) => write(typeof chunk === 'string' ? neutralizeControls(chunk) : chunk, ...rest);
  }
}
