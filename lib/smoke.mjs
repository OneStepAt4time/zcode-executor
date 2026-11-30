// Minimal probe for smoke-testing the dispatch flow: provides a single pure function that can be
// asserted by machine, with no module dependencies.
// Can be deleted wholesale once the task is accepted; it is not wired into any caller.

export function smokePing(name = 'zcode') {
  return `pong:${name}`;
}
