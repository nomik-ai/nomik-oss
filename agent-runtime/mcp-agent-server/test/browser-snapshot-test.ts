import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flattenAxSnapshot } from '../src/browser-tools.ts';

const modal = [{ name: 'modal', value: { value: true } }];

// Google Contacts with the export MODAL open — plus the persistent nav drawer that Google marks
// role=dialog but WITHOUT aria-modal (the false-positive that surfaced the sidebar).
const tree = [
  { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['nav', '3', 'dlg'] },
  // persistent navigation drawer: role=dialog but NOT modal → must be ignored as "the dialog"
  { nodeId: 'nav', role: { value: 'dialog' }, name: { value: 'Navigation' }, childIds: ['n1', 'n2'] },
  { nodeId: 'n1', role: { value: 'button' }, name: { value: 'Trash' }, backendDOMNodeId: 50 },
  { nodeId: 'n2', role: { value: 'button' }, name: { value: 'Import' }, backendDOMNodeId: 51 },
  { nodeId: '3', role: { value: 'button' }, name: { value: 'Export' }, backendDOMNodeId: 101 }, // toolbar opener
  // the real export modal
  { nodeId: 'dlg', role: { value: 'dialog' }, name: { value: 'Export contacts' }, properties: modal, childIds: ['5', '6', '8'] },
  { nodeId: '5', role: { value: 'radio' }, name: { value: 'Google CSV' }, backendDOMNodeId: 200 },
  { nodeId: '6', role: { value: 'radio' }, name: { value: 'Outlook CSV' }, backendDOMNodeId: 201 },
  { nodeId: '8', role: { value: 'button' }, name: { value: 'Export' }, backendDOMNodeId: 203 },
];

test('only a TRUE modal is surfaced as ACTIVE DIALOG (nav drawer ignored)', () => {
  const lines = flattenAxSnapshot(tree);
  const restHdr = lines.findIndex((l) => l.includes('rest of page'));
  assert.equal(lines.findIndex((l) => l.includes('ACTIVE DIALOG')), 0, 'modal surfaces first');
  const dialogSection = lines.slice(1, restHdr).join('\n');
  // the modal's controls are in the dialog section
  assert.ok(/\[203\] button "Export"/.test(dialogSection), 'modal confirm Export surfaced');
  assert.ok(/\[200\] radio "Google CSV"/.test(dialogSection), 'Google CSV radio surfaced');
  // the nav-drawer items (Trash/Import) are NOT in the dialog section
  assert.ok(!dialogSection.includes('Trash'), 'sidebar Trash NOT mislabeled as a dialog control');
  assert.ok(!dialogSection.includes('Import'), 'sidebar Import NOT mislabeled as a dialog control');
});

test('a non-modal role=dialog (nav drawer) alone produces NO ACTIVE DIALOG header', () => {
  const flat = flattenAxSnapshot([
    { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['nav'] },
    { nodeId: 'nav', role: { value: 'dialog' }, name: { value: 'Navigation' }, childIds: ['n1'] },
    { nodeId: 'n1', role: { value: 'button' }, name: { value: 'Trash' }, backendDOMNodeId: 50 },
  ]);
  assert.ok(!flat.some((l) => l.includes('ACTIVE DIALOG')), 'no false dialog header for a nav drawer');
  assert.ok(/\[50\] button "Trash"/.test(flat.join('\n')), 'nav item still listed (in the flat page)');
});
