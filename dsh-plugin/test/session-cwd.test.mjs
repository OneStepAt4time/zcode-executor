// Tests for src/client/session-cwd.ts: pure functions deriving the "current project" cwd.
// Only external behavior is tested — rows in, cwd out; row shapes mirror the host structures
// (SessionRowLike / WorkspaceRowLike). Cases cover exactly what the ask called out: with/without a
// mainView row, missing cwd, empty lists, multi-entry workspaces.
// PB-6 additions: main-session id derivation (mainSessionIdOf) and "side" determination
// (sideOfSessionId / sideEquals) — a remote session (via the dsh-zen-remote plugin bridge) has the
// virtual id `zr~<serverId>~<original id>`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mainSessionCwdOf, mainSessionIdOf, pickWorkspacePath, sideEquals, sideOfSessionId } from '../src/client/session-cwd.ts';

test('mainSessionCwdOf: a row with retainedBy.mainView > 0 yields its cwd', () => {
  assert.equal(
    mainSessionCwdOf([
      { cwd: '/a', retainedBy: { mainView: 0 } },
      { cwd: '/b', retainedBy: { mainView: 1 } },
    ]),
    '/b',
  );
});

test('mainSessionCwdOf: with several mainView rows the first one wins (same first-come-first-served as the official publishMain)', () => {
  assert.equal(
    mainSessionCwdOf([
      { cwd: '/first', retainedBy: { mainView: 2 } },
      { cwd: '/second', retainedBy: { mainView: 1 } },
    ]),
    '/first',
  );
});

test('mainSessionCwdOf: no mainView row / missing retainedBy / main row without cwd / null cwd all return null', () => {
  assert.equal(mainSessionCwdOf([]), null); // empty listing
  assert.equal(mainSessionCwdOf([{ cwd: '/a' }]), null); // the row carries no retainedBy
  assert.equal(mainSessionCwdOf([{ cwd: '/a', retainedBy: { mainView: 0 } }]), null); // a count of 0 is not the main view
  assert.equal(mainSessionCwdOf([{ retainedBy: { mainView: 3 } }]), null); // the main row lacks cwd
  assert.equal(mainSessionCwdOf([{ cwd: null, retainedBy: { mainView: 3 } }]), null); // cwd null (the runtime shape)
  assert.equal(mainSessionCwdOf([{ cwd: '', retainedBy: { mainView: 1 } }]), null); // an empty-string cwd counts as absent
});

test('pickWorkspacePath: an empty list returns null, a single entry is taken directly via path', () => {
  assert.equal(pickWorkspacePath([]), null);
  assert.equal(pickWorkspacePath([{ path: '/only', updatedAt: '2026-10-01T00:00:00.000Z' }]), '/only');
});

test('pickWorkspacePath: with several entries the most recent updatedAt wins (ISO-8601 lexicographic order is chronological)', () => {
  assert.equal(
    pickWorkspacePath([
      { path: '/old', updatedAt: '2026-09-01T00:00:00.000Z' },
      { path: '/new', updatedAt: '2026-10-06T00:00:00.000Z' },
      { path: '/mid', updatedAt: '2026-09-15T00:00:00.000Z' },
    ]),
    '/new',
  );
});

test('pickWorkspacePath: a missing updatedAt counts as oldest; a winner without a path / with an empty string returns null', () => {
  assert.equal(
    pickWorkspacePath([{ path: '/a' }, { path: '/b', updatedAt: '2026-10-01T00:00:00.000Z' }]),
    '/b',
  );
  assert.equal(pickWorkspacePath([{ updatedAt: '2026-10-01T00:00:00.000Z' }]), null);
  assert.equal(pickWorkspacePath([{ path: '', updatedAt: '2026-10-01T00:00:00.000Z' }]), null);
});

// ---- PB-6: main-session id derivation and "side" determination ----

test('mainSessionIdOf: the same row as mainSessionCwdOf (the first row with mainView>0), with the sessionId field preferred', () => {
  assert.equal(
    mainSessionIdOf([
      { sessionId: 'sess_a', retainedBy: { mainView: 0 } },
      { sessionId: 'sess_b', cwd: '/b', retainedBy: { mainView: 1 } },
    ]),
    'sess_b',
  );
  // several mainView rows: first come first served (same as the official publishMain)
  assert.equal(
    mainSessionIdOf([
      { sessionId: 'sess_first', retainedBy: { mainView: 2 } },
      { sessionId: 'sess_second', retainedBy: { mainView: 1 } },
    ]),
    'sess_first',
  );
});

test('mainSessionIdOf: without a sessionId field it falls back to the row id (the simplified shape of test/preview stubs); when both are missing it returns null', () => {
  assert.equal(mainSessionIdOf([{ id: 'host-main', retainedBy: { mainView: 1 } }]), 'host-main');
  assert.equal(mainSessionIdOf([{ sessionId: 'sess_a', id: 'ignored', retainedBy: { mainView: 1 } }]), 'sess_a');
  assert.equal(mainSessionIdOf([{ cwd: '/a', retainedBy: { mainView: 1 } }]), null); // neither kind of id
  assert.equal(mainSessionIdOf([]), null); // no main-view rows
  assert.equal(mainSessionIdOf([{ sessionId: '', retainedBy: { mainView: 1 } }]), null); // an empty string counts as absent
});

test('sideOfSessionId: local ids and null are local; a zr~ prefix is remote, split by the serverId segment', () => {
  assert.deepEqual(sideOfSessionId(null), { kind: 'local' });
  assert.deepEqual(sideOfSessionId('sess_local'), { kind: 'local' });
  assert.deepEqual(sideOfSessionId('zr~abc12345~sess_remote'), { kind: 'remote', serverId: 'abc12345' });
  assert.deepEqual(sideOfSessionId('zr~def67890~sess_other'), { kind: 'remote', serverId: 'def67890' });
});

test('sideOfSessionId: a malformed zr~ string (no serverId segment) counts as local and never hangs the pane', () => {
  assert.deepEqual(sideOfSessionId('zr~'), { kind: 'local' });
  assert.deepEqual(sideOfSessionId('zr~noserver'), { kind: 'local' });
});

test('sideEquals: same-side determination — local only matches local; remote compares serverId; switching sessions on the same server is the same side', () => {
  const local = { kind: 'local' };
  assert.ok(sideEquals(local, { kind: 'local' }));
  assert.ok(!sideEquals(local, { kind: 'remote', serverId: 'abc12345' }));
  const srvA1 = sideOfSessionId('zr~abc12345~s1');
  assert.ok(sideEquals(srvA1, sideOfSessionId('zr~abc12345~s2'))); // same side, different session
  assert.ok(!sideEquals(srvA1, sideOfSessionId('zr~def67890~s1'))); // different primary server
});
