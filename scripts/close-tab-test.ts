// Tests für die Rückfrage beim Schließen eines Projekts mit ungespeicherten Änderungen. Aufruf: npm run test:close-tab
import './core-fixtures-env';
import { strict as assert } from 'node:assert';
const { closeTabConfirmed } = await import('../src/unsavedDialog');
type Choice = import('../src/unsavedDialog').UnsavedChoice;

let failed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n${(e as Error).stack}`);
  }
}

interface Tab {
  name: string;
  changed: boolean;
}
/** Minimaler Editor: tabs, aktiver Tab, Aufzeichnung der Aufrufe */
function fake(tabs: Tab[], active = 0) {
  const log: string[] = [];
  const ed = {
    tabs,
    tabIndex: active,
    updateChanged: () => log.push('update'),
    tabTitle: (t: Tab) => t.name,
    switchTab(i: number) {
      log.push(`switch ${i}`);
      ed.tabIndex = i;
    },
    closeTab(i: number) {
      log.push(`close ${i}`);
      ed.tabs.splice(i, 1);
    },
  };
  return { ed, log };
}
const asker = (choice: Choice, asked: string[] = []) => async (name: string) => (asked.push(name), choice);

await test('Unveränderter Tab: schließt ohne Rückfrage', async () => {
  const { ed } = fake([{ name: 'A', changed: false }, { name: 'B', changed: false }]);
  const asked: string[] = [];
  assert.equal(await closeTabConfirmed(ed, 0, asker('cancel', asked), async () => assert.fail('nicht speichern')), true);
  assert.deepEqual(asked, []);
  assert.equal(ed.tabs.length, 1);
});

await test('Verwerfen: schließt ohne zu speichern', async () => {
  const { ed } = fake([{ name: 'A', changed: true }, { name: 'B', changed: false }]);
  const asked: string[] = [];
  assert.equal(await closeTabConfirmed(ed, 0, asker('discard', asked), async () => assert.fail('nicht speichern')), true);
  assert.deepEqual(asked, ['A']);
  assert.deepEqual(ed.tabs.map((t) => t.name), ['B']);
});

await test('Abbrechen: Tab bleibt offen, nichts wird gespeichert', async () => {
  const { ed, log } = fake([{ name: 'A', changed: true }]);
  assert.equal(await closeTabConfirmed(ed, 0, asker('cancel'), async () => assert.fail('nicht speichern')), false);
  assert.equal(ed.tabs.length, 1);
  assert.ok(!log.some((l) => l.startsWith('close')));
});

await test('Speichern: erst speichern, dann schließen', async () => {
  const { ed, log } = fake([{ name: 'A', changed: true }, { name: 'B', changed: false }]);
  let saved = 0;
  const ok = await closeTabConfirmed(ed, 0, asker('save'), async () => (saved++, log.push('save'), true));
  assert.equal(ok, true);
  assert.equal(saved, 1);
  assert.ok(log.indexOf('save') < log.indexOf('close 0'), 'speichern vor schließen');
  assert.deepEqual(ed.tabs.map((t) => t.name), ['B']);
});

await test('Speichern abgebrochen (Speichern-Dialog): Tab bleibt offen', async () => {
  const { ed } = fake([{ name: 'A', changed: true }]);
  assert.equal(await closeTabConfirmed(ed, 0, asker('save'), async () => false), false);
  assert.equal(ed.tabs.length, 1);
});

await test('Speichern eines nicht aktiven Tabs: wechselt erst dorthin (saveProject speichert den aktiven Tab)', async () => {
  const { ed, log } = fake([{ name: 'A', changed: false }, { name: 'B', changed: true }, { name: 'C', changed: false }], 0);
  let activeWhenSaving = -1;
  const ok = await closeTabConfirmed(ed, 1, asker('save'), async () => ((activeWhenSaving = ed.tabIndex), true));
  assert.equal(ok, true);
  assert.equal(activeWhenSaving, 1);
  assert.ok(log.includes('switch 1'));
  assert.deepEqual(ed.tabs.map((t) => t.name), ['A', 'C']);
});

await test('Verwerfen eines nicht aktiven Tabs wechselt den Tab nicht', async () => {
  const { ed, log } = fake([{ name: 'A', changed: false }, { name: 'B', changed: true }], 0);
  assert.equal(await closeTabConfirmed(ed, 1, asker('discard'), async () => true), true);
  assert.ok(!log.some((l) => l.startsWith('switch')));
  assert.equal(ed.tabIndex, 0);
});

await test('Ungültiger Index oder zwischenzeitlich geschlossener Tab: nichts passiert', async () => {
  const { ed } = fake([{ name: 'A', changed: true }]);
  assert.equal(await closeTabConfirmed(ed, 5, asker('discard'), async () => true), false);
  // Tab verschwindet, während der Dialog offen ist
  const ok = await closeTabConfirmed(ed, 0, async () => (ed.tabs.splice(0, 1), 'discard' as Choice), async () => true);
  assert.equal(ok, false);
});

if (failed) {
  console.log(`\n${failed} Test(s) fehlgeschlagen`);
  process.exit(1);
}
console.log('\nAlle Tests bestanden');
