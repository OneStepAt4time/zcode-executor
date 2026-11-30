// Tests for register-tab's pure-data face (src/client/tab-def.ts): the shape of the tab type
// definition and the note emitted when registration has not happened by the deadline. The wiring
// itself (register-tab.ts) depends on ctx and react components and stays out of unit tests (the
// repo has no precedent for React component tests; SPEC test decision: the pure-logic layer plus
// the server half are the two seams).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TAB_DESCRIPTION,
  TAB_GUIDE_ORDER,
  TAB_ID,
  TAB_KIND,
  TAB_TITLE,
  missingServiceNote,
  tabDefinition,
} from '../src/client/tab-def.ts';

test('tab type definition: id/kind share the name, extension priority, and the title and guide entry shapes are complete', () => {
  const def = tabDefinition();
  assert.equal(def.id, 'zcode-executor:tasks');
  assert.equal(def.kind, TAB_ID); // the page-type kind matches the id
  assert.equal(def.priority, 'extension');
  assert.equal(def.title('/any/address'), TAB_TITLE); // title is a function of the address, always returning the title
  assert.equal(def.guide.length, 1);
  const entry = def.guide[0];
  assert.equal(entry.id, 'tasks'); // the entry id must be unique within the provider per the official requirement
  assert.equal(entry.order, TAB_GUIDE_ORDER);
  assert.equal(entry.title(), TAB_TITLE);
  assert.equal(entry.description(), TAB_DESCRIPTION);
  assert.equal(entry.icon, undefined); // no icon means the field is absent entirely (DSH has been burned by empty-string descriptions; field absence must stay clean)
});

test('tab type definition: a passed icon lands in the guide entry and each call returns a fresh object (safe to hand to register)', () => {
  const icon = (props) => ({ size: props.size });
  const def = tabDefinition(icon);
  assert.equal(def.guide[0].icon, icon);
  assert.notEqual(tabDefinition(), def); // two calls share no reference; the registrant owns its own definition
});

test('the note for a missing registration at the deadline: null when registered, one explanatory line when not', () => {
  assert.equal(missingServiceNote(true), null);
  const note = missingServiceNote(false);
  assert.match(note, /sidebarRightTabs/);
  assert.match(note, /not mounted/);
});
