// This file is responsible for: the project-wide single error type ExecutorError, carrying the
// process exit code and troubleshooting details.
// Not responsible for: how errors are thrown (each layer throws its own) or how they are printed
// (the shell layer handles that).
// Depended on by: all layers. It itself depends on no in-project module.

/**
 * Every expected failure in the project uses this. exitCode only takes 0-5 from the PRD exit-code
 * table. For JSON-RPC errors, the useful information lives in error.data.details — callers put it
 * into details, don't keep only the message.
 */
export class ExecutorError extends Error {
  /**
   * @param {string} message what went wrong and what to do about it
   * @param {number|object} [exitCode] process exit code, default 1; an object is treated as a
   *   details shorthand (the protocol layer doesn't set exit codes, so passing only details without
   *   touching the exit code is allowed)
   * @param {object} [extra] troubleshooting details (e.g. { method, code, data }), printed alongside
   *   the message
   */
  constructor(message, exitCode = 1, extra = {}) {
    super(message);
    this.name = 'ExecutorError';
    // The truthiness check keeps null/undefined out of the object branch; the ?? 1 on the else side
    // plugs the hole of passing null, while a legitimate exitCode=0 is unaffected.
    if (exitCode && typeof exitCode === 'object') {
      this.exitCode = 1;
      this.details = exitCode;
    } else {
      this.exitCode = exitCode ?? 1;
      this.details = extra;
    }
  }
}
