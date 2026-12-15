// Tests für den Font-Manager: Schriftliste lesen, Schnitte wählen, suchen, fehlende Schriften finden.
// Aufruf: npm run test:fonts
import './core-fixtures-env';
import { strict as assert } from 'node:assert';
import { flattenSub, SCALE } from '../src/clip';
import { IDENT } from '../src/mat';
import type { TextShape } from '../src/model';
const { Editor } = await import('../src/editor');
const { History } = await import('../src/history');
const { parseCatalog, pickVariants, searchFonts, findFont, fontsInDoc, missingFonts, styleInfo, fontFavorites, setFontFavorite } = await import('../src/fontCatalog');
import * as opentype from 'opentype.js';
const { newDoc, defaultLayer } = await import('../src/model');
import roboto400 from '@fontsource/roboto/files/roboto-latin-400-normal.woff?inline';

let failed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n${(e as Error).stack}`);
  }
}

// Ausschnitt im Format von fonts.google.com/metadata/fonts
const GOOGLE = `)]}'
{"axisRegistry":[],"familyMetadataList":[
 {"family":"Open Sans","category":"Sans Serif","subsets":["menu","latin","latin-ext","greek"],"fonts":{"300":{},"400":{},"700":{},"800":{},"400i":{},"700i":{}},"designers":["Steve Matteson"],"popularity":2},
 {"family":"Lobster","category":"Display","subsets":["menu","latin"],"fonts":{"400":{}},"designers":["Impallari Type"],"popularity":40},
 {"family":"Buda","category":"Display","subsets":["latin"],"fonts":{"300":{}},"popularity":900},
 {"family":"Roboto Slab","category":"Serif","subsets":["latin"],"fonts":{"100":{},"400":{},"900":{}},"popularity":10},
 {"family":"Space Mono","category":"Monospace","subsets":["latin"],"fonts":{"400":{},"700":{},"400i":{},"700i":{}},"popularity":80},
 {"category":"Serif"}
]}`;

// Ausschnitt im Format von api.fontsource.org/v1/fonts
const FONTSOURCE = JSON.stringify([
  { id: 'abeezee', family: 'ABeeZee', subsets: ['latin'], weights: [400], styles: ['italic', 'normal'], category: 'sans-serif', type: 'google' },
  { id: 'caveat', family: 'Caveat', subsets: ['latin', 'cyrillic'], weights: [400, 500, 600, 700], styles: ['normal'], category: 'handwriting', type: 'google' },
  { id: 'other', family: 'Other', weights: [400], styles: ['normal'], category: 'serif', type: 'other' },
]);

test('Google-Liste lesen (mit Schutzpräfix, ohne „menu“, kaputte Einträge weg)', () => {
  const l = parseCatalog('google', GOOGLE);
  assert.equal(l.length, 5);
  const os = l[0];
  assert.equal(os.family, 'Open Sans');
  assert.equal(os.category, 'sans');
  assert.deepEqual(os.subsets, ['latin', 'latin-ext', 'greek']);
  assert.equal(os.popularity, 2);
  assert.equal(os.designers, 'Steve Matteson');
  assert.ok(os.variants.includes('700i'));
  assert.equal(l[4].category, 'mono');
});

test('Fontsource-Liste lesen (nur Google-Schriften)', () => {
  const l = parseCatalog('fontsource', FONTSOURCE);
  assert.deepEqual(l.map((f) => f.family), ['ABeeZee', 'Caveat']);
  assert.deepEqual(l[0].variants.sort(), ['400', '400i']);
  assert.equal(l[1].category, 'handwriting');
  assert.equal(l[1].variants.length, 4);
});

test('Unlesbare Liste wirft', () => {
  assert.throws(() => parseCatalog('google', '<html>'));
});

test('Schnitte: normal ≈ 400, fett ≈ 700, je gerade und kursiv', () => {
  const l = parseCatalog('google', GOOGLE);
  assert.deepEqual(pickVariants(findFont(l, 'open sans')), [[false, 400], [false, 700], [true, 400], [true, 700]]);
  assert.deepEqual(pickVariants(findFont(l, 'Lobster')), [[false, 400]]);
  // Nur 300 vorhanden: der nächstliegende Schnitt
  assert.deepEqual(pickVariants(findFont(l, 'Buda')), [[false, 300]]);
  // 100/400/900: fett nimmt den nächstliegenden zu 700 (900)
  assert.deepEqual(pickVariants(findFont(l, 'Roboto Slab')), [[false, 400], [false, 900]]);
  // Ohne Liste: die üblichen vier
  assert.equal(pickVariants(undefined).length, 4);
});

test('Fett/kursiv-Angabe für die Liste', () => {
  const l = parseCatalog('google', GOOGLE);
  assert.deepEqual(styleInfo(findFont(l, 'Lobster')!), { bold: false, italic: false });
  assert.deepEqual(styleInfo(findFont(l, 'Space Mono')!), { bold: true, italic: true });
});

test('Suche: Treffer am Namensanfang zuerst, sonst nach Beliebtheit; Art und Auswahl filtern', () => {
  const l = parseCatalog('google', GOOGLE);
  assert.deepEqual(searchFonts(l, {}).map((f) => f.family), ['Open Sans', 'Roboto Slab', 'Lobster', 'Space Mono', 'Buda']);
  assert.deepEqual(searchFonts(l, { sort: 'name' }).map((f) => f.family), ['Buda', 'Lobster', 'Open Sans', 'Roboto Slab', 'Space Mono']);
  assert.deepEqual(searchFonts(l, { query: 's' }).map((f) => f.family), ['Space Mono', 'Open Sans', 'Roboto Slab', 'Lobster']);
  assert.deepEqual(searchFonts(l, { category: 'display' }).map((f) => f.family), ['Lobster', 'Buda']);
  assert.deepEqual(searchFonts(l, { query: 'impallari' }).map((f) => f.family), ['Lobster']);
  assert.deepEqual(searchFonts(l, { only: new Set(['lobster', 'BUDA']) }).map((f) => f.family), ['Lobster', 'Buda']);
  assert.deepEqual(searchFonts(l, { subset: 'latin-ext' }).map((f) => f.family), ['Open Sans']);
});

test('Schriften im Projekt: alle Seiten und Gruppen, ohne Doppelte', () => {
  const d = newDoc();
  const text = (font: string) => ({ id: Math.random(), layer: 0, m: [1, 0, 0, 1, 0, 0], shape: { kind: 'text', text: 'A', font, size: 5, bold: false, italic: false, hSpace: 0, vSpace: 0, align: 'left', upper: false } });
  d.pages[0].objs.push(text('Lobster') as never, { id: 9, layer: 0, m: [1, 0, 0, 1, 0, 0], shape: { kind: 'group', children: [text('Open Sans'), text('Lobster')] } } as never);
  d.pages.push({ name: 'Seite 2', objs: [text('Space Mono') as never] });
  assert.deepEqual(fontsInDoc(d), ['Lobster', 'Open Sans', 'Space Mono']);
});

test('Fehlende Schriften: Groß-/Kleinschreibung egal', () => {
  assert.deepEqual(missingFonts(['Lobster', 'open sans', 'Arial'], ['Arial', 'Open Sans']), ['Lobster']);
  assert.deepEqual(missingFonts([], ['Arial']), []);
});

test('Favoriten: hinzufügen, doppelt egal, entfernen', () => {
  const mem = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => mem.set(k, v) };
  setFontFavorite('Lobster', true);
  setFontFavorite('Arial', true);
  setFontFavorite('lobster', true);
  assert.deepEqual(fontFavorites(), ['Arial', 'lobster']);
  setFontFavorite('LOBSTER', false);
  assert.deepEqual(fontFavorites(), ['Arial']);
});

// requestLocalFonts: Browser-API gemockt (window ist hier globalThis, navigator ersetzbar)
const { requestLocalFonts } = await import('../src/fonts');
const { withFonts } = await import('../src/fonts');
const { convertEmboldenUnit, textToSubs, textGlyphSubs, textGlyphRuns } = await import('../src/fonts');
async function atest(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n${(e as Error).stack}`);
  }
}
const gg = globalThis as Record<string, unknown>;
const realNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
function setNavigator(value: unknown) {
  Object.defineProperty(globalThis, 'navigator', { value, configurable: true, enumerable: true });
}
function mockBrowser(state: 'granted' | 'denied' | 'prompt' | null, query?: () => Promise<unknown[]>) {
  if (query) gg.queryLocalFonts = query;
  else delete gg.queryLocalFonts;
  if (state === null) {
    setNavigator({ language: 'de', languages: ['de'] });
  } else {
    setNavigator({ language: 'de', languages: ['de'], permissions: { query: async () => ({ state }) } });
  }
}

await atest('Local-Fonts: ohne API kein Zugriff', async () => {
  mockBrowser(null);
  assert.equal(await requestLocalFonts(), false);
});

await atest('Local-Fonts: abgelehnt bleibt abgelehnt (kein Prompt)', async () => {
  let called = 0;
  mockBrowser('denied', async () => {
    called++;
    return [];
  });
  assert.equal(await requestLocalFonts(), false);
  assert.equal(called, 0);
});

await atest('Local-Fonts: erteilt nutzt Zugriff ohne Rückfrage', async () => {
  let called = 0;
  mockBrowser('granted', async () => {
    called++;
    return [];
  });
  assert.equal(await requestLocalFonts(), true);
  assert.equal(called, 0);
});

await atest('Local-Fonts: Rückfrage löst Zugriff aus, Abbruch bleibt false', async () => {
  mockBrowser('prompt', async () => []);
  assert.equal(await requestLocalFonts(), true);
  mockBrowser('prompt', async () => {
    throw new DOMException('aborted', 'AbortError');
  });
  assert.equal(await requestLocalFonts(), false);
});

await atest('Local-Fonts: ohne Permissions-API direkt versuchen', async () => {
  mockBrowser(null, async () => []);
  assert.equal(await requestLocalFonts(), true);
  mockBrowser(null, async () => {
    throw new Error('kein Zugriff');
  });
  assert.equal(await requestLocalFonts(), false);
});
if (realNavigatorDesc) Object.defineProperty(globalThis, 'navigator', realNavigatorDesc);
delete gg.queryLocalFonts;


// --- Fett-Offset-Tests ---

const { readFileSync } = await import('node:fs');
const fontBuf = new Uint8Array(readFileSync('node_modules/@fontsource/roboto/files/roboto-latin-400-normal.woff'));
const font = opentype.parse(fontBuf.buffer.slice(fontBuf.byteOffset, fontBuf.byteOffset + fontBuf.byteLength));

async function testEmbolden(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n${(e as Error).stack}`);
  }
}

await testEmbolden('embolden: 0 = keine Aenderung', async () => {
  const base = textToSubs({ kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0 }, font);
  const emb = textToSubs({ kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0, embolden: { value: 0, unit: 'mm' } }, font);
  assert.deepEqual(base, emb);
});

await testEmbolden('embolden: 0,5 mm -> Aeußerrand waechst, Loch schlieft', async () => {
  const f = font;
  const base = textGlyphSubs({ kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0 }, f)[0];
  const emb = textGlyphSubs({ kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0, embolden: { value: 0.5, unit: 'mm' } }, f)[0];
  assert.ok(emb.length === base.length, `Contours: ${emb.length} != ${base.length}`);
  const area = (pts: { X: number; Y: number }[]) => {
    let s = 0;
    for (let i = 0; i < pts.length; i++) {
      const j = (i + 1) % pts.length;
      s += pts[i].X * pts[j].Y - pts[j].X * pts[i].Y;
    }
    return s / 2;
  };
  const toArea = (sp: Parameters<typeof flattenSub>[0]) => area(flattenSub(sp, IDENT));
  const areas0 = base.map(toArea).map(Math.abs).sort((a, b) => a - b);
  const areas1 = emb.map(toArea).map(Math.abs).sort((a, b) => a - b);
  assert.ok(areas1[areas1.length - 1] > areas0[areas0.length - 1], 'Außerrand nicht gewachsen');
  assert.ok(areas1[0] < areas0[0], 'Loch nicht verschmaelert');
});

test('embolden: überlappende Konturen zweier H ergeben eine gemeinsame Außenkontur', () => {
  const subs = textToSubs({ kind: 'text', text: 'HH', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0, embolden: { value: 1, unit: 'mm' } }, font);
  assert.equal(subs.length, 1);
  assert.ok(subs[0].closed);
});

test('embolden: Versatz außerhalb des Clipper-Koordinatenbereichs wird abgewiesen', () => {
  assert.throws(
    () => textToSubs({ kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0, embolden: { value: 5e12, unit: 'mm' } }, font),
    /zu groß/,
  );
});

await testEmbolden('embolden: percent (50 % von 10 mm)', async () => {
  const f = font;
  const base = textToSubs({ kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0 }, f);
  const emb = textToSubs({ kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0, embolden: { value: 50, unit: 'percent' } }, f);
  const mm = textToSubs({ kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0, embolden: { value: 5, unit: 'mm' } }, f);
  assert.notDeepEqual(base, emb, 'percent-Offset sollte sichtbar sein');
  assert.deepEqual(emb, mm);
});

test('embolden: ungultige Einheit wirft', () => {
  assert.throws(
    () => textToSubs({ kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0, embolden: { value: 1, unit: 'cm' as any } }, font),
    /Choose % or mm|Wähle % oder mm/
  );
});

test('embolden: negativer Wert wirft', () => {
  assert.throws(
    () => textToSubs({ kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0, embolden: { value: -1, unit: 'mm' } }, font),
    /Enter a valid number|Gib für die Konturverstärkung/
  );
});

test('embolden: NaN/Unendlich wirft', () => {
  assert.throws(
    () => textToSubs({ kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0, embolden: { value: NaN, unit: 'mm' } }, font),
    /Enter a valid number|Gib für die Konturverstärkung/
  );
  assert.throws(
    () => textToSubs({ kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0, embolden: { value: Infinity, unit: 'mm' } }, font),
    /Enter a valid number|Gib für die Konturverstärkung/
  );
});

test('textGlyphRuns: embolden gesetzt -> null', () => {
  const r = textGlyphRuns({ kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0, embolden: { value: 0.5, unit: 'mm' } }, font);
  assert.equal(r, null);
});

test('textGlyphRuns: ohne embolden -> Runs', () => {
  const r = textGlyphRuns({ kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0 }, font);
  assert.ok(r !== null, 'Runs ohne embolden');
});

test('embolden: Versatz folgt einer geschlossenen Kontur mit zwei Bézier-Knoten', () => {
  const path = new opentype.Path();
  path.moveTo(500, 0);
  path.curveTo(900, 0, 900, 800, 500, 800);
  path.curveTo(100, 800, 100, 0, 500, 0);
  path.close();
  const curveFont = new opentype.Font({
    familyName: 'Curve Fixture',
    styleName: 'Regular',
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    glyphs: [
      new opentype.Glyph({ name: '.notdef', advanceWidth: 1000 }),
      new opentype.Glyph({ name: 'O', unicode: 79, advanceWidth: 1000, path }),
    ],
  });
  const text = { kind: 'text' as const, text: 'O', font: 'Curve Fixture', size: 10, hSpace: 0, vSpace: 0 };
  const [base] = textToSubs(text, curveFont);
  assert.equal(base.nodes.length, 2);
  const [contour] = textToSubs({ ...text, embolden: { value: 0.2, unit: 'mm' } }, curveFont);
  assert.ok(contour.nodes.some((node) => node.cin || node.cout));
  const right = Math.max(...flattenSub(contour, IDENT).map(({ X }) => X / SCALE));
  // Bei t = 0,5 wölbt sich die Kurve 3 mm über den Anker hinaus, plus 0,2 mm Versatz.
  assert.ok(Math.abs(right - base.nodes[0].x - 3.2) < 0.025, `Rechter Rand: ${right} mm`);
});
// „Fett“ als Eigenschaft eines Objekts darf nicht in die Text-Standardwerte des Dokuments geraten
await test('embolden: pro Objekt, nicht in den Text-Standardwerten', () => {
  const ed = Object.create(Editor.prototype) as any;
  Object.assign(ed, {
    doc: newDoc(), sel: [], tool: 'select', history: new History(), listeners: new Set(),
    nodeSel: new Set(), nodeSets: new Map(), segmentSets: new Map(), handleSets: new Map(),
    clipboard: [], isolation: null, drag: null, draft: null, snapVer: 0, alignGuides: [],
    currentLayer: 0, view: { zoom: 1, ox: 0, oy: 0 }, canvas: { style: {}, setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, top: 0 }) },
  });
  ed.redraw = ed.scheduleSave = ed.syncTextLinks = () => {};
  ed.doc.layers[0] = defaultLayer(0); ed.doc.layers[1] = defaultLayer(1);
  ed.emit = () => {};
  ed.snapshot = () => {};
  // Ein Text-Objekt wählen
  ed.sel = [{ id: 1, m: [1, 0, 0, 1, 10, 10], layer: 0, shape: { kind: 'text', text: 'Hallo', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0, bold: false, italic: false, upper: false, align: 'left', path: undefined, vt: undefined, maxW: undefined, maxH: undefined, fit: undefined } } as any];
  // „Fett“ auf dieses Objekt setzen – die Standardwerte bleiben unverändert
  ed.updateTexts({ embolden: { value: 0.5, unit: 'mm' } });
  assert.equal((ed.textDefaults as any).embolden, undefined, 'embolden darf nicht in die Standardwerte geraten');
  // Auch ohne „Fett“ wird nothing in die Standardschreiber geschrieben
  ed.updateTexts({});
  assert.equal((ed.textDefaults as any).embolden, undefined);
});

await test('embolden: zu große Schriftgröße lässt Auswahl, Standards und Undo unverändert', () => {
  const ed = Object.create(Editor.prototype) as Editor;
  const text = { kind: 'text' as const, text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0 };
  const plain = { id: 1, shape: { ...text } };
  const bold = { id: 2, shape: { ...text, embolden: { value: 1.5e13, unit: 'percent' as const } } };
  let snapshots = 0;
  Object.assign(ed, {
    textDefaults: { size: 10 }, selTexts: () => [plain, bold],
    snapshot: () => { snapshots++; }, emit: () => {}, touch: () => {}, saveTextDefaults: () => {},
  });
  assert.equal(ed.updateTexts({ size: 20 }), false);
  assert.match(ed.hint, /zu groß/);
  assert.equal(plain.shape.size, 10);
  assert.equal(bold.shape.size, 10);
  assert.equal(ed.textDefaults.size, 10);
  assert.equal(snapshots, 0);
  ed.updateTexts({ size: 12 });
  assert.equal(plain.shape.size, 12);
  assert.equal(bold.shape.size, 12);
  assert.equal(bold.shape.embolden.value, 1.5e13);
  assert.equal(snapshots, 1);
});

await test('embolden: Einheitenwechsel rechnet pro Text mit seiner Größe um (ein Undo-Schritt)', () => {
  const ed = Object.create(Editor.prototype) as InstanceType<typeof Editor>;
  const first = { shape: { kind: 'text' as const, size: 10, embolden: { value: 20, unit: 'percent' as const } } };
  const second = { shape: { kind: 'text' as const, size: 20, embolden: { value: 40, unit: 'percent' as const } } };
  let snapshots = 0;
  Object.assign(ed, {
    textDefaults: {},
    selTexts: () => [first, second],
    snapshot: () => { snapshots++; }, emit: () => {}, touch: () => {}, saveTextDefaults: () => {},
  });
  const toMillimetres = (shape: Readonly<TextShape>): Partial<TextShape> => ({
    embolden: convertEmboldenUnit(shape.embolden, shape.size, 'mm'),
  });
  second.shape.embolden.value = 1.5e13;
  assert.equal(ed.updateTexts(toMillimetres), false);
  assert.deepEqual(first.shape.embolden, { value: 20, unit: 'percent' });
  assert.deepEqual(second.shape.embolden, { value: 1.5e13, unit: 'percent' });
  assert.equal((ed.textDefaults as Record<string, unknown>).embolden, undefined);
  assert.equal(snapshots, 0);
  second.shape.embolden.value = 40;
  ed.updateTexts(toMillimetres);
  // Geometrie-erhaltend je Objekt: 20 % von 10 mm sind 2 mm, 40 % von 20 mm sind 8 mm.
  assert.deepEqual(first.shape.embolden, { value: 2, unit: 'mm' });
  assert.deepEqual(second.shape.embolden, { value: 8, unit: 'mm' });
  assert.equal((ed.textDefaults as Record<string, unknown>).embolden, undefined);
  assert.equal(snapshots, 1);
  ed.updateTexts((shape) => ({ embolden: convertEmboldenUnit(shape.embolden, shape.size, 'percent') }));
  assert.deepEqual(first.shape.embolden, { value: 20, unit: 'percent' });
  assert.deepEqual(second.shape.embolden, { value: 40, unit: 'percent' });
  assert.equal(snapshots, 2);
});

test('embolden: winzige Glyphe mit darstellbarem Versatz wirft statt still dünn zu bleiben', () => {
  assert.throws(
    () => textToSubs({ kind: 'text', text: 'O', font: 'Roboto', size: 0.001, hSpace: 0, vSpace: 0, embolden: { value: 0.2, unit: 'mm' } }, font),
    /zu klein/,
  );
  // Winziger Versatz rundet auf 0 µm und bleibt erlaubt (kein Fehler, keine Änderung).
  const base = textToSubs({ kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0 }, font);
  const tiny = textToSubs({ kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0, embolden: { value: 0.0000001, unit: 'mm' } }, font);
  assert.deepEqual(tiny, base);
});

test('embolden: riesiger Zeichenabstand wirft wie der Renderer statt still zu übernehmen', () => {
  assert.throws(
    () => textToSubs({ kind: 'text', text: 'OO', font: 'Roboto', size: 10, hSpace: 1e13, vSpace: 0, embolden: { value: 0.2, unit: 'mm' } }, font),
    /zu groß/,
  );
});

await testEmbolden('embolden: Geometrieprüfung vor der Änderung — riesiger Abstand ändert nichts', async () => {
  await withFonts([{ family: 'Roboto', bold: false, italic: false, buf: fontBuf.buffer.slice(fontBuf.byteOffset, fontBuf.byteOffset + fontBuf.byteLength) }], async () => {
    const ed = Object.create(Editor.prototype) as InstanceType<typeof Editor>;
    const first = { id: 1, shape: { kind: 'text' as const, text: 'OO', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0, bold: false, italic: false, embolden: { value: 0.2, unit: 'mm' as const } } };
    const second = { id: 2, shape: { kind: 'text' as const, text: 'OO', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0, bold: false, italic: false, embolden: { value: 0.2, unit: 'mm' as const } } };
    let snapshots = 0;
    Object.assign(ed, {
      textDefaults: {},
      selTexts: () => [first, second],
      snapshot: () => { snapshots++; }, emit: () => {}, touch: () => {}, saveTextDefaults: () => {},
    });
    assert.equal(ed.updateTexts({ hSpace: 1e13 }), false);
    assert.equal(first.shape.hSpace, 0);
    assert.equal(second.shape.hSpace, 0);
    assert.equal((ed.textDefaults as Record<string, unknown>).hSpace, undefined);
    assert.equal(snapshots, 0);
    ed.updateTexts({ hSpace: 1 });
    assert.equal(first.shape.hSpace, 1);
    assert.equal(second.shape.hSpace, 1);
    assert.equal(snapshots, 1);
  });
});

await testEmbolden('embolden: Speichern/Öffnen, Kopieren/Einfügen und Undo/Redo behalten das Feld', async () => {
  const ed = Object.create(Editor.prototype) as InstanceType<typeof Editor>;
  Object.assign(ed, {
    doc: newDoc(), sel: [], tool: 'select', history: new History(), textDefaults: {},
    isolation: null, batching: false, nodeSel: new Set(), nodeSets: new Map(), segmentSets: new Map(), handleSets: new Map(),
    clipboard: [] as never[],
    emit: () => {}, scheduleSave: () => {}, touchVarText: () => {}, saveTextDefaults: () => {},
  });
  ed.redraw = () => {};
  const text = { kind: 'text' as const, text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0 };
  const obj = { id: 1, m: [1, 0, 0, 1, 10, 10], layer: 0, shape: { ...text, embolden: { value: 0.5, unit: 'mm' as const } } };
  ed.doc.objs.push(obj as never);
  (ed as { sel: unknown[] }).sel = [obj];
  ed.updateTexts({ embolden: { value: 1, unit: 'mm' } });
  assert.deepEqual((obj.shape as { embolden: unknown }).embolden, { value: 1, unit: 'mm' });
  assert.equal((ed.textDefaults as Record<string, unknown>).embolden, undefined);
  assert.equal(ed.history.position, 1);
  ed.doUndo();
  assert.deepEqual((ed.doc.objs[0] as typeof obj).shape.embolden, { value: 0.5, unit: 'mm' });
  ed.doRedo();
  assert.deepEqual((ed.doc.objs[0] as typeof obj).shape.embolden, { value: 1, unit: 'mm' });
  ed.setSel([ed.doc.objs[0]] as never[]);
  ed.copy();
  ed.paste();
  assert.equal(ed.doc.objs.length, 2);
  assert.deepEqual(((ed.doc.objs[1] as typeof obj).shape as { embolden: unknown }).embolden, { value: 1, unit: 'mm' });
  ed.load(ed.state());
  assert.equal(ed.doc.objs.length, 2);
  for (const o of ed.doc.objs) assert.deepEqual(((o as typeof obj).shape as { embolden: unknown }).embolden, { value: 1, unit: 'mm' });
});

await test('embolden: Größenformel behält bei einem zu großen Ergebnis die letzte gültige Größe', () => {
  const ed = Object.create(Editor.prototype) as Editor;
  ed.touch = () => {};
  const obj = {
    id: 1, layer: 0, m: [1, 0, 0, 1, 0, 0], bind: { size: 'Height' },
    shape: {
      kind: 'text', text: 'O', font: 'Roboto', size: 10, hSpace: 0, vSpace: 0,
      embolden: { value: 1.5e13, unit: 'percent' },
    },
  } satisfies import('../src/model').Obj;
  const issues = ed.applyObjBinds(obj, new Map([['height', 20]]));
  assert.equal(issues[0]?.key, 'size');
  assert.match(issues[0].msg, /zu groß/);
  assert.equal(obj.shape.size, 10);
  assert.deepEqual(ed.applyObjBinds(obj, new Map([['height', 12]])), []);
  assert.equal(obj.shape.size, 12);
});

if (failed) {
  console.log(`\n${failed} Test(s) fehlgeschlagen`);
  process.exit(1);
}
console.log('\nAlle Tests bestanden');
