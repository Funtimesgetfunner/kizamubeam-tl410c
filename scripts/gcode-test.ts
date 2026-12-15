// Tests der Maschinenausgabe: Start-/End-Skripte, „Start Here“, Vorschau gegen Job. Aufruf: npm run test:gcode
import './core-fixtures-env';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { buildJob, burns, dwellLines, effOrderOf, flattenSub, isManualOrder, leadMarks, checkBed, DEFAULT_ROTARY, Device, estimate, fireLines, frameGCode, gcodeFooter, gcodeInserts, jogLines, jogToLines, META_PREFIX, moveLines as rapidTo, MOVE_CUT, MOVE_ENGRAVE, MOVE_TRAVEL, Moves, newDevice, OrderOpts, prepareGCode, Rotary, rotaryMoves, rotaryTestLines, sameMoves, sharpestCorner, startHere, writeGCode, zJogLines, addTabs, perforate, cutPath, firstLaserMove, moveStartPoint, Poly } from '../src/gcode';
import { emptyStatus, parseStatus, WorkOffset } from '../src/machine';
import { cancelStartPoints, scheduleStartPoints, setStartPointJobFactory } from '../src/startPoints';
import { makeJob } from '../src/laser';
import type { Editor } from '../src/editor';
import { defaultImageLayer, defaultLayer, imageOutput, defaultSubLayer, Layer, loadDoc, normalizeLayer, Obj, defaultTabs, defaultLead } from '../src/model';
import { dedupPolys } from '../src/dedup';
import { withFonts } from '../src/fonts';

let failed = 0;
// Overlay-Planung braucht den registrierten Ablauf (Produktion: buildLaser in laser.ts).
setStartPointJobFactory((target) => makeJob(target, true, undefined, true));
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n${(e as Error).stack}`);
  }
}

const motion = (lines: string[]) => lines.filter((l) => /^G[01]\b|^[XY]/.test(l));

await test('Moves: Z-Versatz bleibt über mehrere Kapazitätsgrenzen erhalten', () => {
  const mv = new Moves();
  const capacity = mv.z.length;
  const count = capacity * 2 + 1;
  for (let i = 0; i < count; i++) {
    mv.zCur = i < capacity ? 0 : i < capacity * 2 ? 0.5 : 1;
    mv.push(i, 0, 1200, 0.5, 1);
  }
  assert.equal(mv.z.length, mv.x.length);
  for (let i = 0; i < count; i++) {
    assert.equal(mv.z[i], i < capacity ? 0 : i < capacity * 2 ? 0.5 : 1, `Z bei Bewegung ${i}`);
  }
});

await test('End-Skript nach M5 und vor dem Programmende', () => {
  const endScript = 'G0 X0 Y0\n\n  M8  \n';
  assert.deepEqual(gcodeFooter({ ...newDevice({ fw: 'fluidnc' }), endScript }), ['M5', 'G0 X0 Y0', 'M8', 'M2']);
  assert.deepEqual(gcodeFooter({ ...newDevice({ fw: 'marlin' }), endScript }), ['M5', 'G0 X0 Y0', 'M8', 'M400']);
  assert.deepEqual(gcodeFooter({ ...newDevice({ fw: 'smoothie' }), endScript }), ['G0 X0 Y0', 'M8']);
  assert.deepEqual(gcodeFooter(newDevice({ fw: 'fluidnc' })), ['M5', 'M2']);
});

function sampleMoves(): Moves {
  const mv = new Moves(0, 0);
  mv.push(10, 0, 0, 0, 1);
  mv.push(20, 0, 1000, 0.5, 1);
  mv.push(20, 10, 1000, 0.5, 1);
  mv.push(0, 0, 0, 0, -1);
  return mv;
}
const jobOf = (mv: Moves, air: number[] = []) => ({ moves: mv, bounds: { x0: 10, y0: 0, x1: 20, y1: 10 }, travel: null, hull: [], warnings: [], offset: { x: 0, y: 0 }, air });

await test('Start-Skript nach G21/G90/M4, End-Skript am Ende', () => {
  const d = { ...newDevice({ fw: 'fluidnc' }), startScript: 'M7\nG4 P1', endScript: 'M9' };
  const mv = sampleMoves();
  const g = writeGCode(jobOf(mv), d, estimate(mv, d)).lines;
  const k = g.indexOf('G21');
  assert.deepEqual(g.slice(k, k + 5), ['G21', 'G90', 'M4 S0', 'M7', 'G4 P1']);
  assert.deepEqual(g.slice(-3), ['M5', 'M9', 'M2']);
  assert.equal(g.length, motion(g).length + k + 5 + 3);
});

await test('Start Here mitten in einer Laserbewegung', () => {
  const mv = startHere(sampleMoves(), 1, 0.5);
  assert.equal(mv.n, 4);
  assert.deepEqual([mv.x[0], mv.y[0], mv.f[0], mv.s[0]], [15, 0, 0, 0]);
  assert.deepEqual([mv.x[1], mv.f[1], mv.s[1]], [20, 1000, 0.5]);
  const d = newDevice({ fw: 'fluidnc' });
  const g = motion(writeGCode(jobOf(mv), d, estimate(mv, d)).lines);
  assert.deepEqual(g, ['G0 X15 Y0', 'G1 X20 S500 F1000', 'Y10', 'G0 X0 Y0']);
});

await test('Start Here in einem Eilgang und am Ende einer Bewegung', () => {
  let mv = startHere(sampleMoves(), 0, 0.3);
  assert.deepEqual([mv.n, mv.x[0], mv.y[0], mv.x[1]], [4, 10, 0, 20]);
  mv = startHere(sampleMoves(), 1, 1);
  assert.deepEqual([mv.n, mv.x[0], mv.y[0], mv.x[1], mv.y[1]], [3, 20, 0, 20, 10]);
  mv = startHere(sampleMoves(), 3, 0);
  assert.equal(burns(mv), false);
  assert.equal(startHere(sampleMoves(), 4, 0).n, 0);
});

await test('Start Here schaltet Air Assist vor dem Anfahren ein', () => {
  const d = newDevice({ fw: 'fluidnc' });
  const mv = startHere(sampleMoves(), 2, 0.5);
  const g = writeGCode(jobOf(mv, [1]), d, estimate(mv, d)).lines;
  const i = g.indexOf('M8');
  assert.ok(i >= 0 && g[i + 1] === 'G0 X20 Y5', g.join('\n'));
  // Die Rückfahrt zum Start gehört zu keinem Layer: Air Assist ist dabei schon aus
  assert.deepEqual(g.slice(-4), ['M9', 'G0 X0 Y0', 'M5', 'M2']);
});

// Vorschau und Job: gleiche Bahnen und Reihenfolge, nur verschoben (sonst passt „Start Here“ nicht)
for (const startFrom of ['absolute', 'user', 'current'] as const) {
  await test(`Vorschau entspricht dem Job (Starten ab: ${startFrom})`, async () => {
    const objs: Obj[] = [];
    for (let i = 0; i < 12; i++)
      objs.push({ id: i + 1, m: [1, 0, 0, 1, 40 + ((i * 37) % 200), 50 + ((i * 53) % 150)], layer: 1, shape: { kind: i % 2 ? 'rect' : 'ellipse', w: 20, h: 10, r: 0, rx: 8, ry: 5 } as never });
    const doc = loadDoc({ bed: { w: 400, h: 400 }, objs, layers: {} });
    const device = { ...newDevice({ fw: 'fluidnc' }), startFrom, jobOrigin: 6 };
    const inp = { doc, layer: (i: number) => ({ ...defaultLayer(i), mode: 'line' as const }), imgLayer: () => defaultImageLayer(), device, position: { x: 123, y: 77 } };
    const prev = await buildJob({ ...inp, forPreview: true });
    const real = await buildJob(inp);
    assert.ok(real.moves.n > 20);
    assert.ok(sameMoves(prev.moves, real.moves, real.offset));
    if (startFrom !== 'absolute') assert.ok(real.offset.x || real.offset.y);
    // Vorschau liegt auf dem Bett, der Job beginnt am Ursprung bzw. an der Laserposition
    assert.deepEqual(prev.bounds, { x0: real.bounds!.x0 - real.offset.x, y0: real.bounds!.y0 - real.offset.y, x1: real.bounds!.x1 - real.offset.x, y1: real.bounds!.y1 - real.offset.y });
    if (startFrom === 'current') assert.deepEqual([real.moves.x0, real.moves.y0], [123, 77]);
  });
}

// Gesetzter Startpunkt (Set Start Point): die Optimierung beginnt dort und behält die Richtung
for (const fixed of [false, true]) {
  await test(`Startpunkt ${fixed ? 'gesetzt: bleibt' : 'frei: nächster Knoten'}`, async () => {
    const sq = { closed: true, nodes: [{ x: 100, y: 300 }, { x: 120, y: 300 }, { x: 120, y: 320 }, { x: 100, y: 320 }], ...(fixed ? { start: true } : {}) };
    const ln = { closed: false, nodes: [{ x: 300, y: 300 }, { x: 200, y: 300 }], ...(fixed ? { start: true } : {}) };
    const objs: Obj[] = [
      { id: 1, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'path', subs: [sq] } },
      { id: 2, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'path', subs: [ln] } },
    ];
    const doc = loadDoc({ bed: { w: 400, h: 400 }, objs, layers: {} });
    const device = { ...newDevice({ fw: 'fluidnc' }), startFrom: 'absolute' as const, optInnerFirst: true, optTravel: true, returnHome: false };
    const job = await buildJob({ doc, layer: (i: number) => ({ ...defaultLayer(i), mode: 'line' as const }), imgLayer: () => defaultImageLayer(), device });
    const mv = job.moves;
    // erste Eilfahrt: zur Ecke des Quadrats
    const first = [mv.x[0], mv.y[0]];
    assert.deepEqual(first, fixed ? [100, 100] : [100, 80]);
    // zweite Eilfahrt: zur Linie; frei am näheren Ende (200), gesetzt am Anfang (300)
    let k = 1;
    while (k < mv.n && mv.f[k] !== 0) k++;
    assert.deepEqual([mv.x[k], mv.y[k]], fixed ? [300, 100] : [200, 100]);
  });
}

// Issue #148: a start point set on a contour must survive the kerf offset, in the preview and in the job
const firstRapid = (mv: Moves) => [Math.round(mv.x[0] * 100) / 100, Math.round(mv.y[0] * 100) / 100];
/** Direction of the first contour: sign of the shoelace area of the burning moves after the first rapid */
function firstContourArea(mv: Moves) {
  const xs = [mv.x[0]],
    ys = [mv.y[0]];
  for (let i = 1; i < mv.n && mv.f[i] !== 0; i++) (xs.push(mv.x[i]), ys.push(mv.y[i]));
  let a = 0;
  for (let i = 0; i < xs.length; i++) {
    const j = (i + 1) % xs.length;
    a += xs[i] * ys[j] - xs[j] * ys[i];
  }
  return a / 2;
}
for (const kerf of [0, 0.2, -0.2]) {
  await test(`Startpunkt gesetzt, Kerf ${kerf}: Vorschau und Job beginnen am gesetzten Knoten`, async () => {
    const corners = [{ x: 100, y: 300 }, { x: 120, y: 300 }, { x: 120, y: 320 }, { x: 100, y: 320 }];
    const jobAt = async (idx: number | null, reverse = false) => {
      const sp: { closed: boolean; nodes: { x: number; y: number }[]; start?: boolean } = { closed: true, nodes: corners.map((p) => ({ ...p })) };
      if (idx !== null) {
        sp.nodes = sp.nodes.slice(idx).concat(sp.nodes.slice(0, idx));
        if (reverse) sp.nodes = [sp.nodes[0], ...sp.nodes.slice(1).reverse()];
        sp.start = true;
      }
      const doc = loadDoc({ bed: { w: 400, h: 400 }, objs: [{ id: 1, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'path', subs: [sp] } }], layers: {} });
      const device = { ...newDevice({ fw: 'fluidnc' }), startFrom: 'absolute' as const, optInnerFirst: true, optTravel: true, returnHome: false };
      const inp = { doc, layer: (i: number) => ({ ...defaultLayer(i), mode: 'line' as const, kerf }), imgLayer: () => defaultImageLayer(), device };
      const prev = await buildJob({ ...inp, forPreview: true });
      const real = await buildJob(inp);
      assert.ok(sameMoves(prev.moves, real.moves, real.offset), 'preview and job differ');
      return real.moves;
    };
    // Machine Y is flipped (bed 400): node (120, 320) → (120, 80), node (100, 300) → (100, 100)
    const free = await jobAt(null);
    const near = await jobAt(2);
    const far = await jobAt(0);
    const fx = firstRapid(far),
      nx = firstRapid(near);
    assert.ok(Math.hypot(nx[0] - 120, nx[1] - 80) <= Math.abs(kerf) * 1.5 + 1e-6, `near start ${nx}`);
    assert.ok(Math.hypot(fx[0] - 100, fx[1] - 100) <= Math.abs(kerf) * 1.5 + 1e-6, `far start ${fx}`);
    assert.notDeepEqual(fx, firstRapid(free), 'changing the start point changes the rapid move');
    // Direction is kept, and reversing it flips the contour orientation
    const rev = await jobAt(0, true);
    assert.deepEqual(firstRapid(rev), fx);
    assert.ok(Math.sign(firstContourArea(rev)) === -Math.sign(firstContourArea(far)), 'reversed direction');
  });
}

// ---------- Konturfolgende Füllung ----------

const offsetJob = (objs: Obj[], interval = 1, passes = 1, maxRings = 0, forPreview = false) =>
  buildJob({
    doc: loadDoc({ bed: { w: 400, h: 400 }, objs, layers: {} }),
    layer: (i: number) => ({ ...defaultLayer(i), mode: 'fill' as const, fillStyle: 'offset' as const, interval, passes, maxRings }),
    imgLayer: () => defaultImageLayer(),
    device: { ...newDevice({ fw: 'fluidnc' }), startFrom: 'absolute' as const, returnHome: false },
    forPreview,
  });
/** Zusammenhängende Laserstrecken zwischen Eilfahrten. */
function ringsOf(mv: Moves) {
  const rings: { x: number[]; y: number[] }[] = [];
  for (let i = 0; i < mv.n; i++) {
    if (mv.s[i] === 0) rings.push({ x: [mv.x[i]], y: [mv.y[i]] });
    else (rings.at(-1)!.x.push(mv.x[i]), rings.at(-1)!.y.push(mv.y[i]));
  }
  return rings;
}

function engraveCrossings(mv: Moves, axis: 'x' | 'y', at: number, coordinates = (x: number, y: number) => ({ x, y })): number[] {
  const across = axis === 'x' ? 'y' : 'x';
  const hits: number[] = [];
  for (let i = 1; i < mv.n; i++) {
    if (mv.cls[i] !== MOVE_ENGRAVE) continue;
    const a = coordinates(mv.x[i - 1], mv.y[i - 1]), b = coordinates(mv.x[i], mv.y[i]);
    if ((a[axis] > at) === (b[axis] > at)) continue;
    const t = (at - a[axis]) / (b[axis] - a[axis]);
    hits.push(a[across] + t * (b[across] - a[across]));
  }
  return hits.sort((a, b) => a - b).map(x => +x.toFixed(3));
}

function offsetT(cap: number, rotation = 0): Obj {
  const c = Math.cos(rotation), s = Math.sin(rotation);
  return {
    id: 1, m: [c, s, -s, c, 100, 100], layer: 1, shape: {
      kind: 'path', subs: [{ closed: true, nodes: [
        { x: 0, y: 0 }, { x: 24, y: 0 }, { x: 24, y: cap }, { x: 15, y: cap },
        { x: 15, y: cap + 12 }, { x: 9, y: cap + 12 }, { x: 9, y: cap }, { x: 0, y: cap },
      ] }],
    },
  };
}

await test('Kontur folgend: Quadrat in Ringen nach innen, erster Ring einen halben Abstand innerhalb', async () => {
  const objs: Obj[] = [{ id: 1, m: [1, 0, 0, 1, 100, 100], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never }];
  const job = await offsetJob(objs);
  const rings = ringsOf(job.moves);
  // Abstand 1 mm, Kante 10 mm: Ringe bei 0,5 / 1,5 / … / 4,5 mm innerhalb
  assert.equal(rings.length, 5);
  rings.forEach((r, k) => {
    assert.ok(Math.abs(r.x.at(-1)! - r.x[0]) < 1e-9 && Math.abs(r.y.at(-1)! - r.y[0]) < 1e-9, 'Ring geschlossen');
    const w = Math.max(...r.x) - Math.min(...r.x);
    assert.ok(Math.abs(w - (9 - 2 * k)) < 0.01, `Ring ${k}: Breite ${w}`);
  });
  // Von außen nach innen, jeder Ring beginnt nah am Ende des vorigen
  for (let k = 1; k < rings.length; k++) assert.ok(Math.hypot(rings[k].x[0] - rings[k - 1].x[0], rings[k].y[0] - rings[k - 1].y[0]) < 1.5);
  // Gesamter Lauf bleibt innerhalb des Quadrats
  for (let i = 0; i < job.moves.n; i++) assert.ok(job.moves.x[i] >= 100.49 && job.moves.x[i] <= 109.51);
});

await test('Kontur folgend: Löcher bleiben frei, Inseln nacheinander, Durchgänge wiederholt', async () => {
  // Rahmen 20×20 mit Loch 10×10 (gerade-ungerade) und daneben ein zweites Quadrat
  const objs: Obj[] = [
    { id: 1, m: [1, 0, 0, 1, 100, 100], layer: 1, shape: { kind: 'rect', w: 20, h: 20, r: 0 } as never },
    { id: 2, m: [1, 0, 0, 1, 105, 105], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never },
    { id: 3, m: [1, 0, 0, 1, 200, 100], layer: 1, shape: { kind: 'rect', w: 4, h: 4, r: 0 } as never },
  ];
  const job = await offsetJob(objs);
  const one = ringsOf(job.moves);
  // Im 5-mm-Rahmen liegen die regulären Bahnen 0,5 und 1,5 mm von den Kanten weg.
  // Wo die beiden Flanken der letzten Stufe zusammenfallen, wird der mittlere Steg nur einmal graviert.
  const frame = one.filter((r) => Math.max(...r.x) < 150),
    small = one.filter((r) => Math.min(...r.x) > 150);
  assert.equal(small.length, 2);
  assert.deepEqual(engraveCrossings(job.moves, 'x', 110).filter(y => y < 285), [280.5, 281.5, 282.5, 283.5, 284.5]);
  // Nichts im Loch (x 105…115, y 285…295 auf dem Bett mit y nach oben)
  for (const r of frame) for (let i = 0; i < r.x.length; i++) assert.ok(!(r.x[i] > 104.9 && r.x[i] < 115.1 && r.y[i] > 284.9 && r.y[i] < 295.1));
  // Erst eine Insel ganz, dann die andere
  const side = one.map((r) => (Math.max(...r.x) < 150 ? 'a' : 'b')).join('');
  assert.ok(/^a+b+$|^b+a+$/.test(side), side);
  const two = ringsOf((await offsetJob(objs, 1, 2)).moves);
  assert.equal(two.length, 2 * one.length);
});

await test('Kontur folgend: Max. Ringe beschränkt die Ring-Stufen je Insel', async () => {
  const objs: Obj[] = [{ id: 1, m: [1, 0, 0, 1, 100, 100], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never }];
  const full = ringsOf((await offsetJob(objs)).moves);
  assert.equal(full.length, 5);
  const limited = ringsOf((await offsetJob(objs, 1, 1, 2)).moves);
  assert.equal(limited.length, 2);
  const w = limited.map((r) => Math.max(...r.x) - Math.min(...r.x));
  assert.ok(Math.abs(w[0] - 9) < 0.01 && Math.abs(w[1] - 7) < 0.01, `Ringe bei 0,5/1,5 mm: ${w}`);
  // Unbegrenzt (0) bleibt das bisherige Verhalten
  assert.equal(ringsOf((await offsetJob(objs, 1, 1, 0)).moves).length, 5);
  // Durchgänge wiederholen nur die begrenzten Ringe
  const two = ringsOf((await offsetJob(objs, 1, 2, 2)).moves);
  assert.equal(two.length, 4);
});

await test('Kontur folgend: Max. Ringe je Insel — Rahmen mit Loch', async () => {
  // Rahmen 20×20 mit Loch 10×10 (gerade-ungerade)
  const objs: Obj[] = [
    { id: 1, m: [1, 0, 0, 1, 100, 100], layer: 1, shape: { kind: 'rect', w: 20, h: 20, r: 0 } as never },
    { id: 2, m: [1, 0, 0, 1, 105, 105], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never },
  ];
  const one = ringsOf((await offsetJob(objs, 1, 1, 1)).moves);
  // 1 Ring je Insel-Seite: außen und Loch jeweils ein Ring bei 0,5 mm innerhalb
  assert.equal(one.length, 2);
  for (const r of one) for (let i = 0; i < r.x.length; i++) assert.ok(!(r.x[i] > 104.9 && r.x[i] < 115.1 && r.y[i] > 284.9 && r.y[i] < 295.1));
});

await test('Kontur folgend: Sliver-Stufe wird nicht doppelt gelasert', async () => {
  // Rahmen 12×12 mit Loch 10×10 (1 mm Breite): die parallelen Strecken der letzten Stufe
  // fallen zusammen und werden je nur einmal mit eingeschaltetem Laser abgefahren.
  const objs: Obj[] = [
    { id: 1, m: [1, 0, 0, 1, 100, 100], layer: 1, shape: { kind: 'rect', w: 12, h: 12, r: 0 } as never },
    { id: 2, m: [1, 0, 0, 1, 101, 101], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never },
  ];
  const { moves } = await offsetJob(objs);
  assert.deepEqual(engraveCrossings(moves, 'x', 106), [288.5]);
  assert.deepEqual(engraveCrossings(moves, 'y', 294), [100.5, 111.5]);
});

await test('Kontur folgend: Loch überdeckt die Insel — keine Ringe', async () => {
  // Rahmen 10×10 mit Loch 9×9 (0,5 mm Breite): bei 0,5 mm Tiefe ist das Material verschwunden.
  // Der Versatz schrumpft die Material-Schale auf Netto-Fläche ≤ 0,01 mm² — keine Ringe.
  const objs: Obj[] = [
    { id: 1, m: [1, 0, 0, 1, 100, 100], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never },
    { id: 2, m: [1, 0, 0, 1, 100.5, 100.5], layer: 1, shape: { kind: 'rect', w: 9, h: 9, r: 0 } as never },
  ];
  const rings = ringsOf((await offsetJob(objs)).moves);
  assert.equal(rings.length, 0);
});

await test('Kontur folgend: enge Doppelspur im T-Querbalken wird zur offenen Mittellinie', async () => {
  const { moves } = await offsetJob([offsetT(5.2)]);
  const cap = [295.3, 296.35, 297.4, 298.45, 299.5];
  assert.deepEqual(engraveCrossings(moves, 'x', 106), cap);
  assert.deepEqual(engraveCrossings(moves, 'x', 118), cap);
  assert.ok(!engraveCrossings(moves, 'x', 112).includes(297.4), 'keine gravierte Verbindung zwischen den zwei Mittellinien');
  assert.deepEqual(engraveCrossings(moves, 'y', 290), [109.5, 110.5, 111.5, 112.5, 113.5, 114.5]);
  // Zwei Stufen reichen nicht bis zur Engstelle und bleiben bei den vorgesehenen Abständen.
  const limited = await offsetJob([offsetT(5.2)], 1, 1, 2);
  assert.deepEqual(engraveCrossings(limited.moves, 'x', 106), [295.3, 296.3, 298.5, 299.5]);
});

await test('Kontur folgend: mäßige Engstelle staffelt innere Ringe nach außen, auch gedreht', async () => {
  const rotation = Math.PI / 7;
  const c = Math.cos(rotation), s = Math.sin(rotation);
  const { moves } = await offsetJob([offsetT(5.8, rotation)]);
  const local = (x: number, y: number) => ({ x: (x - 100) * c + (300 - y) * s, y: (300 - y) * c - (x - 100) * s });
  assert.deepEqual(engraveCrossings(moves, 'x', 6, local), [0.5, 1.46, 2.42, 3.38, 4.34, 5.3]);
  assert.deepEqual(engraveCrossings(moves, 'y', 10, local), [9.5, 10.5, 11.5, 12.5, 13.5, 14.5]);
});

await test('Kontur folgend: bei einem Ring entscheidet der halbe Sollabstand über die Mittellinie', async () => {
  for (const [height, expected] of [[1.25, [299.375]], [1.5, [299.25]], [1.75, [298.75, 299.5]]] as const) {
    const obj: Obj = { id: 1, m: [1, 0, 0, 1, 100, 100], layer: 1, shape: { kind: 'rect', w: 12, h: height, r: 0 } as never };
    const { moves } = await offsetJob([obj]);
    assert.deepEqual(engraveCrossings(moves, 'x', 106), expected);
  }
});

await test('Kontur folgend: keine Mikro-Eilfahrten an weichen Übergängen', async () => {
  // Kosinus-Ausläufe und das Zusammenführen zur Mitte dürfen keine Eilfahrt-Fragmente
  // unter 0,05 mm hinterlassen: weder Knicke in der gravierten Bahn noch Laser-an/aus-Stottern.
  for (const objs of [[offsetT(5.2)], [offsetT(5.8)]]) {
    const { moves } = await offsetJob(objs);
    for (let i = 1; i < moves.n; i++) {
      if (moves.cls[i] !== MOVE_TRAVEL) continue;
      const ax = moves.x[i - 1], ay = moves.y[i - 1], bx = moves.x[i], by = moves.y[i];
      if (![ax, bx].every((x) => x > 99 && x < 125) || ![ay, by].every((y) => y > 281 && y < 301)) continue;
      assert.ok(Math.hypot(bx - ax, by - ay) >= 0.05, `Mikro-Eilfahrt ${(Math.hypot(bx - ax, by - ay)).toFixed(4)} mm bei ${ax},${ay}`);
    }
  }
});

// ---------- Drehachse ----------

const rotDev = (r: Partial<Rotary>, extra: Partial<Device> = {}): Device => ({ ...newDevice({ fw: 'fluidnc' }), ...extra, rotary: { ...DEFAULT_ROTARY, enabled: true, ...r } });
const moveLines = (lines: string[]) => lines.filter((l) => /^G[01]\b|^[XYAZ]/.test(l));

await test('Drehachse am Y-Anschluss: Y gestreckt, Vorschub auf der Oberfläche gleich', () => {
  // Walze Ø 10 mm, 20π mm Achsweg je Umdrehung: 1 mm Oberfläche = 2 mm Y
  const d = rotDev({ kind: 'roller', axis: 'Y', rollerDiam: 10, perRev: 20 * Math.PI });
  const mv = sampleMoves();
  const g = writeGCode(jobOf(mv), d, estimate(mv, d)).lines;
  assert.deepEqual(moveLines(g), ['G0 X10 Y0', 'G1 X20 S500 F1000', 'Y20 F2000', 'G0 X0 Y0']);
  assert.ok(!g.some((l) => l.startsWith('G92')));
});

await test('Drehachse aus: G-Code unverändert', () => {
  const d = rotDev({ kind: 'roller', axis: 'A', rollerDiam: 10, perRev: 360 }, {});
  d.rotary.enabled = false;
  const mv = sampleMoves();
  assert.deepEqual(moveLines(writeGCode(jobOf(mv), d, estimate(mv, d)).lines), ['G0 X10 Y0', 'G1 X20 S500 F1000', 'Y10', 'G0 X0 Y0']);
});

await test('Eigene Achse A mit Futter: Grad statt Y, G92 A0 zu Beginn', () => {
  // Objekt Ø 360/π mm: Umfang 360 mm, also 1 mm = 1°; Start bei Y 50 (aktuelle Position)
  const d = rotDev({ kind: 'chuck', axis: 'A', objectDiam: 360 / Math.PI, perRev: 360 });
  const mv = new Moves(5, 50);
  mv.push(5, 60, 0, 0, 1);
  mv.push(15, 60, 600, 1, 1);
  mv.push(15, 40, 600, 1, 1);
  mv.push(5, 50, 0, 0, -1);
  const g = writeGCode(jobOf(mv), d, estimate(mv, d)).lines;
  const k = g.indexOf('G21');
  assert.deepEqual(g.slice(k, k + 4), ['G21', 'G90', 'G92 A0', 'M4 S0']);
  assert.deepEqual(moveLines(g), ['G0 X5 A10', 'G1 X15 S1000 F600', 'A-10', 'G0 X5 A0']);
  assert.ok(!moveLines(g).some((l) => /Y/.test(l)));
});

await test('Drehrichtung umkehren spiegelt um den Startpunkt', () => {
  const d = rotDev({ kind: 'chuck', axis: 'Y', objectDiam: 100 / Math.PI, perRev: 100, mirror: true });
  const mv = new Moves(0, 50);
  mv.push(0, 60, 0, 0, 1);
  const g = moveLines(writeGCode(jobOf(mv), d, estimate(mv, d)).lines);
  assert.deepEqual(g, ['G0 X0 Y40']);
});

await test('Rahmen mit Drehachse fährt zum Start zurück', () => {
  const d = rotDev({ kind: 'chuck', axis: 'A', objectDiam: 360 / Math.PI, perRev: 360 });
  const job = { ...jobOf(new Moves(0, 0)), bounds: { x0: 10, y0: 0, x1: 20, y1: 5 } };
  const start = { x: 5, y: 6 };
  const g = frameGCode(job, d, false, start)!.lines;
  assert.deepEqual(g.slice(0, 3), ['G21', 'G90', 'G92 A0']);
  assert.ok(g.includes('G1 X20 A0 S0 F3000'), g.join('\n'));
  assert.ok(g.includes('G1 X20 A5'), g.join('\n'));
  assert.deepEqual(g.slice(-2), ['M5', 'G0 X5 A0']);
  const y = rotDev({ kind: 'chuck', axis: 'Y', objectDiam: 100 / Math.PI, perRev: 200 });
  assert.deepEqual(frameGCode(job, y, false, start)!.lines.slice(-2), ['M5', 'G0 X5 Y6']);
  // Ohne bekannte Kopfposition keine Fahrt zum geplanten Job-Start.
  assert.equal(moveLines(frameGCode(job, d, false)!.lines).at(-1), 'G1 X10 A0');
  const g0 = frameGCode(job, newDevice({ fw: 'fluidnc' }), false)!.lines;
  assert.deepEqual(g0, ['G21', 'G90', 'G0 X10 Y0', 'G1 X20 Y0 S0 F3000', 'G1 X20 Y5', 'G1 X10 Y5', 'G1 X10 Y0', 'M5']);
  // xTool only moves after a program end, so the frame keeps M2
  assert.deepEqual(frameGCode(job, newDevice({ fw: 'xtool' }), false)!.lines.slice(-2), ['M5', 'M2']);
});

await test('Rechteck und Kontur kehren mit ausgeschaltetem Laser zur Werkstückposition zurück', () => {
  const job = { ...jobOf(new Moves(0, 0)), hull: [{ x: 12, y: 2 }, { x: 18, y: 4 }, { x: 15, y: 8 }] };
  const start = { x: 5, y: 6 };
  for (const fw of ['fluidnc', 'marlin', 'smoothie'] as const) {
    const d = newDevice({ fw, frameLaser: true, framePower: 1 });
    for (const contour of [false, true]) {
      const { lines: g, returnAt } = frameGCode(job, d, contour, start)!;
      const last = g.indexOf('G0 X5 Y6');
      assert.equal(returnAt, last, fw);
      assert.equal(moveLines(g).at(-1), 'G0 X5 Y6', fw);
      assert.equal(moveLines(g).at(-2), contour ? 'G1 X12 Y2' : 'G1 X10 Y0', fw);
      if (fw === 'fluidnc') assert.equal(g[last - 1], 'M5', fw);
      if (fw === 'marlin') assert.deepEqual(g.slice(-4), ['M5', 'M400', 'G0 X5 Y6', 'M400']);
    }
    assert.deepEqual(frameGCode(job, d, false, { x: NaN, y: 6 }), frameGCode(job, d, false));
  }
  const pointer = newDevice({ fw: 'fluidnc', pointerOffset: { x: 2, y: 1, enabled: true } });
  const g = moveLines(frameGCode(job, pointer, true, start)!.lines);
  assert.equal(g[0], 'G0 X10 Y1');
  assert.equal(g.at(-1), 'G0 X5 Y6');
  const ruidaLit = newDevice({ fw: 'ruida', frameLaser: true, framePower: 5 });
  assert.equal(frameGCode(job, ruidaLit, false, start)!.returnAt, null);
  const xtool = frameGCode(job, newDevice({ fw: 'xtool' }), false, start)!;
  assert.equal(xtool.returnAt, null);
  assert.equal(xtool.lines.at(-1), 'M2');
  const ruida = frameGCode(job, newDevice({ fw: 'ruida' }), false)!;
  assert.equal(ruida.lines[ruida.returnAt!], 'G0');
});

await test('Testfeuer: Befehle je Firmware, Leistung in %', () => {
  const grbl = newDevice({ fw: 'grbl' });
  assert.deepEqual(fireLines(grbl, 1), ['G1 F1000', 'M3 S10']);
  assert.deepEqual(fireLines(grbl, 100), ['G1 F1000', 'M3 S1000']);
  const marlin = newDevice({ fw: 'marlin' });
  assert.ok(fireLines(marlin, 1)[0].startsWith('M3 S'));
  assert.ok(fireLines(marlin, 100)[0].startsWith('M3 S'));
  const sm = newDevice({ fw: 'smoothie' });
  assert.ok(fireLines(sm, 1)[0].startsWith('fire '));
  assert.ok(!fireLines(sm, 1)[0].includes('M3'));
});

await test('Verfahren und Testdrehung auf der Drehachse', () => {
  const d = rotDev({ kind: 'roller', axis: 'A', rollerDiam: 20, objectDiam: 80, perRev: 360 });
  // 1 mm Oberfläche = 360 / (20π) °
  assert.deepEqual(jogLines(d, 0, 20 * Math.PI, 1000), ['$J=G91 G21 A360 F' + Math.round((1000 * 360) / (20 * Math.PI))]);
  // Objekt Ø 80 auf Walze Ø 20: eine Objektumdrehung = vier Walzenumdrehungen
  assert.match(rotaryTestLines(d)[0], /^\$J=G91 G21 A1440 F/);
  assert.deepEqual(jogLines(newDevice({ fw: 'marlin' }), 0, 5, 1000), ['G91', 'G0 Y5 F1000', 'G90']);
});

await test('Z-Jog: alle Firmware-Profile fahren Z relativ in Steuerungsrichtung', () => {
  assert.deepEqual(zJogLines(newDevice({ fw: 'fluidnc' }), 0.5, 60), ['$J=G91 G21 Z0.5 F60']);
  assert.deepEqual(zJogLines(newDevice({ fw: 'grbl' }), -1, 60), ['$J=G91 G21 Z-1 F60']);
  assert.deepEqual(zJogLines(newDevice({ fw: 'grblhal' }), 5, 120), ['$J=G91 G21 Z5 F120']);
  assert.deepEqual(zJogLines(newDevice({ fw: 'marlin' }), 0.1, 60), ['G91', 'G0 Z0.1 F60', 'G90']);
});

await test('Warnung, wenn der Job höher ist als der Objektumfang', async () => {
  const objs: Obj[] = [{ id: 1, m: [1, 0, 0, 1, 50, 50], layer: 1, shape: { kind: 'rect', w: 20, h: 100, r: 0 } as never }];
  const doc = loadDoc({ bed: { w: 400, h: 400 }, objs, layers: {} });
  const job = (od: number) => buildJob({ doc, layer: (i: number) => ({ ...defaultLayer(i), mode: 'line' as const }), imgLayer: () => defaultImageLayer(), device: rotDev({ objectDiam: od }) });
  assert.equal((await job(20)).warnings.length, 1);
  assert.equal((await job(40)).warnings.length, 0);
});

// Becher mit Futter auf A: links Umfang 360 mm (1 mm = 1°), rechts 180 mm (1 mm = 2°), Job X 0 … 100, Mitte Y 10
const cup = (r: Partial<Rotary> = {}) => rotDev({ kind: 'chuck', axis: 'A', perRev: 360, taper: true, taperLeft: 360 / Math.PI, taperRight: 180 / Math.PI, ...r });
const cupJob = (mv: Moves) => ({ ...jobOf(mv), bounds: { x0: 0, y0: 0, x1: 100, y1: 20 } });
/** Sollwert auf A: (y − Mitte) · 360 / Umfang an der Stelle x */
const cupA = (x: number, y: number) => ((y - 10) * 360) / (360 - 1.8 * x);

await test('Konisch: Achsweg hängt vom Durchmesser an der Stelle ab, Mitte in Y bleibt gerade', () => {
  const d = cup();
  const mv = new Moves(0, 10);
  mv.push(100, 10, 600, 1, 1);
  mv.push(0, 20, 0, 0, 1);
  mv.push(100, 20, 600, 1, 1);
  const est = estimate(mv, d);
  const r = rotaryMoves(mv, d, cupJob(mv).bounds, est.t);
  // Mittellinie: ein einziges Stück auf A0
  assert.deepEqual([r.mv.x[0], r.mv.y[0]], [100, 0]);
  assert.deepEqual([r.mv.x[1], r.mv.y[1]], [0, 10]);
  // Linie am Rand: unterteilt, jeder Punkt auf der Sollkurve, Ende bei 20°
  assert.ok(r.mv.n > 5, String(r.mv.n));
  for (let i = 2; i < r.mv.n; i++) assert.ok(Math.abs(r.mv.y[i] - cupA(r.mv.x[i], 20)) < 1e-9);
  assert.ok(Math.abs(r.mv.y[r.mv.n - 1] - 20) < 1e-9);
  // Zwischen den Stützpunkten weicht die Gerade höchstens 0,01 mm auf der Oberfläche ab
  for (let i = 3; i < r.mv.n; i++) {
    const mx = (r.mv.x[i - 1] + r.mv.x[i]) / 2,
      soll = cupA(mx, 20),
      ist = (r.mv.y[i - 1] + r.mv.y[i]) / 2;
    assert.ok((Math.abs(soll - ist) * (360 - 1.8 * mx)) / 360 <= 0.0100001);
  }
  // Zeiten wurden mit aufgeteilt
  assert.equal(r.t!.length, r.mv.n);
  assert.equal(r.t![r.mv.n - 1], est.t[mv.n - 1]);
  for (let i = 1; i < r.mv.n; i++) assert.ok(r.t![i] >= r.t![i - 1]);
  const g = writeGCode(cupJob(mv), d, est).lines;
  assert.ok(g.some((l) => /^; (Konisch|Tapered):/.test(l)), g.slice(0, 9).join('\n'));
  assert.ok(g.some((l) => /^X100 A20( F\d+)?$/.test(l)), g.join('\n'));
});

await test('Konisch mit Walzen: am dicken Ende wie ohne Ausgleich', () => {
  // Walze Ø 10, 360° je Umdrehung; dickes Ende rechts
  const plain = rotDev({ kind: 'roller', axis: 'A', rollerDiam: 10, perRev: 360 });
  const d = rotDev({ ...plain.rotary, taper: true, taperLeft: 50, taperRight: 100 });
  const mv = new Moves(100, 10);
  mv.push(100, 20, 600, 1, 1);
  mv.push(0, 20, 0, 0, 1);
  const a = rotaryMoves(mv, plain).mv,
    b = rotaryMoves(mv, d, cupJob(mv).bounds).mv;
  assert.ok(Math.abs(a.y[0] - b.y[0]) < 1e-9);
  // Am dünnen Ende (halber Durchmesser) dreht die Walze doppelt so weit
  assert.ok(Math.abs(b.y[1] - 2 * a.y[0]) < 1e-9);
});

await test('Konisch aus oder ohne Drehachse: Ausgabe unverändert', () => {
  const mv = sampleMoves();
  const off = writeGCode(jobOf(mv), rotDev({ kind: 'chuck', axis: 'A', objectDiam: 360 / Math.PI, perRev: 360 }), estimate(mv, newDevice({ fw: 'fluidnc' }))).lines;
  const d = rotDev({ kind: 'chuck', axis: 'A', objectDiam: 360 / Math.PI, perRev: 360, taper: false, taperLeft: 10, taperRight: 90 });
  assert.deepEqual(writeGCode(jobOf(mv), d, estimate(mv, d)).lines.slice(4), off.slice(4));
  const none = { ...newDevice({ fw: 'fluidnc' }), rotary: { ...DEFAULT_ROTARY, taper: true } };
  assert.equal(rotaryMoves(mv, none).mv, mv);
});

await test('Konisch: Umfang-Warnung richtet sich nach dem dünneren Rand', async () => {
  const objs: Obj[] = [{ id: 1, m: [1, 0, 0, 1, 50, 50], layer: 1, shape: { kind: 'rect', w: 20, h: 100, r: 0 } as never }];
  const doc = loadDoc({ bed: { w: 400, h: 400 }, objs, layers: {} });
  const device = rotDev({ objectDiam: 40, taper: true, taperLeft: 40, taperRight: 30 });
  const job = await buildJob({ doc, layer: (i: number) => ({ ...defaultLayer(i), mode: 'line' as const }), imgLayer: () => defaultImageLayer(), device });
  assert.equal(job.warnings.length, 1);
});

await test('Arbeitsbereich: Benutzer-Ursprung mit gemeldetem Nullpunkt wird geprüft', () => {
  const bed = { w: 400, h: 400 };
  const d = { ...newDevice({ fw: 'fluidnc' }), startFrom: 'user' as const };
  const tb = { x0: -1, y0: 0, x1: 99, y1: 50 };
  // Ursprung unbekannt: keine Aussage möglich, nicht stillschweigend „passt“
  assert.deepEqual(checkBed(tb, bed, d, null), { kind: 'unknown' });
  assert.equal(checkBed(tb, bed, d, { x: 100, y: 100 }).kind, 'ok');
  const out = checkBed(tb, bed, d, { x: 350, y: 100 });
  assert.equal(out.kind, 'out');
  assert.deepEqual(out.kind === 'out' && out.box, { x0: 349, y0: 100, x1: 449, y1: 150 });
  // Ohne gemeldeten Nullpunkt bleibt es bei „Absolut“ beim Bett in Werkstückkoordinaten
  const abs = { ...d, startFrom: 'absolute' as const };
  assert.equal(checkBed({ x0: 0, y0: 0, x1: 400, y1: 400 }, bed, abs, null).kind, 'ok');
  assert.equal(checkBed({ x0: 0, y0: 0, x1: 400, y1: 400 }, bed, abs, { x: 10, y: 0 }).kind, 'out');
  assert.equal(checkBed(null, bed, d, null).kind, 'ok');
});

await test('Statusbericht: Werkstück-Nullpunkt erst bekannt, wenn die Steuerung ihn meldet', () => {
  const wco: WorkOffset = { v: [0, 0, 0], known: false };
  const empty = emptyStatus();
  let st = parseStatus('<Idle|MPos:150.000,120.000,0.000|FS:0,0>', empty, wco);
  assert.equal(wco.known, false);
  st = parseStatus('<Idle|MPos:150.000,120.000,0.000|FS:0,0|WCO:100.000,80.000,0.000>', st, wco);
  assert.equal(wco.known, true);
  assert.deepEqual(st.wpos, [50, 40, 0]);
  // Smoothieware meldet MPos und WPos zugleich
  const w2: WorkOffset = { v: [0, 0, 0], known: false };
  parseStatus('<Idle|MPos:30.000,20.000,0.000|WPos:10.000,5.000,0.000>', empty, w2);
  assert.deepEqual(w2, { v: [20, 15, 0], known: true });
});

// ---------- Erweiterte Schnitt-Einstellungen ----------

const cutJob = (objs: Obj[], patch: Partial<Layer>, dev: Partial<Device> = {}, order?: OrderOpts, forPreview = false) =>
  buildJob({
    doc: loadDoc({ bed: { w: 400, h: 400 }, objs, layers: {} }),
    layer: (i: number) => normalizeLayer({ ...defaultLayer(i), mode: 'line' as const, speed: 600, power: 80, ...patch }),
    imgLayer: () => defaultImageLayer(),
    device: { ...newDevice({ fw: 'fluidnc' }), startFrom: 'absolute' as const, returnHome: false, optInnerFirst: false, optTravel: false, ...dev },
    ...(order ? { order } : {}),
    forPreview,
  });
const square = (x = 100, y = 100, w = 10, id = 1): Obj => ({ id, m: [1, 0, 0, 1, x, y], layer: 1, shape: { kind: 'rect', w, h: w, r: 0 } as never });
const hLine = (): Obj => ({ id: 9, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'path', subs: [{ closed: false, nodes: [{ x: 100, y: 200 }, { x: 110, y: 200 }] }] } });
/** Längen der Strecken mit und ohne Laser */
function lengths(mv: Moves) {
  let on = 0,
    off = 0,
    px = mv.x0,
    py = mv.y0;
  for (let i = 0; i < mv.n; i++) {
    const l = Math.hypot(mv.x[i] - px, mv.y[i] - py);
    if (mv.f[i] > 0) {
      if (mv.s[i] > 0) on += l;
      else off += l;
    }
    px = mv.x[i];
    py = mv.y[i];
  }
  return { on, off };
}

await test('Perforation: 1 mm schneiden, 0,5 mm Lücke', async () => {
  const job = await cutJob([hLine()], { perf: { enabled: true, on: 1, off: 0.5 } });
  const { on, off } = lengths(job.moves);
  // 10 mm: 7 Striche (6×1 mm + Rest 0,5 mm … ) – Summe muss stimmen, Ende ohne Laser fällt weg
  assert.ok(Math.abs(on - 7) < 1e-6, `on ${on}`);
  assert.ok(Math.abs(off - 3) < 1e-6, `off ${off}`);
  const g = writeGCode(job, newDevice({ fw: 'fluidnc' }), estimate(job.moves, newDevice({ fw: 'fluidnc' }))).lines;
  assert.ok(g.some((l) => / S0\b/.test(l)));
});

await test('Überschnitt: der Kontur 3 mm über den Start hinaus folgen', async () => {
  const plain = lengths((await cutJob([square()], {})).moves).on;
  const over = lengths((await cutJob([square()], { lead: { leadIn: false, leadOut: false, length: 2, angle: 90, arc: false, overcut: 3 } })).moves).on;
  assert.ok(Math.abs(plain - 40) < 1e-6);
  assert.ok(Math.abs(over - 43) < 1e-6, `over ${over}`);
});

await test('Anschnitt außen bei Außenkonturen, innen bei Löchern', async () => {
  const frame: Obj = {
    id: 1, m: [1, 0, 0, 1, 0, 0], layer: 1,
    shape: { kind: 'path', subs: [
      { closed: true, nodes: [{ x: 100, y: 100 }, { x: 140, y: 100 }, { x: 140, y: 140 }, { x: 100, y: 140 }] },
      { closed: true, nodes: [{ x: 110, y: 110 }, { x: 130, y: 110 }, { x: 130, y: 130 }, { x: 110, y: 130 }] },
    ] },
  };
  const job = await cutJob([frame], { lead: { leadIn: true, leadOut: true, length: 2, angle: 90, arc: false, overcut: 0 } });
  const mv = job.moves;
  // Eilfahrten = Anfang jedes Anschnitts
  const starts: [number, number][] = [];
  for (let i = 0; i < mv.n; i++) if (mv.f[i] === 0) starts.push([mv.x[i], mv.y[i]]);
  assert.equal(starts.length, 2);
  // Bett: y nach oben (400 − y). Außen 100…140 → x/y außerhalb, Loch 110…130 → innerhalb
  const inside = (p: [number, number], lo: number, hi: number) => p[0] >= lo && p[0] <= hi && p[1] >= 400 - hi && p[1] <= 400 - lo;
  const outer = starts.find((p) => !inside(p, 100, 140))!;
  const hole = starts.find((p) => inside(p, 110, 130) && (p[0] > 110 || p[1] < 290) && (p[0] < 130 || p[1] > 270))!;
  assert.ok(outer, `Außenkontur: ${starts}`);
  assert.ok(hole, `Loch: ${starts}`);
  // Länge: 160 + 80 Konturen + 4 × 2 mm Anschnitt/Auslauf
  assert.ok(Math.abs(lengths(mv).on - 248) < 1e-6, `${lengths(mv).on}`);
});

await test('Canvas lead overlay (#150) matches the job: same start points and lengths, also with kerf and tabs', async () => {
  const frame: Obj = {
    id: 1, m: [1, 0, 0, 1, 0, 0], layer: 1,
    shape: { kind: 'path', subs: [
      { closed: true, nodes: [{ x: 100, y: 100 }, { x: 140, y: 100 }, { x: 140, y: 140 }, { x: 100, y: 140 }] },
      { closed: true, nodes: [{ x: 110, y: 110 }, { x: 130, y: 110 }, { x: 130, y: 130 }, { x: 110, y: 130 }] },
    ] },
  };
  for (const patch of [
    { lead: { leadIn: true, leadOut: true, length: 2, angle: 90, arc: false, overcut: 0 } },
    { lead: { leadIn: true, leadOut: true, length: 3, angle: 60, arc: true, overcut: 1 }, kerf: 0.1 },
    { lead: { leadIn: true, leadOut: false, length: 2, angle: 45, arc: false, overcut: 0 }, tabs: { enabled: true, size: 1, spacing: 20, count: 4, useCount: false, skipInner: false } },
  ] as Partial<Layer>[]) {
    const job = await cutJob([frame], patch);
    const L = normalizeLayer({ ...defaultLayer(1), mode: 'line' as const, ...patch });
    const own = frame.shape.kind === 'path' ? frame.shape.subs.map((sp) => flattenSub(sp, frame.m)) : [];
    const marks = leadMarks([own], L, 400);
    const mv = job.moves;
    const starts: [number, number][] = [];
    for (let i = 0; i < mv.n; i++) if (mv.f[i] === 0) starts.push([mv.x[i], mv.y[i]]);
    const ins = marks.filter((m) => !m.out);
    assert.equal(ins.length, starts.length, JSON.stringify(patch));
    // world y down, bed y up (400 − y)
    for (const m of ins) assert.ok(starts.some(([x, y]) => Math.hypot(x - m.pts[0].x, y - (400 - m.pts[0].y)) < 1e-6), `${JSON.stringify(m.pts[0])} not in ${JSON.stringify(starts)}`);
    assert.equal(marks.filter((m) => m.out).length, L.lead.leadOut ? 2 : 0);
    const len = (pts: { x: number; y: number }[]) => pts.slice(1).reduce((a, q, i) => a + Math.hypot(q.x - pts[i].x, q.y - pts[i].y), 0);
    for (const m of marks) assert.ok(len(m.pts) > L.lead.length * 0.99 && len(m.pts) <= L.lead.length + 1e-9, `length ${len(m.pts)}`);
  }
  // no lead, fill mode or open contours: nothing to draw
  assert.equal(leadMarks([[flattenSub({ closed: false, nodes: [{ x: 0, y: 0 }, { x: 10, y: 0 }] }, [1, 0, 0, 1, 0, 0])]], normalizeLayer({ ...defaultLayer(1), mode: 'line', lead: { leadIn: true, leadOut: true, length: 2, angle: 90, arc: false, overcut: 0 } }), 400).length, 0);
  assert.equal(leadMarks([[flattenSub(frame.shape.kind === 'path' ? frame.shape.subs[0] : (null as never), frame.m)]], normalizeLayer({ ...defaultLayer(1), mode: 'fill' }), 400).length, 0);
});

await test('Anschnitt als Bogen hat die eingestellte Länge', async () => {
  const job = await cutJob([square()], { lead: { leadIn: true, leadOut: false, length: 3, angle: 45, arc: true, overcut: 0 } });
  const on = lengths(job.moves).on;
  // Bogen aus Sehnen: etwas kürzer als 3 mm
  assert.ok(on > 42.99 && on <= 43 + 1e-9, `on ${on}`);
});

await test('Leistungsrampe: Ecken mit Min. Leistung, nach 1 mm volle Leistung', async () => {
  const job = await cutJob([square()], { minPower: 20, ramp: { enabled: true, length: 1, angle: 45, ends: false } });
  const mv = job.moves;
  let lo = 1,
    hi = 0;
  for (let i = 0; i < mv.n; i++)
    if (mv.f[i] > 0) {
      lo = Math.min(lo, mv.s[i]);
      hi = Math.max(hi, mv.s[i]);
    }
  assert.ok(lo < 0.25 && lo >= 0.2, `lo ${lo}`);
  assert.ok(Math.abs(hi - 0.8) < 1e-6, `hi ${hi}`);
  // Länge bleibt gleich
  assert.ok(Math.abs(lengths(mv).on - 40) < 1e-6);
  // Gerade Linie ohne Ecken: keine Rampe (außer an den Enden, wenn gewünscht)
  const line = (await cutJob([hLine()], { minPower: 20, ramp: { enabled: true, length: 1, angle: 45, ends: false } })).moves;
  for (let i = 0; i < line.n; i++) if (line.f[i] > 0) assert.ok(Math.abs(line.s[i] - 0.8) < 1e-6);
  const ends = (await cutJob([hLine()], { minPower: 20, ramp: { enabled: true, length: 1, angle: 45, ends: true } })).moves;
  assert.ok(Math.abs(ends.s[1] - 0.8) > 0.1);
});

await test('Z je Durchgang: relativ tiefer, am Ende zurück', async () => {
  const d = { ...newDevice({ fw: 'fluidnc' }), zAxis: true, startFrom: 'absolute' as const, returnHome: false };
  const job = await cutJob([square()], { passes: 3, zOffset: 0.5, zStep: 1 }, d);
  assert.deepEqual(job.warnings, []);
  const g = writeGCode(job, d, estimate(job.moves, d)).lines;
  const zs = g.filter((l) => /Z/.test(l));
  assert.deepEqual(zs, ['G0 Z-0.5', 'G0 Z-1', 'G0 Z-1', 'G0 Z2.5']);
  // Nach jeder Z-Zeile G90 und dann wieder ein vollständiger Bewegungsbefehl
  const k = g.indexOf('G0 Z-1');
  assert.deepEqual(g.slice(k - 1, k + 2), ['G91', 'G0 Z-1', 'G90']);
  assert.ok(/^G[01] /.test(g[k + 2]));
  // Umgekehrte Richtung
  const gf = writeGCode(job, { ...d, zFlip: true }, estimate(job.moves, d)).lines.filter((l) => /Z/.test(l));
  assert.deepEqual(gf, ['G0 Z0.5', 'G0 Z1', 'G0 Z1', 'G0 Z-2.5']);
  // Ohne Z-Achse: Hinweis, kein Z
  const none = await cutJob([square()], { passes: 2, zStep: 1 });
  assert.equal(none.warnings.length, 1);
  const dn = newDevice({ fw: 'fluidnc' });
  assert.ok(!writeGCode(none, dn, estimate(none.moves, dn)).lines.some((l) => /Z/.test(l)));
});

await test('Z bleibt bei Start Here erhalten', async () => {
  const d = { ...newDevice({ fw: 'fluidnc' }), zAxis: true };
  const job = await cutJob([square()], { passes: 2, zStep: 1 }, d);
  const k = job.moves.n - 2;
  const mv = startHere(job.moves, k, 0.5);
  const g = writeGCode({ ...job, moves: mv }, d, estimate(mv, d)).lines.filter((l) => /Z/.test(l));
  assert.deepEqual(g, ['G0 Z-1', 'G0 Z1']);
});

await test('Sub-Layer: erst füllen, dann ausschneiden; ausgeschaltete Sub-Layer fehlen', async () => {
  const sub = [
    { ...defaultSubLayer('line'), speed: 300, power: 90 },
    { ...defaultSubLayer('line'), speed: 100, power: 10, output: false },
  ];
  const job = await cutJob([square()], { mode: 'fill', speed: 3000, power: 30, interval: 1, sub });
  const mv = job.moves;
  const feeds = new Set<number>();
  for (let i = 0; i < mv.n; i++) if (mv.f[i] > 0 && mv.s[i] > 0) feeds.add(mv.f[i]);
  assert.deepEqual([...feeds], [3000, 300]);
  // Ausschnitt kommt zuletzt und ist 40 mm lang
  let cut = 0;
  for (let i = 1; i < mv.n; i++) if (mv.f[i] === 300 && mv.s[i] > 0) cut += Math.hypot(mv.x[i] - mv.x[i - 1], mv.y[i] - mv.y[i - 1]);
  assert.ok(Math.abs(cut - 40) < 1e-6);
  assert.equal(mv.f[mv.n - 1], 300);
});

await test('Prozessmarken: Füllen graviert, Sub-Layer schneidet, Eilgang neutral', async () => {
  const sub = [{ ...defaultSubLayer('line'), speed: 300, power: 90 }];
  const job = await cutJob([square()], { mode: 'fill', speed: 3000, power: 30, interval: 1, sub });
  const mv = job.moves;
  let fill = 0,
    cut = 0;
  for (let i = 0; i < mv.n; i++) {
    if (mv.s[i] > 0 && mv.f[i] === 3000) {
      assert.equal(mv.cls[i], MOVE_ENGRAVE);
      fill++;
    } else if (mv.s[i] > 0 && mv.f[i] === 300) {
      assert.equal(mv.cls[i], MOVE_CUT);
      cut++;
    } else assert.equal(mv.cls[i], MOVE_TRAVEL);
  }
  assert.ok(fill > 0 && cut > 0, `fill ${fill}, cut ${cut}`);
});

await test('Durchgänge laufen pro Bearbeitung: erst Sub1 fertig, dann Sub2 (#218)', async () => {
  const sub = [
    { ...defaultSubLayer('line'), speed: 600, power: 80, passes: 2 },
    { ...defaultSubLayer('line'), speed: 1200, power: 80, passes: 1 },
  ];
  const job = await cutJob([square()], { mode: 'line', speed: 900, power: 80, passes: 1, sub });
  const mv = job.moves;
  // Brennstrecken gruppieren: Layer (900), dann Sub1 zweimal (600), dann Sub2 (1200) — kein globaler Repeat
  const groups: number[] = [];
  for (let i = 0; i < mv.n; i++) {
    if (mv.f[i] > 0 && mv.s[i] > 0) {
      if (!groups.length || groups[groups.length - 1] !== mv.f[i]) groups.push(mv.f[i]);
    }
  }
  assert.deepEqual(groups, [900, 600, 1200]);
});

await test('Sublayer-Index bleibt auch bei deaktiviertem Sub-Layer stabil', async () => {
  const sub = [
    { ...defaultSubLayer('line'), speed: 300, power: 90 },
    { ...defaultSubLayer('line'), speed: 100, power: 10, output: false },
    { ...defaultSubLayer('line'), speed: 1200, power: 80 },
  ];
  const job = await cutJob([square()], { mode: 'fill', speed: 3000, power: 30, interval: 1, sub });
  const mv = job.moves;
  const byFeed = new Map<number, Set<number>>();
  for (let i = 0; i < mv.n; i++) {
    if (!(mv.f[i] > 0 && mv.s[i] > 0)) continue;
    const set = byFeed.get(mv.f[i]) ?? new Set<number>();
    set.add(mv.sub[i]);
    byFeed.set(mv.f[i], set);
  }
  // Hauptbearbeitung -1, erster Sub 0, deaktivierter Sub fehlt, dritter Sub behält Index 2
  assert.deepEqual([...byFeed.get(3000)!], [-1]);
  assert.deepEqual([...byFeed.get(300)!], [0]);
  assert.deepEqual([...byFeed.get(1200)!], [2]);
  assert.ok(!byFeed.has(100), 'deaktivierter Sub-Layer erzeugt keine Arbeitsbewegung');
});

await test('Kommentar-Export ändert keine Maschinenzeilen', async () => {
  const d = { ...newDevice({ fw: 'fluidnc' }), startScript: 'M7', endScript: 'M9' };
  const sub = [{ ...defaultSubLayer('line'), speed: 300, power: 90 }];
  const job = await cutJob([square()], { mode: 'fill', speed: 3000, power: 30, interval: 1, sub }, d);
  const est = estimate(job.moves, d);
  const plain = writeGCode(job, d, est);
  const ann = writeGCode(job, d, est, 'KizamuBeam', true);
  // Ohne Option keine einzige Meta-Zeile
  assert.ok(!plain.lines.some((l) => l.startsWith(META_PREFIX)));
  assert.ok(plain.origins.every((o) => o !== 'meta'));
  // Mit Option: nach Entfernen der Meta-Zeilen exakt dieselbe Ausgabe
  const stripped = ann.lines.filter((l) => !l.startsWith(META_PREFIX));
  assert.deepEqual(stripped, plain.lines);
  assert.deepEqual(motion(stripped), motion(plain.lines));
  assert.equal(ann.lines.length - stripped.length > 0, true);
  // Herkunft je Zeile: Länge passt, Meta nur auf Meta-Zeilen, Abschnitte vorhanden
  assert.equal(ann.origins.length, ann.lines.length);
  for (let i = 0; i < ann.lines.length; i++) {
    if (ann.lines[i].startsWith(META_PREFIX)) assert.equal(ann.origins[i], 'meta');
    else assert.ok(ann.origins[i] !== 'meta');
  }
  const kinds = new Set(ann.origins);
  for (const k of ['header', 'start', 'move', 'end', 'footer'] as const) assert.ok(kinds.has(k), `Herkunft ${k} fehlt`);
  assert.ok(ann.lines.some((l) => l === `${META_PREFIX} layer 1 sub 0`), 'Sublayer-Marke fehlt');
});

await test('Sublayer-Namen ändern die Maschinenausgabe nicht', async () => {
  const d = newDevice({ fw: 'fluidnc' });
  const sub = [{ ...defaultSubLayer('line'), speed: 300, power: 90 }];
  const plain = await cutJob([square()], { mode: 'fill', speed: 3000, power: 30, interval: 1, sub }, d);
  const named = await cutJob([square()], {
    mode: 'fill',
    speed: 3000,
    power: 30,
    interval: 1,
    sub: [{ ...sub[0], name: 'Feinschnitt' }],
  }, d);
  const est = estimate(plain.moves, d);
  assert.deepEqual(writeGCode(named, d, est).lines, writeGCode(plain, d, est).lines);
});

await test('Laser zur Klickposition: absolutes Verfahren je Firmware', () => {
  assert.deepEqual(jogToLines(newDevice({ fw: 'fluidnc' }), 12.5, 30, 3000), ['$J=G90 G21 X12.5 Y30 F3000']);
  // xTool ignores $J and runs queued motion only after M2
  assert.deepEqual(jogToLines(newDevice({ fw: 'xtool' }), 12.5, 30, 3000), ['G90', 'G1 X12.5 Y30 F3000 S0', 'M2']);
  assert.deepEqual(jogLines(newDevice({ fw: 'xtool' }), -5, 0, 1000), ['G91', 'G1 X-5 F1000 S0', 'G90', 'M2']);
  assert.deepEqual(zJogLines(newDevice({ fw: 'xtool' }), 1, 300), ['G91', 'G1 Z1 F300 S0', 'G90', 'M2']);
  assert.deepEqual(rapidTo(newDevice({ fw: 'xtool' }), 'X0 Y0'), ['G0 X0 Y0', 'M2']);
  assert.deepEqual(rapidTo(newDevice({ fw: 'grbl' }), 'X0 Y0'), ['G0 X0 Y0']);
  assert.deepEqual(jogToLines(newDevice({ fw: 'grbl' }), 1, null, 1500), ['$J=G90 G21 X1 F1500']);
  assert.deepEqual(jogToLines(newDevice({ fw: 'marlin' }), 5, 6, 3000), ['G90', 'G0 X5 Y6 F3000']);
});

// ---------- Parked parts and parts that are not lasered ----------

const sqObj = (id: number, x: number, y: number, extra: Partial<Obj> = {}): Obj => ({
  id, m: [1, 0, 0, 1, x, y], layer: 1, shape: { kind: 'rect', w: 20, h: 20, r: 0 }, ...extra,
});
const lineJob = (objs: Obj[], startFrom: Device['startFrom'] = 'absolute') =>
  buildJob({
    doc: loadDoc({ bed: { w: 200, h: 200 }, objs, layers: {} }),
    layer: (i: number) => ({ ...defaultLayer(i), mode: 'line' as const }),
    imgLayer: () => defaultImageLayer(),
    device: { ...newDevice({ fw: 'fluidnc' }), startFrom },
  });

await test('Teil ganz außerhalb des Arbeitsbereichs ist geparkt: nicht gelasert, Hinweis statt Warnung', async () => {
  const job0 = await lineJob([sqObj(1, 10, 10), sqObj(2, 260, 10), sqObj(3, 10, -50)]);
  assert.ok(job0.bounds!.x1 - job0.bounds!.x0 <= 20 + 1e-6 && job0.bounds!.y1 - job0.bounds!.y0 <= 20 + 1e-6, JSON.stringify(job0.bounds));
  assert.equal(job0.warnings.length, 1);
  assert.match(job0.warnings[0], /2/);
  // Relative to the user origin the bed position does not matter: everything is lasered as before
  const rel = await lineJob([sqObj(1, 10, 10), sqObj(2, 260, 10), sqObj(3, 10, -50)], 'user');
  assert.ok(rel.bounds!.x1 - rel.bounds!.x0 > 200, JSON.stringify(rel.bounds));
  assert.equal(rel.warnings.length, 0);
  // Partly outside: not parked
  const job = await lineJob([sqObj(1, 10, 10), sqObj(2, 190, 10)]);
  assert.ok(job.bounds!.x1 > 205, JSON.stringify(job.bounds));
  assert.equal(job.warnings.length, 0);
});

await test('Liegt alles außerhalb, wird nichts geparkt (die Bereichsprüfung meldet es)', async () => {
  const job = await lineJob([sqObj(1, 300, 10), sqObj(2, 340, 10)]);
  assert.ok(job.bounds && job.bounds.x0 >= 299, JSON.stringify(job.bounds));
  assert.equal(job.warnings.length, 0);
});

await test('„Nicht lasern“ je Objekt, auch für Gruppen', async () => {
  const group: Obj = { id: 5, m: [1, 0, 0, 1, 0, 0], layer: 1, noLaser: true, shape: { kind: 'group', children: [sqObj(6, 100, 100), sqObj(7, 150, 150)] } };
  const job = await lineJob([sqObj(1, 10, 10), sqObj(2, 50, 10, { noLaser: true }), group]);
  assert.ok(job.bounds!.x1 <= 30 + 1e-6, JSON.stringify(job.bounds));
  // Nothing parked: the excluded objects do not count
  assert.equal(job.warnings.length, 0);
  const none = await lineJob([sqObj(1, 10, 10, { noLaser: true })]);
  assert.equal(none.moves.n, 0);
});

await test('Images use speed, power, passes, interval, direction and overscan of their layer; older files move image values into image-only layers', () => {
  const img = (layer: number): Obj => ({ id: 900 + layer, m: [1, 0, 0, 1, 0, 0], layer, shape: { kind: 'image', asset: 'a', w: 10, h: 10, pxW: 10, pxH: 10, adjust: { brightness: 0, contrast: 0, gamma: 1, sharpen: 0, sharpenRadius: 1, denoise: 0 } } } as Obj);
  const legacy = { ...defaultImageLayer(), speed: 1800, power: 42, minPower: 5, passes: 2, interval: 0.2, bidirectional: false, overscan: 5, dither: 'floyd' };
  const doc = loadDoc({
    version: 2, bed: { w: 400, h: 400 }, page: 0,
    pages: [{ name: 'P', objs: [img(0), img(1), { ...sqObj(1, 0, 0), layer: 1 }] }],
    layers: {
      0: { ...defaultLayer(0), speed: 1000, power: 60, img: legacy },
      1: { ...defaultLayer(1), speed: 300, power: 95, img: legacy },
    },
  });
  // Image-only layer: the old image values become the layer's values
  const L0 = doc.layers[0];
  assert.deepEqual([L0.speed, L0.power, L0.minPower, L0.passes, L0.interval, L0.bidirectional, L0.overscan], [1800, 42, 5, 2, 0.2, false, 5]);
  // Layer with vectors: the layer's values win
  assert.deepEqual([doc.layers[1].speed, doc.layers[1].power, doc.layers[1].interval, doc.layers[1].bidirectional], [300, 95, 0.1, true]);
  for (const L of [doc.layers[0], doc.layers[1]]) {
    assert.equal(L.img!.speed, undefined);
    assert.equal(L.img!.interval, undefined);
    assert.equal(L.img!.dither, 'floyd');
  }
  const out = imageOutput(normalizeLayer(doc.layers[1]));
  assert.deepEqual([out.speed, out.power, out.passes, out.interval, out.overscan, out.dither], [300, 95, 1, 0.1, 2.5, 'floyd']);
  // Loading again does not move anything (the legacy fields are gone)
  doc.layers[0].speed = 700;
  assert.equal(loadDoc(JSON.parse(JSON.stringify(doc))).layers[0].speed, 700);
});

// ---------- Doppelte Linien beim Export (Issue #221) ----------

await test('Dedup aus (Standard): identische Quadrate werden zweimal geschnitten', async () => {
  const job = await cutJob([square(100, 100, 10, 1), square(100, 100, 10, 2)], {});
  const { on } = lengths(job.moves);
  assert.ok(Math.abs(on - 80) < 0.5, `on=${on}`);
  assert.equal(job.dedup?.length ?? 0, 0);
  assert.equal(job.warnings.length, 0);
});

await test('Dedup an: identisches Quadrat nur einmal, Warnung + Markierung', async () => {
  const job = await cutJob([square(100, 100, 10, 1), square(100, 100, 10, 2)], { dedup: true, dedupTol: 0.05 });
  const { on } = lengths(job.moves);
  assert.ok(Math.abs(on - 40) < 0.5, `on=${on}`);
  assert.equal(job.warnings.length, 1);
  assert.ok((job.dedup?.[0].len ?? 0) > 39, JSON.stringify(job.dedup?.[0]?.len));
  assert.ok((job.dedup?.[0].lines.length ?? 0) >= 1);
});

await test('Dedup an: Teilüberlappung (5 mm Kante) wird einmal abgezogen', async () => {
  const objs = [square(100, 100, 10, 1), square(105, 100, 10, 2)];
  const plain = await cutJob(objs, {});
  const ded = await cutJob(objs, { dedup: true, dedupTol: 0.05 });
  const a = lengths(plain.moves),
    b = lengths(ded.moves);
  assert.ok(Math.abs(a.on - 80) < 0.5, `plain on=${a.on}`);
  // obere + untere Kante je 5 mm doppelt
  assert.ok(Math.abs(b.on - 70) < 0.6, `dedup on=${b.on}`);
  assert.equal(ded.warnings.length, 1);
});

await test('Dedup: nur Ecke berührt → kein Abzug', async () => {
  const job = await cutJob([square(100, 100, 10, 1), square(110, 110, 10, 2)], { dedup: true, dedupTol: 0.05 });
  const { on } = lengths(job.moves);
  assert.ok(Math.abs(on - 80) < 0.5, `on=${on}`);
  assert.equal(job.warnings.length, 0);
});

await test('Dedup: layerübergreifend wird nichts zusammengefasst', async () => {
  const o1 = square(100, 100, 10, 1);
  const o2 = { ...square(100, 100, 10, 2), layer: 2 };
  const job = await buildJob({
    doc: loadDoc({ bed: { w: 400, h: 400 }, objs: [o1, o2], layers: {} }),
    layer: (i: number) => normalizeLayer({ ...defaultLayer(i), mode: 'line' as const, speed: 600, power: 80, dedup: true, dedupTol: 0.05 }),
    imgLayer: () => defaultImageLayer(),
    device: { ...newDevice({ fw: 'fluidnc' }), startFrom: 'absolute' as const, returnHome: false, optimize: false },
  });
  const { on } = lengths(job.moves);
  assert.ok(Math.abs(on - 80) < 0.5, `on=${on}`);
});

await test('Dedup + Kerf: Teilspannen bleiben (Versatz), ganze Doppel fallen', async () => {
  const objs = [square(100, 100, 10, 1), square(105, 100, 10, 2)];
  const kerfPlain = await cutJob(objs, { kerf: 0.2 });
  const kerfDed = await cutJob(objs, { kerf: 0.2, dedup: true, dedupTol: 0.05 });
  assert.ok(Math.abs(lengths(kerfPlain.moves).on - lengths(kerfDed.moves).on) < 0.5, 'Teil bleibt bei Kerf');
  // ganze Doppel fallen trotz Kerf
  const fullPlain = await cutJob([square(100, 100, 10, 1), square(100, 100, 10, 2)], { kerf: 0.2 });
  const fullDed = await cutJob([square(100, 100, 10, 1), square(100, 100, 10, 2)], { kerf: 0.2, dedup: true, dedupTol: 0.05 });
  assert.ok(lengths(fullDed.moves).on < lengths(fullPlain.moves).on - 30, 'ganz fällt bei Kerf');
});

await test('Dedup: Fix-Start wandert auf die überlebende Kontur', () => {
  const pts = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }];
  const r = dedupPolys(
    [{ pts: pts.map((p) => ({ ...p })), closed: true }, { pts: pts.map((p) => ({ ...p })), closed: true, fixed: true }],
    0.05,
  );
  assert.equal(r.polys.length, 1);
  assert.equal(r.polys[0].fixed, true);
});

// ---------- Kerf-Vertrag (Issue #220) ----------

await test('Kerf: offen läuft ohne Kerf durch + Warnung', async () => {
  const job = await cutJob([hLine(), square()], { kerf: 0.2 });
  assert.ok(job.warnings.some((w) => w.includes('offene Kontur')), JSON.stringify(job.warnings));
});

await test('Kerf-Vertrag: Loch vom Versatz aufgelöst + Warnung', async () => {
  const tiny: Obj = {
    id: 2, m: [1, 0, 0, 1, 0, 0], layer: 1,
    shape: { kind: 'path', subs: [
      { closed: true, nodes: [{ x: 100, y: 100 }, { x: 100.3, y: 100 }, { x: 100.3, y: 100.3 }, { x: 100, y: 100.3 }] },
    ] },
  };
  const job = await cutJob([tiny], { kerf: -0.5 });
  assert.ok(job.warnings.some((w) => w.includes('aufgelöst')), JSON.stringify(job.warnings));
});

await test('Kerf-Vertrag: berührend per Union zusammengefasst + Warnung', async () => {
  const touch: Obj = {
    id: 3, m: [1, 0, 0, 1, 0, 0], layer: 1,
    shape: { kind: 'path', subs: [
      { closed: true, nodes: [{ x: 100, y: 100 }, { x: 110, y: 100 }, { x: 110, y: 110 }, { x: 100, y: 110 }] },
      { closed: true, nodes: [{ x: 110, y: 100 }, { x: 120, y: 100 }, { x: 120, y: 110 }, { x: 110, y: 110 }] },
    ] },
  };
  const job = await cutJob([touch], { kerf: 0.1 });
  assert.ok(job.warnings.some((w) => w.includes('zusammengefasst')), JSON.stringify(job.warnings));
});

await test('Kerf-Vertrag: Fill kerft Hülle + Warnung, Bild ohne Kerf', async () => {
  const fillJob = await cutJob([square()], { mode: 'fill' as const, kerf: 0.2 });
  assert.ok(fillJob.warnings.some((w) => w.includes('Hüll-Geometrie')), JSON.stringify(fillJob.warnings));
  const img: Obj = { id: 7, m: [1, 0, 0, 1, 100, 100], layer: 1, shape: { kind: 'image', w: 10, h: 10, asset: 'a' } as never };
  const imgJob = await cutJob([img], { kerf: 0.2 });
  assert.ok(!imgJob.warnings.some((w) => w.includes('Kerf-Vertrag')), JSON.stringify(imgJob.warnings));
});

await test('Kerf-Vertrag: Tabs nach Kerf auf kompensierter Kontur', async () => {
  const plain = lengths((await cutJob([square()], { kerf: 0.2 })).moves).on;
  const tabs = lengths((await cutJob([square()], { kerf: 0.2, tabs: { enabled: true, size: 2, useCount: true, count: 2, spacing: 10, skipInner: false } })).moves).on;
  assert.ok(tabs < plain, `tabs ${tabs} < plain ${plain}`);
});
// ---------- Optimizer-Schalter (Issue #222) ----------

/** Ziele der Leerwege (f === 0) in der Reihenfolge des Jobs */
function rapidDests(mv: Moves): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < mv.n; i++) if (mv.f[i] === 0) out.push([Math.round(mv.x[i] * 100) / 100, Math.round(mv.y[i] * 100) / 100]);
  return out;
}
const optDev = (o: { inner: boolean; travel: boolean; group?: boolean }) => ({ optInnerFirst: o.inner, optTravel: o.travel, optGroup: o.group ?? false });

await test('Optimizer: Defaults entsprechen explizit inner-first + travel (Gruppe aus)', async () => {
  const objs = [square(50, 50, 100, 1), square(120, 120, 10, 2)];
  const base = {
    doc: loadDoc({ bed: { w: 400, h: 400 }, objs, layers: {} }),
    layer: (i: number) => ({ ...defaultLayer(i), mode: 'line' as const }),
    imgLayer: () => defaultImageLayer(),
  };
  const a = await buildJob({ ...base, device: { ...newDevice({ fw: 'fluidnc' }), startFrom: 'absolute' as const, returnHome: false } });
  const b = await buildJob({ ...base, device: { ...newDevice({ fw: 'fluidnc' }), startFrom: 'absolute' as const, returnHome: false, optInnerFirst: true, optTravel: true, optGroup: false } });
  const sig = (mv: Moves) => JSON.stringify([[...mv.x.slice(0, mv.n)], [...mv.y.slice(0, mv.n)], [...mv.f.slice(0, mv.n)], [...mv.s.slice(0, mv.n)]]);
  assert.equal(sig(a.moves), sig(b.moves));
});

await test('Optimizer: Loch vor Hülle mit inner-first, danach ohne', async () => {
  const objs = [square(50, 50, 100, 1), square(120, 120, 10, 2)];
  const inner = await cutJob(objs, {}, optDev({ inner: true, travel: true }));
  assert.deepEqual(rapidDests(inner.moves)[0], [120, 270]);
  const outer = await cutJob(objs, {}, optDev({ inner: false, travel: true }));
  assert.deepEqual(rapidDests(outer.moves)[0], [50, 250]);
  assert.ok(outer.warnings.some((w) => w.includes('Innere Formen zuerst')), JSON.stringify(outer.warnings));
  assert.ok(!inner.warnings.some((w) => w.includes('Innere Formen zuerst')), JSON.stringify(inner.warnings));
});

await test('Optimizer: ohne travel gilt die Dokumentreihenfolge (kein Umdrehen)', async () => {
  const objs = [square(300, 100, 10, 1), square(100, 100, 10, 2)];
  const nn = await cutJob(objs, {}, optDev({ inner: true, travel: true }));
  assert.deepEqual(rapidDests(nn.moves)[0], [100, 290]);
  const doc = await cutJob(objs, {}, optDev({ inner: false, travel: false }));
  assert.deepEqual(rapidDests(doc.moves)[0], [300, 300]);
});

await test('Optimizer: Gruppen zusammenhalten bevorzugt die eigene Gruppe', async () => {
  const g1a: Obj = { id: 11, m: [1, 0, 0, 1, 100, 100], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never };
  const g1b: Obj = { id: 12, m: [1, 0, 0, 1, 300, 100], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never };
  const solo: Obj = { id: 13, m: [1, 0, 0, 1, 110, 100], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never };
  const grp: Obj = { id: 10, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'group', children: [g1a, g1b] } };
  const objs = [grp, solo];
  const plain = await cutJob(objs, {}, optDev({ inner: true, travel: true }));
  const pxs = rapidDests(plain.moves).map(([x]) => x);
  assert.ok(pxs[0] >= 95 && pxs[0] <= 105 && pxs[1] >= 105 && pxs[1] <= 125 && pxs[2] >= 295, JSON.stringify(pxs));
  const grouped = await cutJob(objs, {}, optDev({ inner: true, travel: true, group: true }));
  const gxs = rapidDests(grouped.moves).map(([x]) => x);
  assert.ok(gxs[0] >= 95 && gxs[0] <= 105 && gxs[1] >= 295 && gxs[2] >= 105 && gxs[2] <= 125, JSON.stringify(gxs));
});

await test('Optimizer: gesetzter Startpunkt bleibt in allen Kombinationen', async () => {
  const nodes = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }];
  const fixed: Obj = { id: 20, m: [1, 0, 0, 1, 300, 100], layer: 1, shape: { kind: 'path', subs: [{ closed: true, nodes, start: true }] } };
  for (const combo of [{ inner: true, travel: true }, { inner: true, travel: false }, { inner: false, travel: true }, { inner: false, travel: false }]) {
    const job = await cutJob([fixed], {}, optDev(combo));
    assert.deepEqual(rapidDests(job.moves)[0], [300, 300], JSON.stringify(combo));
  }
});

await test('Optimizer: lbrn2-CutOptimize wird toleriert gelesen und gemeldet', async () => {
  const { convertLbrn } = await import('../src/lbrn');
  const xml = `<LightBurnProject><CutSetting type="Cut"><index Value="0"/></CutSetting><CutOptimize><InnerFirst Value="1"/><ReduceTravelMoves Value="0"/></CutOptimize></LightBurnProject>`;
  const res = await convertLbrn(xml, { bedH: 400, assetId: async () => 'a' });
  assert.deepEqual(res.optimizer, { innerFirst: true, travel: false, group: undefined });
  assert.equal(res.notes.length, 1);
  assert.match(res.notes[0], /Optimierer/);
});
// Issue #217: Sichtbarkeit vs. Ausgabe — output entscheidet, show nur Anzeige
const selJob = (objs: Obj[], layerPatch: Partial<Layer> = {}) =>
  buildJob({
    doc: loadDoc({ bed: { w: 400, h: 400 }, objs, layers: {} }),
    layer: (i: number) => normalizeLayer({ ...defaultLayer(i), mode: 'line' as const, ...layerPatch }),
    imgLayer: () => defaultImageLayer(),
    device: { ...newDevice({ fw: 'fluidnc' }), startFrom: 'absolute' as const, optimize: false, returnHome: false },
  });
const selRect = (id: number, x: number, extra: Partial<Obj> = {}): Obj => ({
  id, m: [1, 0, 0, 1, x, 100], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never, ...extra,
});

await test('#217: ausgeblendetes Objekt mit Ausgabe nimmt teil + Warnung', async () => {
  const base = await selJob([selRect(1, 100), selRect(2, 200)]);
  const job = await selJob([selRect(1, 100), selRect(2, 200, { hidden: true })]);
  assert.ok(burns(job.moves));
  assert.equal(job.moves.n, base.moves.n);
  assert.ok(job.warnings.some((w) => w.includes('ausgeblendet')), job.warnings.join(' | '));
  assert.ok(!base.warnings.some((w) => w.includes('ausgeblendet')));
  const prev = await buildJob({
    doc: loadDoc({ bed: { w: 400, h: 400 }, objs: [selRect(1, 100), selRect(2, 200, { hidden: true })], layers: {} }),
    layer: (i: number) => normalizeLayer({ ...defaultLayer(i), mode: 'line' as const }),
    imgLayer: () => defaultImageLayer(),
    device: { ...newDevice({ fw: 'fluidnc' }), startFrom: 'absolute' as const, optimize: false, returnHome: false },
    forPreview: true,
  });
  assert.ok(sameMoves(prev.moves, job.moves, job.offset));
});

await test('#217: noLaser und showIf-falsch schließen aus (auch vererbt)', async () => {
  const onlyNoLaser = await selJob([selRect(1, 100, { noLaser: true })]);
  assert.equal(burns(onlyNoLaser.moves), false);
  const onlyShowIf = await selJob([selRect(1, 100, { showIf: 'false' })]);
  assert.equal(burns(onlyShowIf.moves), false);
  const group: Obj = {
    id: 7, m: [1, 0, 0, 1, 0, 0], layer: 1, noLaser: true,
    shape: { kind: 'group', children: [selRect(8, 100), selRect(9, 200)] },
  };
  const grp = await selJob([group]);
  assert.equal(burns(grp.moves), false);
  // showIf wahr und hidden ohne noLaser: nimmt teil
  const vis = await selJob([selRect(1, 100, { showIf: 'true' }), selRect(2, 200, { hidden: true })]);
  assert.ok(burns(vis.moves));
});

await test('#217: output=false schließt aus, Warnung nur bei Ausgabe', async () => {
  const job = await selJob([selRect(1, 100)], { output: false });
  assert.equal(burns(job.moves), false);
  const hiddenNoOut = await selJob([selRect(1, 100, { hidden: true })], { output: false });
  assert.equal(burns(hiddenNoOut.moves), false);
  assert.ok(!hiddenNoOut.warnings.some((w) => w.includes('ausgeblendet')));
});

// ---------- Einheitliche Kontur-Topologie (Issue #219) ----------

const tabbed = (skipInner: boolean): Partial<Layer> => ({ kerf: 0, tabs: { enabled: true, size: 2, useCount: true, count: 2, spacing: 10, skipInner } });
const burnOn = async (objs: Obj[], patch: Partial<Layer>) => lengths((await cutJob(objs, patch)).moves).on;

await test('Topologie: Duplikate — genau eine Form behält die Stege (neu 76, alt 72)', async () => {
  const dup = [square(100, 100, 10, 1), square(100, 100, 10, 2)];
  const both = await burnOn(dup, tabbed(true));
  // neu: Form 0 ist kein Innen (Ident-Regel i<j), Form 1 schon → eine mit, eine ohne Stege
  assert.equal(both, (await burnOn([dup[0]], tabbed(false))) + (await burnOn([dup[1]], {})));
  // alt: beide ohne Stege — dieses Verhalten ist weg
  assert.notEqual(both, 2 * (await burnOn([dup[0]], tabbed(false))));
});

await test('Topologie: eckberührende Innenform verliert die Stege (neu 596, alt 592)', async () => {
  const outer: Obj = { id: 3, m: [1, 0, 0, 1, 50, 50], layer: 1, shape: { kind: 'rect', w: 100, h: 100, r: 0 } as never };
  const corner: Obj = { id: 4, m: [1, 0, 0, 1, 50, 50], layer: 1, shape: { kind: 'rect', w: 50, h: 50, r: 0 } as never };
  const both = await burnOn([outer, corner], tabbed(true));
  // neu: Rahmenmitte liegt innen → Stege entfallen (alt: erster Punkt auf der Kante → Stege blieben)
  assert.equal(both, (await burnOn([outer], tabbed(false))) + (await burnOn([corner], {})));
});

await test('Topologie: normal verschachtelte Form unverändert ohne Stege', async () => {
  const outer: Obj = { id: 3, m: [1, 0, 0, 1, 50, 50], layer: 1, shape: { kind: 'rect', w: 100, h: 100, r: 0 } as never };
  const nested: Obj = { id: 6, m: [1, 0, 0, 1, 80, 80], layer: 1, shape: { kind: 'rect', w: 20, h: 20, r: 0 } as never };
  assert.equal(await burnOn([outer, nested], tabbed(true)), (await burnOn([outer], tabbed(false))) + (await burnOn([nested], {})));
});

await test('Topologie: buildContainment liefert Baum und Even-Odd-Tiefe', async () => {
  const { buildContainment } = await import('../src/polyTopology');
  const polys = [
    { pts: [{ x: 50, y: 50 }, { x: 150, y: 50 }, { x: 150, y: 150 }, { x: 50, y: 150 }], closed: true },
    { pts: [{ x: 80, y: 80 }, { x: 120, y: 80 }, { x: 120, y: 120 }, { x: 80, y: 120 }], closed: true },
    { pts: [{ x: 90, y: 90 }, { x: 110, y: 90 }, { x: 110, y: 110 }, { x: 90, y: 110 }], closed: true },
  ];
  const { parent, depth } = buildContainment(polys);
  assert.deepEqual([...parent], [-1, 0, 1]);
  assert.deepEqual([...depth], [0, 1, 2]);
  const dup = [
    { pts: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }], closed: true },
    { pts: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }], closed: true },
  ];
  const d2 = buildContainment(dup);
  // identische Rahmen: nur eine Richtung zählt (zweite Form liegt in der ersten)
  assert.deepEqual([...d2.parent], [-1, 0]);
  assert.deepEqual([...d2.depth], [0, 1]);
  const open = [
    { pts: [{ x: 50, y: 50 }, { x: 150, y: 50 }, { x: 150, y: 150 }, { x: 50, y: 150 }], closed: true },
    { pts: [{ x: 60, y: 60 }, { x: 70, y: 60 }], closed: false },
  ];
  const d3 = buildContainment(open);
  // offen ist nie Container, kann aber enthalten sein
  assert.deepEqual([...d3.parent], [-1, 0]);
  assert.deepEqual([...d3.depth], [0, 1]);
});

// ---------- Manuelle Schnittreihenfolge (Issue #153) ----------

await test('Manuell: Stapelreihenfolge wird 1:1 gefahren (alle Optimierer-Schalter aus)', async () => {
  const a = square(50, 100, 10, 1);
  const b = square(200, 100, 10, 2);
  // Dokumentreihenfolge [B, A]: manuell beginnt bei B (x≈200), auto beim näheren A (x≈50, Start bei 0,0)
  const man = await cutJob([b, a], {}, { optInnerFirst: false, optTravel: false, optGroup: false });
  const auto = await cutJob([b, a], {}, { optInnerFirst: true, optTravel: true });
  assert.ok(man.moves.x[0] >= 200 && man.moves.x[0] <= 210, `manual first x=${man.moves.x[0]}`);
  assert.ok(auto.moves.x[0] >= 50 && auto.moves.x[0] <= 60, `auto first x=${auto.moves.x[0]}`);
});

await test('Manuell: außen-vor-innen warnt, innen-vor-außen nicht', async () => {
  const outer: Obj = { id: 3, m: [1, 0, 0, 1, 50, 50], layer: 1, shape: { kind: 'rect', w: 100, h: 100, r: 0 } as never };
  const inner: Obj = { id: 4, m: [1, 0, 0, 1, 80, 80], layer: 1, shape: { kind: 'rect', w: 20, h: 20, r: 0 } as never };
  const bad = await cutJob([outer, inner], {}, { optInnerFirst: false, optTravel: false, optGroup: false });
  assert.ok(bad.warnings.some((w) => w.includes('Manuelle Reihenfolge')), JSON.stringify(bad.warnings));
  const good = await cutJob([inner, outer], {}, { optInnerFirst: false, optTravel: false, optGroup: false });
  assert.ok(!good.warnings.some((w) => w.includes('Manuelle Reihenfolge')), JSON.stringify(good.warnings));
  // nur eine Warnung: die grobe Prüfung schweigt bei manueller Reihenfolge
  assert.ok(!good.warnings.some((w) => w.includes('Innere Formen zuerst“ ist aus')), JSON.stringify(good.warnings));
  const auto = await cutJob([outer, inner], {}, { optInnerFirst: true, optTravel: true });
  assert.ok(!auto.warnings.some((w) => w.includes('Manuelle Reihenfolge')), JSON.stringify(auto.warnings));
});

await test('Manuell: gesetzter Startpunkt gilt auch ohne Optimierung', async () => {
  const sp = { closed: true, nodes: [{ x: 100, y: 300 }, { x: 120, y: 300 }, { x: 120, y: 320 }, { x: 100, y: 320 }], start: true };
  const objs: Obj[] = [{ id: 1, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'path', subs: [sp] } }];
  const job = await cutJob(objs, {}, { optInnerFirst: false, optTravel: false, optGroup: false });
  // gesetzter Knoten nodes[0]=(100,300) → Maschine (100,100); ohne fixed wäre es der nächste Knoten
  assert.deepEqual(firstRapid(job.moves), [100, 100]);
});

// Issue #153 V3: Job-Override der Schnittreihenfolge — Default Geräte-Preset, pro Job überstimmbar
const orderOuter: Obj = { id: 5, m: [1, 0, 0, 1, 50, 50], layer: 1, shape: { kind: 'rect', w: 100, h: 100, r: 0 } as never };
const orderInner: Obj = { id: 6, m: [1, 0, 0, 1, 80, 80], layer: 1, shape: { kind: 'rect', w: 20, h: 20, r: 0 } as never };
const manualOff = { optInnerFirst: false, optTravel: false, optGroup: false };

await test('Job-Override: ohne order gilt das Geräte-Preset (manuell warnt)', async () => {
  const job = await cutJob([orderOuter, orderInner], {}, manualOff);
  assert.ok(job.warnings.some((w) => w.includes('Manuelle Reihenfolge')), JSON.stringify(job.warnings));
});

await test('Job-Override: innerFirst-Override unterdrückt die Manuell-Warnung und sortiert um', async () => {
  const base = await cutJob([orderOuter, orderInner], {}, manualOff);
  const over = await cutJob([orderOuter, orderInner], {}, manualOff, { innerFirst: true, travel: false, group: false, cornerStart: false, dirOrder: 'none', bestStart: false, bestDirection: false, lessTurns: false });
  assert.ok(!over.warnings.some((w) => w.includes('Manuelle Reihenfolge')), JSON.stringify(over.warnings));
  assert.ok(!sameMoves(base.moves, over.moves, base.offset), 'Override sortiert um');
});

await test('Job-Override: effOrderOf löst Override oder Preset, isManualOrder erkennt manuell', () => {
  const dev = { ...newDevice({ fw: 'fluidnc' }), optInnerFirst: true, optTravel: false, optGroup: false };
  const off = { innerFirst: true, travel: false, group: false, cornerStart: false, dirOrder: 'none', bestStart: false, bestDirection: false, lessTurns: false } as const;
  assert.deepEqual(effOrderOf(dev, {}), off);
  assert.deepEqual(effOrderOf(dev, { travel: true }), { ...off, travel: true });
  assert.deepEqual(effOrderOf(dev, { innerFirst: null }), off);
  assert.deepEqual(effOrderOf(dev, { cornerStart: true }), { ...off, cornerStart: true });
  assert.deepEqual(effOrderOf(dev, { dirOrder: 'ltr', bestStart: true, bestDirection: true, lessTurns: true }),
    { ...off, dirOrder: 'ltr', bestStart: true, bestDirection: true, lessTurns: true });
  assert.equal(isManualOrder({ ...off, innerFirst: false }), true);
  assert.equal(isManualOrder({ ...off, innerFirst: false, cornerStart: true }), true);
  assert.equal(isManualOrder({ ...off, innerFirst: false, bestStart: true, bestDirection: true }), true);
  assert.equal(isManualOrder(off), false);
  assert.equal(isManualOrder({ ...off, innerFirst: false, travel: true }), false);
  assert.equal(isManualOrder({ ...off, innerFirst: false, dirOrder: 'ltr' }), false);
  assert.equal(isManualOrder({ ...off, innerFirst: false, lessTurns: true }), false);
  assert.equal(isManualOrder(effOrderOf(dev, {})), false);
});
await test('Job-Override: Override aus bildet Geräte-Preset exakt ab', async () => {
  const off = await cutJob([orderOuter, orderInner], {}, manualOff);
  const on = await cutJob([orderOuter, orderInner], {}, { optInnerFirst: true, optTravel: true }, { innerFirst: false, travel: false, group: false, cornerStart: false, dirOrder: 'none', bestStart: false, bestDirection: false, lessTurns: false });
  assert.ok(sameMoves(off.moves, on.moves, off.offset), 'Override aus = Preset aus');
  assert.deepEqual(on.warnings, off.warnings);
});

// Issue #153 V4: Ecke-Start — geschlossene Konturen beginnen an der schärfsten Ecke
// Rechteck, Start mitten auf der Oberkante (Welt (150,100) → Maschine (150,300)); schärfste Ecke idx 1 (200,100) → Maschine (200,300)
const cornerPts = [{ x: 150, y: 100 }, { x: 200, y: 100 }, { x: 200, y: 200 }, { x: 100, y: 200 }, { x: 100, y: 100 }];
const cornerObj: Obj = { id: 7, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'path', subs: [{ closed: true, nodes: cornerPts }] } };
const cornerFixed: Obj = { id: 8, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'path', subs: [{ closed: true, nodes: cornerPts, start: true }] } };
const cornerOrder: OrderOpts = { innerFirst: false, travel: false, group: false, cornerStart: true, dirOrder: 'none', bestStart: false, bestDirection: false, lessTurns: false };

await test('Ecke-Start: geschlossene Kontur beginnt an der schärfsten Ecke', async () => {
  const plain = await cutJob([cornerObj], {}, manualOff);
  assert.deepEqual(firstRapid(plain.moves), [150, 300]);
  const job = await cutJob([cornerObj], {}, manualOff, cornerOrder);
  assert.deepEqual(firstRapid(job.moves), [200, 300]);
});

await test('Ecke-Start: gesetzter Startpunkt gewinnt über Ecke-Start', async () => {
  const job = await cutJob([cornerFixed], {}, manualOff, cornerOrder);
  assert.deepEqual(firstRapid(job.moves), [150, 300]);
  const travel = await cutJob([cornerFixed], {}, { optInnerFirst: false, optTravel: true, optGroup: false }, { innerFirst: false, travel: true, group: false, cornerStart: true, dirOrder: 'none', bestStart: false, bestDirection: false, lessTurns: false });
  assert.deepEqual(firstRapid(travel.moves), [150, 300]);
});

await test('Ecke-Start: Geräte-Preset wirkt ohne Override', async () => {
  const job = await cutJob([cornerObj], {}, { ...manualOff, optCornerStart: true });
  assert.deepEqual(firstRapid(job.moves), [200, 300]);
});

await test('Ecke-Start: mit Leerweg-Optik gilt die schärfste Ecke statt des nächsten Knotens', async () => {
  const travel = { optInnerFirst: false, optTravel: true, optGroup: false };
  const plain = await cutJob([cornerObj], {}, travel);
  // nächster Knoten zu (0,0) ist Bett-(100,200) → Maschine (100,200)
  assert.deepEqual(firstRapid(plain.moves), [100, 200]);
  const job = await cutJob([cornerObj], {}, travel, { innerFirst: false, travel: true, group: false, cornerStart: true, dirOrder: 'none', bestStart: false, bestDirection: false, lessTurns: false });
  assert.deepEqual(firstRapid(job.moves), [200, 300]);
});

// ---------- Geplante Laserstartpunkte (Vorschau-Metadaten: starts je Bahn/Füllblock) ----------

/** Markerpunkt eines erfassten Startindex in Maschinenkoordinaten (auf 1/100 mm gerundet) */
const startPtOf = (mv: Moves, i: number) => {
  const p = moveStartPoint(mv, i);
  return [Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100];
};

await test('Startpunkte: optimierter Anfang markiert den Anfang der emittierten Laserbewegung', async () => {
  const job = await cutJob([cornerObj], {}, manualOff, cornerOrder, true);
  const mv = job.moves;
  assert.equal(mv.starts.length, 1);
  const i = mv.starts[0];
  assert.equal(firstLaserMove(mv, i, i + 1), i, 'erfasster Index ist tatsächlich eine Laser-Ein-Bewegung');
  // Marker = Anfang der ersten Laserbewegung = Ziel der Anfahrfahrt = Pfadstart an der schärfsten Ecke
  assert.deepEqual(startPtOf(mv, i), [200, 300]);
  assert.deepEqual([mv.x[i - 1], mv.y[i - 1]], firstRapid(mv), 'Anfahrfahrt endet am Pfadstart');
  // Regression: nicht blind der erste Objektknoten (150,300) und nicht das Ende des ersten Segments
  assert.notDeepEqual(startPtOf(mv, i), [150, 300]);
  assert.notDeepEqual(startPtOf(mv, i), [Math.round(mv.x[i] * 100) / 100, Math.round(mv.y[i] * 100) / 100]);
  // gleicher Fall mit Leerweg-Optimierung: nächster Knoten statt erster Knoten
  const travel = await cutJob([cornerObj], {}, { optInnerFirst: false, optTravel: true, optGroup: false }, undefined, true);
  assert.equal(travel.moves.starts.length, 1);
  assert.deepEqual(startPtOf(travel.moves, travel.moves.starts[0]), [100, 200]);
});

await test('Startpunkte: gesetzter Startpunkt markiert den festen Knoten', async () => {
  const job = await cutJob([cornerFixed], {}, manualOff, cornerOrder, true);
  const mv = job.moves;
  assert.equal(mv.starts.length, 1);
  assert.deepEqual(startPtOf(mv, mv.starts[0]), [150, 300]);
});

await test('Startpunkte: Außenkontur plus Loch, zwei Durchgänge — ein Punkt je Kontur und Durchgang', async () => {
  const frame: Obj = {
    id: 21, m: [1, 0, 0, 1, 0, 0], layer: 1,
    shape: { kind: 'path', subs: [
      { closed: true, nodes: [{ x: 100, y: 100 }, { x: 140, y: 100 }, { x: 140, y: 140 }, { x: 100, y: 140 }] },
      { closed: true, nodes: [{ x: 110, y: 110 }, { x: 130, y: 110 }, { x: 130, y: 130 }, { x: 110, y: 130 }] },
    ] },
  };
  const mv = (await cutJob([frame], { passes: 2 }, manualOff, undefined, true)).moves;
  assert.equal(mv.starts.length, 4, '2 Konturen × 2 Durchgänge');
  assert.equal(new Set(mv.starts).size, 4);
  // Bett: y nach oben (400 − y). Außen world 100…140 → Maschine y 260…300; Loch world 110…130 → 270…290
  const onRect = (p: [number, number], x0: number, y0: number, x1: number, y1: number) =>
    ((p[0] === x0 || p[0] === x1) && p[1] >= y0 && p[1] <= y1) || ((p[1] === y0 || p[1] === y1) && p[0] >= x0 && p[0] <= x1);
  for (const i of mv.starts) {
    assert.equal(firstLaserMove(mv, i, i + 1), i);
    const p = startPtOf(mv, i) as [number, number];
    assert.ok(onRect(p, 100, 260, 140, 300) || onRect(p, 110, 270, 130, 290), JSON.stringify(p));
  }
});

await test('Startpunkte: Stege erzeugen keine zusätzlichen Punkte', async () => {
  const frame: Obj = {
    id: 22, m: [1, 0, 0, 1, 0, 0], layer: 1,
    shape: { kind: 'path', subs: [
      { closed: true, nodes: [{ x: 100, y: 100 }, { x: 140, y: 100 }, { x: 140, y: 140 }, { x: 100, y: 140 }] },
      { closed: true, nodes: [{ x: 110, y: 110 }, { x: 130, y: 110 }, { x: 130, y: 130 }, { x: 110, y: 130 }] },
    ] },
  };
  const mv = (await cutJob([frame], { tabs: { enabled: true, size: 1, spacing: 20, count: 4, useCount: false, skipInner: false } }, manualOff, undefined, true)).moves;
  assert.equal(mv.starts.length, 2, 'ein Punkt je Kontur trotz Steglücken');
  for (const i of mv.starts) assert.equal(firstLaserMove(mv, i, i + 1), i);
});

await test('Startpunkte: Lead-in markiert den Eintritt außerhalb der Kontur', async () => {
  const mv = (await cutJob([square()], { lead: { leadIn: true, leadOut: false, length: 2, angle: 90, arc: false, overcut: 0 } }, manualOff, undefined, true)).moves;
  assert.equal(mv.starts.length, 1);
  const i = mv.starts[0];
  const p = startPtOf(mv, i);
  // Quadrat world (100,100)–(110,110) → Maschine x 100…110, y 290…300; der Anschnitt beginnt außerhalb
  assert.ok(!(p[0] >= 100 - 1e-9 && p[0] <= 110 + 1e-9 && p[1] >= 290 - 1e-9 && p[1] <= 300 + 1e-9), JSON.stringify(p));
  // Anfahrfahrt endet genau am Einschaltpt (Lead-in-Strecke ist die erste Laserbewegung)
  assert.deepEqual(p, firstRapid(mv));
});

await test('Startpunkte: Anstechpause mit Strahlleistung zählt, leistungslose Bahn nicht', async () => {
  const pierced = (await cutJob([square()], { power: 0, dwell: { start: 500, end: 0, cutThrough: true, power: 50 } }, manualOff, undefined, true)).moves;
  assert.equal(pierced.starts.length, 1, 'Anstechen mit Strahlleistung ist ein geplanter Laserstart');
  assert.ok(pierced.dwell[pierced.starts[0]] > 0 && pierced.dwellS[pierced.starts[0]] > 0);
  const cold = (await cutJob([square()], { power: 0 }, manualOff, undefined, true)).moves;
  assert.equal(cold.starts.length, 0, 'Bearbeitung ohne Laserwirkung bekommt keinen Punkt');
});

await test('Startpunkte: konturfolgende Füllung — ein Punkt je ausgegebener Bahn', async () => {
  const mv = (await offsetJob([square()], 1, 2, 0, true)).moves;
  const rings = ringsOf(mv);
  assert.ok(rings.length > 1, `Ringe vorhanden: ${rings.length}`);
  // ringsOf zählt jede Ringausgabe (je Durchgang wird jeder Ring erneut ausgegeben)
  assert.equal(mv.starts.length, rings.length, 'ein Punkt je ausgegebener Bahn');
  assert.equal(new Set(mv.starts).size, mv.starts.length);
  for (const i of mv.starts) assert.equal(firstLaserMove(mv, i, i + 1), i);
});

await test('Startpunkte: Zeilenfüllung mit Überfahrweg markiert den Einschaltpunkt, nicht den Overscan-Einstieg', async () => {
  const patch = { mode: 'fill' as const, speed: 6000, power: 30, interval: 1, overscan: 10 };
  const mv = (await cutJob([square()], patch, manualOff, undefined, true)).moves;
  assert.equal(mv.starts.length, 1, 'ein Füllblock = ein Punkt, keine Punkte pro Zeile');
  const i = mv.starts[0];
  assert.ok(mv.f[i] > 0 && mv.s[i] > 0);
  // Davor: angetriebene Annäherung auf den Zeilenanfang (s = 0), davor Eilgang zum Overscan-Punkt
  assert.equal(mv.s[i - 1], 0);
  assert.ok(mv.f[i - 1] > 0);
  assert.equal(mv.f[i - 2], 0);
  // Marker sitzt am Zeilenanfang (Einschalten), nicht am Overscan-Einstieg (einen Overscan weit entfernt)
  const dEntry = Math.hypot(mv.x[i - 1] - mv.x[i - 2], mv.y[i - 1] - mv.y[i - 2]);
  assert.ok(dEntry > 1e-9, `Overscan-Einstieg weicht ab: ${dEntry}`);
});

await test('Startpunkte: Kreuzschraffur liefert einen Punkt je Richtung', async () => {
  const patch = { mode: 'fill' as const, speed: 3000, power: 30, interval: 1, crossHatch: true };
  const mv = (await cutJob([square()], patch, manualOff, undefined, true)).moves;
  assert.equal(mv.starts.length, 2, 'zwei Richtungen = zwei Füllblock-Starts');
  for (const i of mv.starts) assert.ok(mv.f[i] > 0 && mv.s[i] > 0);
});

await test('Startpunkte: Flutfüllung markiert jeden Füllblock (Form)', async () => {
  const objs = [square(100, 100, 10, 1), square(200, 100, 10, 2)];
  const patch = { mode: 'fill' as const, speed: 3000, power: 30, interval: 1, floodFill: true };
  const mv = (await cutJob(objs, patch, manualOff, undefined, true)).moves;
  assert.equal(mv.starts.length, 2, 'eine Form = ein Flutfüllblock');
  for (const i of mv.starts) assert.ok(mv.f[i] > 0 && mv.s[i] > 0);
});

await test('Startpunkte: Exportjob erfasst keine Startpunkte (nur Vorschau-Metadaten)', async () => {
  const mv = (await cutJob([cornerObj], {}, manualOff)).moves;
  assert.equal(mv.starts.length, 0);
});

await test('Startpunkte: offene Bahn folgt der ausgegebenen Richtung, nicht dem ersten Objektknoten', async () => {
  // Linie (300,200)→(100,200); der Kopf steht bei (0,0), also liegt das letzte Ende näher:
  // mit Leerweg-Optik dreht die Ausgabe die Richtung um.
  const rev: Obj = { id: 9, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'path', subs: [{ closed: false, nodes: [{ x: 300, y: 200 }, { x: 100, y: 200 }] }] } };
  const mv = (await cutJob([rev], {}, { optInnerFirst: false, optTravel: true, optGroup: false }, undefined, true)).moves;
  assert.equal(mv.starts.length, 1, 'eine offene Bahn = ein Punkt');
  assert.equal(firstLaserMove(mv, mv.starts[0], mv.starts[0] + 1), mv.starts[0]);
  // Maschine y = 400 − 200; Marker am tatsächlich angefahrenen Ende (100,200), nicht am Objektanfang (300,200)
  assert.deepEqual(startPtOf(mv, mv.starts[0]), [100, 200]);
});

await test('Startpunkte: Kerf-versetzte Kontur markiert den Versatz, nicht die Originalkante', async () => {
  const mv = (await cutJob([square()], { kerf: 0.2 }, manualOff, undefined, true)).moves;
  assert.equal(mv.starts.length, 1);
  const p = startPtOf(mv, mv.starts[0]) as [number, number];
  assert.equal(firstLaserMove(mv, mv.starts[0], mv.starts[0] + 1), mv.starts[0]);
  // Quadrat world (100,100)–(110,110) → Maschine x 100…110, y 290…300; Kerf 0,2 → Versatz 0,1 nach außen
  const onOrig = ((p[0] === 100 || p[0] === 110) && p[1] >= 290 && p[1] <= 300) || ((p[1] === 290 || p[1] === 300) && p[0] >= 100 && p[0] <= 110);
  assert.ok(!onOrig, `Marker liegt auf dem Versatz, nicht auf der Originalkante: ${JSON.stringify(p)}`);
  const dx = p[0] < 100 ? 100 - p[0] : p[0] > 110 ? p[0] - 110 : 0,
    dy = p[1] < 290 ? 290 - p[1] : p[1] > 300 ? p[1] - 300 : 0;
  assert.ok(Math.hypot(dx, dy) <= 0.2 + 1e-9, `Kerf-Abstand passt: ${JSON.stringify(p)}`);
});

await test('Startpunkte: Perforation erzeugt keinen Punkt je Lücke', async () => {
  const mv = (await cutJob([square(100, 100, 20)], { perf: { enabled: true, on: 1, off: 1 } }, manualOff, undefined, true)).moves;
  assert.equal(mv.starts.length, 1, 'eine perforierte Kontur = ein Punkt');
  assert.equal(firstLaserMove(mv, mv.starts[0], mv.starts[0] + 1), mv.starts[0]);
});

await test('Startpunkte: Overlay überspringt Raster — Vektoren laufen wie im Vorschaujob', async () => {
  const img: Obj = { id: 7, m: [1, 0, 0, 1, 50, 50], layer: 1, shape: { kind: 'image', asset: 'fehlt-overlay', w: 20, h: 20, pxW: 100, pxH: 100 } as never };
  const doc = loadDoc({ bed: { w: 400, h: 400 }, objs: [square(), img], layers: {} });
  const dev = { ...newDevice({ fw: 'fluidnc' }), startFrom: 'absolute' as const, returnHome: false, optInnerFirst: false, optTravel: false };
  const inp = { doc, layer: (i: number) => normalizeLayer({ ...defaultLayer(i), mode: 'line' as const, speed: 600, power: 80 }), imgLayer: () => defaultImageLayer(), device: dev };
  const full = await buildJob({ ...inp, forPreview: true });
  const over = await buildJob({ ...inp, forPreview: true, overlay: true });
  const vec = await cutJob([square()], {}, manualOff, undefined, true);
  assert.ok(full.warnings.some((w) => w.includes('noch nicht geladen')), 'Vollvorschau meldet das fehlende Bild');
  assert.ok(!over.warnings.some((w) => w.includes('noch nicht geladen')), 'Overlay warnt nicht über übersprungenes Raster');
  assert.ok(sameMoves(over.moves, vec.moves, over.offset), 'Vektoren identisch zum reinen Vektorjob');
  assert.deepEqual(over.moves.starts, vec.moves.starts, 'gleiche Marker wie ohne Bild');
});

await test('Startpunkte: Overlay löst trotz undecodiertem bearbeitetem Bild auf (kein asset-unavailable)', async () => {
  const edited: Obj = { id: 7, m: [1, 0, 0, 1, 50, 50], layer: 1, shape: { kind: 'image', asset: 'fehlt-edited', w: 20, h: 20, pxW: 100, pxH: 100, edit: {} } as never };
  const doc = loadDoc({ bed: { w: 400, h: 400 }, objs: [square(), edited], layers: {} });
  const dev = { ...newDevice({ fw: 'fluidnc' }), startFrom: 'absolute' as const, returnHome: false, optInnerFirst: false, optTravel: false };
  const inp = { doc, layer: (i: number) => normalizeLayer({ ...defaultLayer(i), mode: 'line' as const, speed: 600, power: 80 }), imgLayer: () => defaultImageLayer(), device: dev };
  await assert.rejects(buildJob({ ...inp, forPreview: true }), /asset-unavailable/, 'Vollvorschau scheitert am undecodierten Raster');
  const over = await buildJob({ ...inp, forPreview: true, overlay: true });
  assert.equal(over.moves.starts.length, 1, 'Vektor-Marker trotz undecodiertem Bild');
  assert.equal(firstLaserMove(over.moves, over.moves.starts[0], over.moves.starts[0] + 1), over.moves.starts[0]);
});

await test('Startpunkte: verschobener Ursprung verschiebt Export, Vorschau bleibt am Bett', async () => {
  const doc = loadDoc({ bed: { w: 400, h: 400 }, objs: [square()], layers: {} });
  const dev = { ...newDevice({ fw: 'fluidnc' }), startFrom: 'current' as const, jobOrigin: 6, returnHome: false, optInnerFirst: false, optTravel: false };
  const inp = { doc, layer: (i: number) => normalizeLayer({ ...defaultLayer(i), mode: 'line' as const, speed: 600, power: 80 }), imgLayer: () => defaultImageLayer(), device: dev, position: { x: 123, y: 77 } };
  const prev = await buildJob({ ...inp, forPreview: true });
  const real = await buildJob(inp);
  assert.ok(sameMoves(prev.moves, real.moves, real.offset), 'Vorschau gegen Job: gleiche Bahnen plus Ursprung');
  assert.ok(real.offset.x || real.offset.y, 'Ursprung verschiebt den Job');
  for (const i of prev.moves.starts) assert.equal(firstLaserMove(prev.moves, i, i + 1), i);
  // Vorschau-Marker liegen auf der Bettgeometrie (Quadrat Maschine y 290…300), nicht auf dem Versatz
  for (const i of prev.moves.starts) {
    const p = startPtOf(prev.moves, i) as [number, number];
    const onRect = ((p[0] === 100 || p[0] === 110) && p[1] >= 290 && p[1] <= 300) || ((p[1] === 290 || p[1] === 300) && p[0] >= 100 && p[0] <= 110);
    assert.ok(onRect, `Vorschau-Marker am Bett: ${JSON.stringify(p)}`);
  }
});

await test('Startpunkte: Export-G-Code ist mit und ohne Marker-Erfassung identisch', async () => {
  const exp = await cutJob([cornerObj], {}, manualOff, cornerOrder);
  const prev = await cutJob([cornerObj], {}, manualOff, cornerOrder, true);
  assert.ok(sameMoves(exp.moves, prev.moves, exp.offset), 'nur Metadaten unterscheiden sich');
  assert.deepEqual(exp.moves.starts, [], 'Export erfasst nichts');
  assert.equal(prev.moves.starts.length, 1, 'Vorschau erfasst einen Punkt');
  const d = { ...newDevice({ fw: 'fluidnc' }), startFrom: 'absolute' as const, returnHome: false };
  const gExp = writeGCode(exp, d, estimate(exp.moves, d)).lines;
  // Marker-Erfassung schreibt keine Bahnen: gleiche Bewegungssätze → gleicher G-Code
  const shadow = { ...prev, moves: { ...prev.moves, starts: [] as number[], captureStarts: false } };
  const gPrev = writeGCode(shadow, d, estimate(shadow.moves, d)).lines;
  assert.deepEqual(gPrev, gExp, 'G-Code hängt nicht an der Marker-Erfassung');
});

await test('Startpunkte: verzögerte Planung veröffentlicht nur den neuesten Stand', async () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const layerFn = (i: number) => normalizeLayer({ ...defaultLayer(i), mode: 'line' as const, speed: 600, power: 80 });
  const mkEd = (x: number) => ({
    showStartPoints: true, startPointsCache: null, startPointsTimer: null, startPointsGen: 0,
    doc: loadDoc({ bed: { w: 400, h: 400 }, objs: [square(x, 100, 10, 1)], layers: {} }),
    sel: [], redraw() {}, layer: layerFn, imgLayer: () => defaultImageLayer(),
  }) as unknown as Editor;
  const ed = mkEd(100);
  const g0 = ed.startPointsGen;
  scheduleStartPoints(ed);
  scheduleStartPoints(ed);
  // Dokumentwechsel vor dem Ablauf: nur der neueste Stand darf veröffentlicht werden
  ed.doc = loadDoc({ bed: { w: 400, h: 400 }, objs: [square(200, 100, 10, 1)], layers: {} });
  scheduleStartPoints(ed);
  assert.equal(ed.startPointsGen, g0 + 3, 'jeder Anlauf erhöht die Generation');
  assert.equal(ed.startPointsCache, null, 'bis zum Ergebnis verborgen');
  await sleep(500);
  assert.equal(ed.startPointsCache?.length, 1, 'genau ein Stand veröffentlicht');
  const mx = ed.startPointsCache![0].x;
  assert.ok(mx >= 200 && mx <= 210, `Marker vom neuesten Dokument: ${mx}`);
});

await test('Startpunkte: Abschalten verwirft ausstehende Planung', async () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const layerFn = (i: number) => normalizeLayer({ ...defaultLayer(i), mode: 'line' as const, speed: 600, power: 80 });
  const ed = {
    showStartPoints: true, startPointsCache: null, startPointsTimer: null, startPointsGen: 0,
    doc: loadDoc({ bed: { w: 400, h: 400 }, objs: [square(100, 100, 10, 1)], layers: {} }),
    sel: [], redraw() {}, layer: layerFn, imgLayer: () => defaultImageLayer(),
  } as unknown as Editor;
  scheduleStartPoints(ed);
  cancelStartPoints(ed);
  assert.equal(ed.startPointsCache, null, 'sofort verborgen');
  assert.equal(ed.startPointsTimer, null, 'kein Timer mehr ausstehend');
  await sleep(400);
  assert.equal(ed.startPointsCache, null, 'abgebrochener Lauf blendet nichts mehr ein');
});

await test('Ecke-Start: ohne Flag kein Verhalten (gleiche Moves und Warnungen)', async () => {
  const plain = await cutJob([cornerObj], {}, manualOff);
  const explicit = await cutJob([cornerObj], {}, manualOff, { innerFirst: false, travel: false, group: false, cornerStart: false, dirOrder: 'none', bestStart: false, bestDirection: false, lessTurns: false });
  assert.ok(sameMoves(plain.moves, explicit.moves, plain.offset), 'ohne Flag identisch');
  assert.deepEqual(explicit.warnings, plain.warnings);
});

await test('sharpestCorner: schärfste Ecke, Gleichstand, glatt/offen', () => {
  // Start mitten auf der Kante → erste echte Ecke in Punktreihenfolge
  assert.equal(sharpestCorner({ pts: cornerPts, closed: true }), 1);
  // alle 90° → erste Ecke (Index 0, keine Rotation)
  assert.equal(sharpestCorner({ pts: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }], closed: true }), 0);
  // Trapez: spitzer Winkel (68° innen, 112° Richtungswechsel) bei Index 1 ist am schärfsten
  assert.equal(sharpestCorner({ pts: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 8, y: 5 }, { x: 0, y: 5 }], closed: true }), 1);
  // 16-Eck: Richtungswechsel 22,5° < 30° → keine echte Ecke
  const poly16 = { pts: Array.from({ length: 16 }, (_, k) => ({ x: Math.cos((k * 2 * Math.PI) / 16), y: Math.sin((k * 2 * Math.PI) / 16) })), closed: true };
  assert.equal(sharpestCorner(poly16), -1);
  assert.equal(sharpestCorner({ pts: cornerPts, closed: false }), -1);
});

// ---------- Richtungsreihenfolge, Startknoten und Kurswahl (Follow-up) ----------

/** Alle Schalter aus: Ausgangspunkt für die neuen Optionen */
const orderOff: OrderOpts = { innerFirst: false, travel: false, group: false, cornerStart: false, dirOrder: 'none', bestStart: false, bestDirection: false, lessTurns: false };

await test('dirOrder: ltr/rtl/ttb/btt sortiert dokument-verdrehte Quadrate', async () => {
  // Dokumentreihenfolge Ost, Süd, West, Nord; Maschine y nach oben (Bett 400)
  const objs = [square(300, 200, 10, 2), square(150, 300, 10, 4), square(50, 200, 10, 1), square(150, 50, 10, 3)];
  const first = async (dirOrder: OrderOpts['dirOrder']) =>
    firstRapid((await cutJob(objs, {}, manualOff, { ...orderOff, dirOrder })).moves);
  assert.deepEqual(await first('ltr'), [50, 200]);
  assert.deepEqual(await first('rtl'), [300, 200]);
  // ttb: größtes cy (Norden, Maschinen-y 340…350), btt: kleinstes cy (Süden, 90…100)
  assert.deepEqual(await first('ttb'), [150, 350]);
  assert.deepEqual(await first('btt'), [150, 100]);
});

await test('dirOrder: Gleichstand zählt den niedrigsten Index zuerst', async () => {
  // gleiche Mitte-x (155), Dokumentreihenfolge Nord vor Süd: kein cy-Tie-Break
  const objs = [square(150, 50, 10, 3), square(150, 300, 10, 4)];
  const rapids = rapidDests((await cutJob(objs, {}, manualOff, { ...orderOff, dirOrder: 'ltr' })).moves);
  assert.deepEqual(rapids.slice(0, 2), [[150, 350], [150, 100]]);
});

await test('dirOrder: Gruppen-Präferenz schlägt die Richtungsnähe', async () => {
  const g1a: Obj = { id: 11, m: [1, 0, 0, 1, 100, 100], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never };
  const g1b: Obj = { id: 12, m: [1, 0, 0, 1, 300, 100], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never };
  const solo: Obj = { id: 13, m: [1, 0, 0, 1, 110, 100], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never };
  const grp: Obj = { id: 10, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'group', children: [g1a, g1b] } };
  const xs = async (group: boolean) =>
    rapidDests((await cutJob([grp, solo], {}, manualOff, { ...orderOff, dirOrder: 'ltr', group })).moves).map(([x]) => x);
  // ohne Gruppe: rein nach x — mit Gruppe: das ferne Gruppenmitglied kommt vor dem Solo
  assert.ok((await xs(false)).slice(0, 3).every((x, k) => Math.abs(x - [100, 110, 300][k]) <= 5), 'ltr ohne Gruppe');
  assert.ok((await xs(true)).slice(0, 3).every((x, k) => Math.abs(x - [100, 300, 110][k]) <= 5), 'ltr mit Gruppe');
});

await test('dirOrder + travel: offene Kontur beginnt am näheren Endpunkt', async () => {
  const lineA: Obj = { id: 31, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'path', subs: [{ closed: false, nodes: [{ x: 50, y: 100 }, { x: 150, y: 100 }] }] } };
  // Dokumentstart (160,130) → Maschine (160,270), Dokumentende → (160,290): näher an (150,300)
  const lineB: Obj = { id: 32, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'path', subs: [{ closed: false, nodes: [{ x: 160, y: 130 }, { x: 160, y: 110 }] }] } };
  const objs = [lineB, lineA];
  const plain = rapidDests((await cutJob(objs, {}, manualOff, { ...orderOff, dirOrder: 'ltr' })).moves);
  assert.deepEqual(plain.slice(0, 2), [[50, 300], [160, 270]]);
  const travel = rapidDests((await cutJob(objs, {}, manualOff, { ...orderOff, dirOrder: 'ltr', travel: true })).moves);
  assert.deepEqual(travel.slice(0, 2), [[50, 300], [160, 290]]);
});

await test('bestStart: Start rotiert zum nächsten Knoten, Reihenfolge bleibt', async () => {
  const objs = [square(50, 100, 10, 1), square(200, 100, 10, 2)];
  const man = rapidDests((await cutJob(objs, {}, manualOff)).moves);
  const best = rapidDests((await cutJob(objs, {}, manualOff, { ...orderOff, bestStart: true })).moves);
  // Quadrat-Ursprung (Dokument (50,100)) gegen nächsten Knoten zu (0,0): (50,290)
  assert.deepEqual(man[0], [50, 300]);
  assert.deepEqual(best[0], [50, 290]);
  // gleiche Sequenz: beide schneiden erst Quadrat 1, dann Quadrat 2
  for (const r of [man, best]) {
    assert.ok(r[0][0] >= 50 && r[0][0] <= 60 && r[0][1] >= 290 && r[0][1] <= 300, `erstes Quadrat: ${r[0]}`);
    assert.ok(r[1][0] >= 200 && r[1][0] <= 210 && r[1][1] >= 290 && r[1][1] <= 300, `zweites Quadrat: ${r[1]}`);
  }
});

await test('bestDirection: offene Kontur beginnt am näheren Ende', async () => {
  const ln: Obj = { id: 33, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'path', subs: [{ closed: false, nodes: [{ x: 300, y: 200 }, { x: 200, y: 200 }] }] } };
  assert.deepEqual(firstRapid((await cutJob([ln], {}, manualOff)).moves), [300, 200]);
  assert.deepEqual(firstRapid((await cutJob([ln], {}, manualOff, { ...orderOff, bestDirection: true })).moves), [200, 200]);
});

await test('lessTurns: Kursfortsetzung gewinnt gegen kürzere Anfahrt, deterministisch', async () => {
  const line0: Obj = { id: 34, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'path', subs: [{ closed: false, nodes: [{ x: 50, y: 100 }, { x: 100, y: 100 }] }] } };
  const line1: Obj = { id: 35, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'path', subs: [{ closed: false, nodes: [{ x: 100, y: 100 }, { x: 150, y: 100 }] }] } };
  const lineA: Obj = { id: 36, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'path', subs: [{ closed: false, nodes: [{ x: 158, y: 110 }, { x: 158, y: 130 }] }] } };
  const lineB: Obj = { id: 37, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'path', subs: [{ closed: false, nodes: [{ x: 164, y: 100 }, { x: 180, y: 100 }] }] } };
  const objs = [lineB, lineA, line1, line0];
  // Anfahrt ab (150,300) Richtung Ost: A bei (158,290) ist 12,8 mm nah, B bei (164,300) 14 mm in Kursrichtung
  const plain = rapidDests((await cutJob(objs, {}, manualOff, { ...orderOff, travel: true })).moves);
  assert.deepEqual(plain.slice(0, 3), [[50, 300], [100, 300], [158, 290]]);
  const less = rapidDests((await cutJob(objs, {}, manualOff, { ...orderOff, travel: true, lessTurns: true })).moves);
  assert.deepEqual(less.slice(0, 3), [[50, 300], [100, 300], [164, 300]]);
  const again = rapidDests((await cutJob(objs, {}, manualOff, { ...orderOff, travel: true, lessTurns: true })).moves);
  assert.deepEqual(again, less, 'deterministisch');
});

await test('Legacy-Defaults: ohne neue Felder byte-identische Ausgabe', async () => {
  const objs = [orderOuter, orderInner];
  const plain = await cutJob(objs, {}, manualOff);
  const explicit = await cutJob(objs, {}, manualOff, { ...orderOff });
  const d = newDevice({ fw: 'fluidnc' });
  assert.deepEqual(writeGCode(explicit, d, estimate(explicit.moves, d)).lines, writeGCode(plain, d, estimate(plain.moves, d)).lines);
  assert.deepEqual(explicit.warnings, plain.warnings);
});

await test('xTool status report without a state word', () => {
  const wco: WorkOffset = { v: [0, 0, 0], known: false };
  const run = { ...emptyStatus(), state: 'Run' };
  const st = parseStatus('<MPos:12.500,7.000,0.000,0.000>', run, wco);
  assert.equal(st.state, 'Run');
  assert.deepEqual(st.mpos, [12.5, 7, 0]);
  assert.equal(parseStatus('<Hold:0|MPos:1,2,0>', run, wco).state, 'Hold');
});

// ---------- Ruida DSP (.rd Export & Import, Issue #244) ----------

await test('Ruida: .rd Export, Layer-Parameter (Speed, Power, MinPower, Air) und Decoder', async () => {
  const { decodeRuida, importRuida, isRuidaFile, prepareGCode } = await Promise.all([import('../src/ruida'), import('../src/gcode')]).then(([r, g]) => ({ ...r, ...g }));
  const dev = newDevice({
    fw: 'ruida',
    bedW: 600,
    bedH: 400,
    ruidaOrigin: 'top-right',
    ruidaMagic: '88',
    ruidaLaser: '1',
    optInnerFirst: false,
    optTravel: false,
    optGroup: false,
  });
  // Rechteck bei (100, 50) mit 80x40 mm im Dokument (bedH=400 → Bett Y: 310..350, Ruida top-right: X=420..500, Y=50..90)
  const rect: Obj = { id: 1, m: [1, 0, 0, 1, 100, 50], layer: 2, shape: { kind: 'rect', w: 80, h: 40, r: 0 } as never };
  const doc = loadDoc({ bed: { w: 600, h: 400 }, objs: [rect], layers: {} });
  const layerFn = (i: number): Layer => ({
    ...defaultLayer(i),
    speed: 1500, // 25 mm/s
    power: 65,
    minPower: 20,
    air: true,
  });
  const job = await buildJob({
    doc,
    layer: layerFn,
    imgLayer: defaultImageLayer,
    device: dev,
    only: null,
    position: null,
    forPreview: false,
  });
  const prep = await prepareGCode(job, dev, estimate(job.moves, dev), 'test', layerFn);
  assert.ok(prep.ruida && prep.ruida.length > 20, 'Ruida-Binärdaten erzeugt');
  assert.ok(isRuidaFile(prep.ruida!));

  const dec = decodeRuida(prep.ruida!);
  assert.equal(dec.magic, 0x88);
  assert.equal(dec.startFrom, 'absolute');
  assert.equal(dec.eof, true);
  assert.equal(dec.cuts.length, 4);
  assert.ok(dec.bounds);
  assert.ok(Math.abs(dec.bounds![0] - 420) < 0.01 && Math.abs(dec.bounds![1] - 50) < 0.01);
  assert.ok(Math.abs(dec.bounds![2] - 500) < 0.01 && Math.abs(dec.bounds![3] - 90) < 0.01);

  const l2 = dec.layers.get(2)!;
  assert.ok(l2, 'Layer 2 in .rd vorhanden');
  assert.ok(Math.abs(l2.speed - 1500) < 1);
  assert.ok(Math.abs(l2.power - 65) < 0.2);
  assert.ok(Math.abs(l2.minPower - 20) < 0.2);
  assert.equal(l2.air, true);

  // Round-Trip-Import zurück in ein KizamuBeam-Dokument
  const imp = importRuida(prep.ruida!, 600, 400, 'top-right');
  assert.equal(imp.objs.length, 1);
  const pathObj = imp.objs[0];
  assert.equal(pathObj.layer, 2);
  assert.equal(pathObj.shape.kind, 'path');
  const nodes = pathObj.shape.subs[0].nodes;
  const xs = nodes.map((n) => n.x);
  const ys = nodes.map((n) => n.y);
  assert.ok(Math.abs(Math.min(...xs) - 100) < 0.01);
  assert.ok(Math.abs(Math.max(...xs) - 180) < 0.01);
  assert.ok(Math.abs(Math.min(...ys) - 50) < 0.01);
  assert.ok(Math.abs(Math.max(...ys) - 90) < 0.01);
  const impLayer = imp.layers[2]!;
  assert.equal(impLayer.speed, 1500);
  assert.equal(impLayer.power, 65);
  assert.equal(impLayer.minPower, 20);
  assert.equal(impLayer.air, true);
});

await test('Ruida: Nullpunkt-Ecken, relative Referenz (current/user) und Magic 0x11 / 0x38', async () => {
  const { decodeRuida, toRuidaAbs, fromRuidaAbs, sanitizeRuidaFilename, writeRuida } = await import('../src/ruida');
  assert.equal(sanitizeRuidaFilename('mein-job_12345.rd'), 'MEIN-JOB');
  assert.equal(sanitizeRuidaFilename('...'), 'KIZAMU');
  for (const origin of ['top-right', 'top-left', 'bottom-left', 'bottom-right'] as const) {
    const [rx, ry] = toRuidaAbs(origin, 500, 300, 123.4, 56.7);
    const [bx, by] = fromRuidaAbs(origin, 500, 300, rx, ry);
    assert.ok(Math.abs(bx - 123.4) < 1e-6 && Math.abs(by - 56.7) < 1e-6, origin);
  }
  const mv = new Moves(50, 60);
  mv.push(50, 60, 0, 0, 0);
  mv.push(70, 60, 1200, 0.5, 0);
  const bytes = writeRuida(mv, {
    x0: 50,
    y0: 60,
    bedW: 500,
    bedH: 300,
    origin: 'bottom-left',
    startFrom: 'current',
    magic: 0x38,
    laser: 'both',
    filename: 'testjob',
    upload: true,
    layers: [{ index: 0, speed: 1200, power: 50, minPower: 0, color: 0xff0000 }],
  });
  const dec = decodeRuida(bytes);
  assert.equal(dec.magic, 0x38);
  assert.equal(dec.startFrom, 'current');
  assert.equal(dec.filename, 'TESTJOB');
  assert.equal(dec.upload, true);
  assert.equal(dec.cuts.length, 1);
  assert.deepEqual(dec.cuts[0].from, [0, 0]);
  assert.deepEqual(dec.cuts[0].to, [20, 0]);
  // minPower=0 fällt auf maxPower (50%) zurück, damit Ecken nicht ungewollt auf 0% abfallen
  assert.ok(Math.abs(dec.layers.get(0)!.minPower - 50) < 0.2);
});

// Layer-Review-Befunde (#153-Follow-up): Regressionstests für P1/P2
await test('Anstechleistung bleibt nicht modal stehen', () => {
  const d = newDevice({ fw: 'grbl' });
  const mv = new Moves(0, 0);
  mv.push(10, 0, 0, 0, 1, MOVE_TRAVEL);
  mv.push(20, 0, 1000, 0.5, 1, MOVE_CUT);
  mv.dwell[1] = 0.2; mv.dwellS[1] = 0.8;
  mv.push(20, 10, 1000, 0.5, 1, MOVE_CUT);
  mv.push(30, 10, 1000, 0, 1, MOVE_CUT);
  const lines = writeGCode(jobOf(mv), d, estimate(mv, d)).lines;
  const at = (l: string) => lines.indexOf(l);
  assert.ok(at('M3 S800') > 0 && at('M4') === at('M3 S800') + 2);
  const after = lines.slice(at('M4') + 1).join('\n');
  assert.match(after, / S500\b/, 'Schnitt nach Anstechen meldet S500 erneut');
  assert.match(after, / S0\b/, 'beabsichtigte S0-Bewegung meldet S0');
});

await test('Marlin: Anstechen kehrt in den Inline-Modus zurück', () => {
  assert.deepEqual(dwellLines(0.2, 0.8, newDevice({ fw: 'marlin' })), ['M3 S204', 'G4 P200', 'M3 I S0']);
});

await test('absurde Stegzahlen terminieren', () => {
  const sq: Poly = { pts: [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }, { x: 0, y: 20 }], closed: true };
  const huge = addTabs(sq, { ...defaultTabs(), enabled: true, size: 0.5, useCount: true, count: 1, minTabs: 1e100 });
  assert.ok(huge.pts.length > 0, 'terminiert trotz minTabs 1e100');
  assert.equal(addTabs(sq, { ...defaultTabs(), enabled: true, size: 0.5, useCount: true, count: NaN }), sq, 'NaN-Anzahl lässt Form unverändert');
});

await test('Perforationslücke bleibt über Steg laserlos', () => {
  const sq: Poly = { pts: [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }, { x: 0, y: 20 }], closed: true, off: Uint8Array.from([2, 2, 2, 2]) };
  const perf = perforate(sq, { enabled: true, on: 1, off: 1 });
  const off = [...(perf.off ?? [])];
  assert.ok(off.includes(1), 'Lücken vorhanden');
  assert.ok(off.includes(2), 'Stege bleiben in Schnittphasen');
  // Nur stromlose Endsegmente werden gekappt; interne Lücken bleiben im Schnittweg.
  const cut = cutPath(perf, null, false);
  assert.ok(cut.pts.length < perf.pts.length, 'stromlose Endsegmente gekappt');
  assert.ok(cut.pts.length > 0, 'Schnittphasen bleiben übrig');
});

for (const ramp of [false, true]) for (const optTravel of [false, true]) {
  await test(`Perforation + powered tab: modal output, ramp=${ramp}, travel=${optTravel}`, async () => {
    const d = newDevice({ fw: 'grbl', startFrom: 'absolute', returnHome: false, optInnerFirst: false, optTravel });
    const job = await cutJob([square(100, 100, 20)], {
      power: 100, minPower: 20,
      tabs: { ...defaultTabs(), enabled: true, size: 0.5, useCount: true, count: 1, tabPower: 50 },
      perf: { enabled: true, on: 1, off: 1 },
      ramp: { enabled: ramp, length: 1, angle: 45, ends: true },
    }, d);
    let x = job.moves.x0, y = job.moves.y0, s = 0, mode = -1, distance = 0, gaps = 0, tab = 0;
    for (const line of writeGCode(job, d, estimate(job.moves, d)).lines) {
      if (line.startsWith(';')) continue;
      const words = new Map([...line.matchAll(/([A-Z])(-?\d+(?:\.\d+)?)/g)].map((m) => [m[1], Number(m[2])]));
      if (words.has('S')) s = words.get('S')!;
      if (words.has('G')) mode = words.get('G')!;
      if (!words.has('X') && !words.has('Y')) continue;
      const nx = words.get('X') ?? x, ny = words.get('Y') ?? y;
      const length = Math.hypot(nx - x, ny - y);
      if (mode === 1 && length > 0) {
        assert.ok(length <= 1 + 1e-6, 'segments respect perforation boundaries');
        const mid = distance + length / 2;
        if (Math.floor(mid) % 2 === 1) {
          assert.equal(s, 0, `gap at contour distance ${mid}`);
          gaps++;
        } else if (Math.abs((y + ny) / 2 - 280) < 1e-6 && (x + nx) / 2 > 119.75 && (x + nx) / 2 < 120) {
          assert.equal(s, 500, 'powered half-tab retains reduced modal power');
          tab += length;
        } else assert.ok(s > 0, `cut at contour distance ${mid}`);
        distance += length;
      }
      x = nx; y = ny;
    }
    assert.equal(gaps, 40);
    assert.ok(Math.abs(tab - 0.25) < 1e-6, `powered overlapping half-tab: ${tab}`);
    assert.ok(Math.abs(distance - 79) < 1e-6, 'only trailing 1 mm gap trimmed');
  });
}

for (const returnHome of [false, true]) {
  await test(`End pause precedes pass Z and return-home Z: returnHome=${returnHome}`, async () => {
    const d = newDevice({ fw: 'grbl', zAxis: true, startFrom: 'absolute', returnHome });
    const job = await cutJob([square(100, 100, 20)], {
      passes: 2, zOffset: 1, zStep: 0.5,
      dwell: { start: 200, end: 300, cutThrough: true, power: 70 },
    }, d);
    const lines = writeGCode(job, d, estimate(job.moves, d)).lines;
    const inserts = gcodeInserts(job.moves, d);
    for (const [at, ls] of inserts) if (ls[0] === 'G4 P0.3') {
      const shared = inserts.filter(([i]) => i === at).flatMap(([, lines]) => lines);
      assert.equal(shared[0], 'G4 P0.3', 'native params: outgoing pause first at shared move index');
      assert.equal(shared[1], 'G91', 'native params: Z follows outgoing pause');
    }
    const pauses = lines.flatMap((l, i) => l === 'G4 P0.3' ? [i] : []);
    assert.equal(pauses.length, 2);
    for (const i of pauses) assert.equal(lines[i + 1], 'G91', 'outgoing pause before Z change/reset');
    const pierces = lines.flatMap((l, i) => l === 'M3 S700' ? [i] : []);
    assert.equal(pierces.length, 2, 'each pass has one incoming pierce');
    for (const [pass, i] of pierces.entries()) {
      assert.equal(lines[i + 1], 'G4 P0.2');
      assert.equal(lines.slice(0, i).reverse().find((l) => /^G0 Z/.test(l)), pass === 0 ? 'G0 Z-1' : 'G0 Z-0.5', 'incoming pause after this pass Z change');
      assert.match(lines[i - 1], /^G0 |^G90$/, 'incoming pause after approach (or Z when approach has zero length)');
    }
    if (returnHome) assert.match(lines[pauses[1] + 4], /^G0 /, 'return-home after pause and Z reset');
  });
}

await test('Outgoing pause phase survives growth, rotary and Start Here; comparison detects it', () => {
  const mv = new Moves(10, 20);
  for (let i = 0; i < 1024; i++) mv.push(10 + i, 20, 1000, 0.5, 1);
  mv.dwellTrailing = { sec: 0.3, s: 0 };
  mv.zCur = 0.5;
  mv.push(1040, 30, 0, 0, 1);
  assert.equal(mv.dwellOutgoing[1024], 1, 'outgoing marker after capacity growth');
  const d = rotDev({});
  const rotated = rotaryMoves(mv, d, jobOf(mv).bounds).mv;
  const resumed = startHere(rotated, 1023, 0.5);
  assert.equal(resumed.dwellOutgoing[resumed.n - 1], 1);
  assert.deepEqual(gcodeInserts(resumed, d).filter(([i]) => i === resumed.n - 1).map(([, , origin]) => origin), ['dwell', 'z']);
  assert.equal(startHere(rotated, 1024, 0.5).dwellOutgoing[0], 0, 'resume drops already-passed outgoing pause');
  const copy = rotaryMoves(mv, d, jobOf(mv).bounds).mv;
  assert.ok(sameMoves(rotated, copy, { x: 0, y: 0 }));
  copy.dwellOutgoing[copy.n - 1] = 0;
  assert.ok(!sameMoves(rotated, copy, { x: 0, y: 0 }), 'pause phase changes machine output');
  const incoming = new Moves();
  incoming.zCur = 1;
  incoming.push(10, 10, 1000, 0.5, 1);
  incoming.dwell[0] = 0.2; incoming.dwellS[0] = 0.7;
  assert.deepEqual(gcodeInserts(incoming, d).map(([, , origin]) => origin), ['z', 'dwell'], 'incoming pierce stays after shared-index Z');
});

await test('bestromter End-Steg bleibt stehen, stromloser fällt', () => {
  const pts = [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }, { x: 0, y: 20 }];
  const p: Poly = { pts, closed: true, off: Uint8Array.from([0, 0, 0, 2]) };
  assert.equal(cutPath(p, null, true).pts.length, 5, 'bestromter Steg bleibt');
  assert.equal(cutPath(p, null, false).pts.length, 4, 'stromloser Steg fällt');
});

await test('NaN-Stegleistung erzeugt kein SNaN', async () => {
  const objs: Obj[] = [{ id: 1, m: [1, 0, 0, 1, 100, 100], layer: 1, shape: { kind: 'rect', w: 20, h: 20, r: 0 } }];
  const doc = loadDoc({ bed: { w: 400, h: 400 }, objs, layers: {} });
  const device = newDevice({ fw: 'grbl' });
  const base = { doc, imgLayer: () => defaultImageLayer(), device };
  const tabs = { ...defaultTabs(), enabled: true, size: 0.5, useCount: true, count: 1, tabPower: NaN };
  const job = await buildJob({ ...base, layer: (i: number) => ({ ...defaultLayer(i), mode: 'line' as const, tabs }) });
  assert.ok(!writeGCode(job, device, estimate(job.moves, device)).lines.some((l) => l.includes('NaN')));
});

await test('Drehachse erhält die End-Pause', () => {
  const d = rotDev({});
  const mv = sampleMoves();
  mv.dwellTrailing = { sec: 0.3, s: 0 };
  assert.deepEqual(rotaryMoves(mv, d, jobOf(mv).bounds).mv.dwellTrailing, { sec: 0.3, s: 0 });
});

await test('Fortsetzen behält die End-Pause der Restbahn', () => {
  const mv = sampleMoves();
  mv.dwellTrailing = { sec: 0.3, s: 0 };
  assert.deepEqual(startHere(mv, 1, 0.5).dwellTrailing, { sec: 0.3, s: 0 });
});

await test('Vergleich erkennt Pausenänderungen', () => {
  const a = sampleMoves(), b = sampleMoves();
  assert.ok(sameMoves(a, b, { x: 0, y: 0 }));
  b.dwell[1] = 0.5;
  assert.ok(!sameMoves(a, b, { x: 0, y: 0 }), 'Pausenunterschied');
  const c = sampleMoves(), e = sampleMoves();
  e.dwellTrailing = { sec: 1, s: 0 };
  assert.ok(!sameMoves(c, e, { x: 0, y: 0 }), 'End-Pausenunterschied');
});

await test('End-Pause steht vor der Z-Rückstellung', () => {
  const d = newDevice({ fw: 'grbl' });
  const mv = sampleMoves();
  mv.z[mv.n - 1] = 0.5;
  mv.dwellTrailing = { sec: 1, s: 0 };
  const lines = writeGCode(jobOf(mv), d, estimate(mv, d)).lines;
  assert.ok(lines.indexOf('G4 P1') < lines.lastIndexOf('G91'), 'Pause vor Z-Rückstellung');
});

// Phase 2/3 (#153-Plan): Tab-Automatik (Max/Min/Leistung) + Lead-Vorzeichen
await test('Pausen: G4 pro Firmware, Anstechen nur mit Strahl', () => {
  const grbl = newDevice({ fw: 'grbl' });
  assert.deepEqual(dwellLines(0.5, 0, grbl), ['G4 P0.5']);
  assert.deepEqual(dwellLines(0.2, 0.8, grbl), ['M3 S800', 'G4 P0.2', 'M4']);
  assert.deepEqual(dwellLines(0.2, 0, { ...grbl, fw: 'marlin' }), ['G4 P200']);
  assert.deepEqual(dwellLines(0.2, 0.8, { ...grbl, fw: 'smoothie' }), ['G4 P0.2']);
  assert.deepEqual(dwellLines(0, 0.8, grbl), []);
});

await test('Pausen aus Markierungen stehen vor der Bewegung bzw. am Jobende', () => {
  const mv = sampleMoves();
  mv.dwell[1] = 0.5;
  mv.dwell[3] = 0.25;
  mv.dwellTrailing = { sec: 1, s: 0 };
  const g = writeGCode(jobOf(mv), newDevice({ fw: 'grbl' }), estimate(mv, newDevice({ fw: 'grbl' })));
  const at = (l: string) => g.lines.indexOf(l);
  assert.ok(at('G4 P0.5') > 0 && at('G4 P0.5') < at('G1 X20 S500 F1000'));
  assert.ok(at('G4 P0.25') > at('Y10') && at('G4 P0.25') < at('G0 X0 Y0'));
  assert.deepEqual(g.lines.slice(-3, -2), ['G4 P1']);
  assert.ok(g.origins[g.lines.indexOf('G4 P0.5')] === 'dwell');
});

await test('Start-/End-Pause je Schnitt, Legacy ohne Pause unverändert', async () => {
  const objs: Obj[] = [{ id: 1, m: [1, 0, 0, 1, 100, 100], layer: 1, shape: { kind: 'rect', w: 20, h: 20, r: 0 } }];
  const doc = loadDoc({ bed: { w: 400, h: 400 }, objs, layers: {} });
  const device = newDevice({ fw: 'grbl' });
  const base = { doc, imgLayer: () => defaultImageLayer(), device };
  const plainJob = await buildJob({ ...base, layer: (i: number) => ({ ...defaultLayer(i), mode: 'line' as const }) });
  const plain = writeGCode(plainJob, device, estimate(plainJob.moves, device)).lines;
  assert.ok(!plain.some((l) => l.startsWith('G4') || l.startsWith('M3 S')));
  const job = await buildJob({ ...base, layer: (i: number) => ({ ...defaultLayer(i), mode: 'line' as const, dwell: { start: 200, end: 300, cutThrough: true, power: 50 } }) });
  const lines = writeGCode(job, device, estimate(job.moves, device)).lines;
  const at = (l: string) => lines.indexOf(l);
  assert.ok(at('M3 S500') > 0 && at('G4 P0.2') === at('M3 S500') + 1 && at('M4') === at('M3 S500') + 2);
  assert.ok(lines.includes('G4 P0.3'));
  assert.equal(lines.filter((l) => l === 'M3 S500').length, 1, 'nur die Start-Anstechung feuert den Strahl');
  assert.ok(!lines[at('G4 P0.3') - 1].startsWith('M3'), 'End-Pause ohne Strahl');
});

await test('Zeitschätzung enthält Pausen je Schnitt', async () => {
  const objs: Obj[] = [1, 2].map((id) => ({ id, m: [1, 0, 0, 1, id * 60, 100], layer: 1, shape: { kind: 'rect', w: 20, h: 20, r: 0 } }));
  const doc = loadDoc({ bed: { w: 400, h: 400 }, objs, layers: {} });
  // An den Kontur-/Anfahr-Ecken wird bereits angehalten: hier nur die additive Pausenzeit prüfen.
  const device = { ...newDevice({ fw: 'grbl' }), returnHome: false, junction: 0 };
  const base = { doc, imgLayer: () => defaultImageLayer(), device };
  const plain = await buildJob({ ...base, layer: (i: number) => ({ ...defaultLayer(i), mode: 'line' as const }) });
  const paused = await buildJob({ ...base, layer: (i: number) => ({ ...defaultLayer(i), mode: 'line' as const, dwell: { start: 200, end: 300, cutThrough: false, power: 0 } }) });
  const e0 = estimate(plain.moves, device);
  const e1 = estimate(paused.moves, device);
  // zwei Konturen × (0,2 s Start + 0,3 s Ende)
  assert.ok(Math.abs(e1.total - e0.total - 1.0) < 1e-6, `Pausensumme fehlt: ${e0.total} → ${e1.total}`);
  for (let i = 1; i < paused.moves.n; i++) assert.ok(e1.t[i] >= e1.t[i - 1], 'Zeitmarken monoton');
  // End-Pause der letzten Kontur steckt hinter der letzten Bewegung im Total
  assert.ok(Math.abs(e1.total - e1.t[paused.moves.n - 1] - 0.3) < 1e-6);
});

await test('Pausendauer: Import-/API-Werte bleiben endlich und innerhalb der UI-Grenzen', async () => {
  const objs: Obj[] = [1, 2].map((id) => ({ id, m: [1, 0, 0, 1, id * 60, 100], layer: 1, shape: { kind: 'rect', w: 20, h: 20, r: 0 } }));
  const doc = loadDoc({ bed: { w: 400, h: 400 }, objs, layers: {} });
  const device = newDevice({ fw: 'grbl', returnHome: false });
  for (const duration of [NaN, Infinity, -Infinity, -1, 1e100]) {
    const expected = Number.isFinite(duration) ? Math.min(60000, Math.max(0, duration)) / 1000 : 0;
    const job = await buildJob({ doc, device, imgLayer: () => defaultImageLayer(), layer: (i: number) => ({ ...defaultLayer(i), mode: 'line' as const, dwell: { start: duration, end: duration, cutThrough: true, power: 50 } }) });
    const mv = job.moves;
    assert.ok([...mv.dwell.subarray(0, mv.n)].every((v) => Number.isFinite(v) && v <= 60));
    assert.equal(mv.dwellTrailing?.sec ?? 0, expected);
    const lines = writeGCode(job, device, estimate(mv, device)).lines;
    const nativeInserts = gcodeInserts(mv, device).flatMap(([, ls]) => ls);
    for (const ls of [lines, nativeInserts]) {
      assert.ok(!ls.some((l) => /NaN|Infinity/.test(l)), `invalid duration ${duration}`);
      assert.equal(ls.some((l) => l.startsWith('G4')), expected > 0);
    }
  }
  for (const duration of [NaN, Infinity, -Infinity]) assert.deepEqual(dwellLines(duration, 0.5, device), []);
  assert.deepEqual(dwellLines(1e100, 0, device), ['G4 P60']);
});

await test('Tabs: max klemmt, min hebt, Passform bleibt Herr', () => {
  const sq: Poly = { pts: [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }, { x: 0, y: 20 }], closed: true };
  // Stege zählen als zusammenhängende 2er-Blöcke (ein Steg an der Ecke belegt zwei Kanten)
  const runs = (p: Poly) => [...(p.off ?? [])].reduce((n, o, i, a) => n + (o === 2 && a[i - 1] !== 2 ? 1 : 0), 0);
  assert.equal(runs(addTabs(sq, { ...defaultTabs(), enabled: true, size: 0.5, useCount: true, count: 4 })), 4);
  assert.equal(runs(addTabs(sq, { ...defaultTabs(), enabled: true, size: 0.5, useCount: true, count: 4, maxTabs: 2 })), 2);
  assert.equal(runs(addTabs(sq, { ...defaultTabs(), enabled: true, size: 0.5, useCount: true, count: 1, minTabs: 3 })), 3);
  // Passform-Regel schlägt alles: 4-mm-Umfang mit 0,5-mm-Steg trägt weniger als die geforderten 4
  const tiny: Poly = { pts: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }], closed: true };
  const fit = addTabs(tiny, { ...defaultTabs(), enabled: true, size: 0.5, useCount: true, count: 4, minTabs: 4 });
  assert.ok(!fit.off || runs(fit) < 4);
});

await test('Tabs: Stegleistung schneidet reduziert, Legacy bleibt dunkel', async () => {
  const objs: Obj[] = [{ id: 1, m: [1, 0, 0, 1, 100, 100], layer: 1, shape: { kind: 'rect', w: 20, h: 20, r: 0 } }];
  const doc = loadDoc({ bed: { w: 400, h: 400 }, objs, layers: {} });
  const device = newDevice({ fw: 'grbl' });
  const base = { doc, imgLayer: () => defaultImageLayer(), device };
  const tabs = { ...defaultTabs(), enabled: true, size: 0.5, useCount: true, count: 1, tabPower: 50 };
  const job = await buildJob({ ...base, layer: (i: number) => ({ ...defaultLayer(i), mode: 'line' as const, speed: 600, power: 100, tabs }) });
  const lines = writeGCode(job, device, estimate(job.moves, device)).lines;
  // modales G-Code: G1/S/F entfallen bei Wiederholung — S500 (halbe Leistung) kommt nur vom Steg
  assert.ok(lines.some((l) => / S500\b/.test(l)), 'Stegstrecke mit halber Leistung');
  const job0 = await buildJob({ ...base, layer: (i: number) => ({ ...defaultLayer(i), mode: 'line' as const, speed: 600, power: 100, tabs: { ...tabs, tabPower: 0 } }) });
  const lines0 = writeGCode(job0, device, estimate(job0.moves, device)).lines;
  assert.ok(!lines0.some((l) => / S500\b/.test(l)), 'ohne Stegleistung kein reduzierter Schnitt');
});

await test('Lead: negativer Winkel spiegelt auf die Materialseite', () => {
  const sq: Poly = { pts: [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }, { x: 0, y: 20 }], closed: true };
  const entry = (angle: number) => normalizeLayer({ ...defaultLayer(1), mode: 'line', lead: { ...defaultLead(), leadIn: true, leadOut: false, length: 5, angle, arc: false, overcut: 0 } });
  const plus = leadMarks([[sq]], entry(90), 400);
  const minus = leadMarks([[sq]], entry(-90), 400);
  assert.equal(plus.length, minus.length);
  assert.ok(plus.length > 0);
  for (let i = 0; i < plus.length; i++) {
    assert.equal(plus[i].pts.length, minus[i].pts.length);
    // Ansatzpunkt auf der Kontur ist identisch, die freie Spitze liegt auf der anderen Seite
    const a = plus[i].pts[0], b = minus[i].pts[0];
    assert.ok(Math.hypot(a.x - b.x, a.y - b.y) > 1e-6, 'gespiegelte Seite');
  }
});

await test('Ruida exportiert und schätzt denselben Auftrag trotz Schnittpausen', async () => {
  const doc = loadDoc({ bed: { w: 400, h: 400 }, objs: [{ id: 1, m: [1, 0, 0, 1, 60, 100], layer: 1, shape: { kind: 'rect', w: 20, h: 20, r: 0 } }], layers: {} });
  const device = { ...newDevice({ fw: 'ruida' }), returnHome: false };
  const layer = (i: number) => ({ ...defaultLayer(i), mode: 'line' as const });
  const options = { doc, device, layer, imgLayer: () => defaultImageLayer() };
  const plain = await buildJob(options);
  const paused = await buildJob({ ...options, layer: (i: number) => ({ ...layer(i), dwell: { start: 2000, end: 3000, cutThrough: false, power: 0 } }) });
  const before = estimate(plain.moves, device);
  const after = estimate(paused.moves, device);
  const rd0 = await prepareGCode(plain, device, before, undefined, layer);
  const rd1 = await prepareGCode(paused, device, after, undefined, layer);
  assert.ok(rd0.ruida && rd1.ruida, 'Test verwendet den tatsächlichen TypeScript-Ruida-Export');
  assert.deepEqual(rd1.ruida, rd0.ruida);
  assert.equal(after.total, before.total, 'Bytegleiche Ruida-Aufträge dürfen keine Phantompausen enthalten');
  assert.deepEqual(after.t, before.t);
});

await test('Dwell erzwingt Stillstand an kollinearen und null-langen Übergängen', () => {
  const device = { ...newDevice({ fw: 'grbl' }), accel: 10 };
  for (const zeroLength of [false, true]) {
    const moves = new Moves();
    moves.push(10, 0, 600, 0.5, 1, MOVE_CUT);
    if (zeroLength) moves.push(10, 0, 600, 0.5, 1, MOVE_CUT);
    moves.push(20, 0, 600, 0.5, 1, MOVE_CUT);
    moves.dwell[1] = 2;
    const first = new Moves();
    first.push(10, 0, 600, 0.5, 1, MOVE_CUT);
    const second = new Moves();
    second.x0 = 10;
    second.push(20, 0, 600, 0.5, 1, MOVE_CUT);
    const expected = estimate(first, device).total + 2 + estimate(second, device).total;
    assert.ok(Math.abs(estimate(moves, device).total - expected) < 1e-9, 'Pause muss beide Bewegungen bis zum Stillstand planen');
  }
});

// ---------- Füllmodus-Lücken: Reihenfolge, Überfahrweg-Schalter, Rampe, Flutfüllung ----------

// Gravurläufe je Zeile: aufeinanderfolgende Laserbewegungen gleicher Y-Position gehören zu einer Zeile
const fillRowsOf = (mv: Moves) => {
  const rows: { y: number; n: number; mid: number[] }[] = [];
  for (let i = 0; i < mv.n; i++) {
    if (!(mv.s[i] > 0 && mv.cls[i] === MOVE_ENGRAVE)) continue;
    const last = rows[rows.length - 1];
    if (!last || Math.abs(mv.y[i] - last.y) > 1e-9) rows.push({ y: mv.y[i], n: 0, mid: [] });
    const r = rows[rows.length - 1];
    r.n++;
    r.mid.push(mv.x[i]);
  }
  for (const r of rows) r.mid = [r.mid.reduce((a, b) => a + b, 0) / r.mid.length];
  return rows;
};
// Zeilen-Reihenfolge: höchstens ein Wechsel zwischen zwei X-Bereichen (kein Hin-und-her zwischen Formen)
const clusteredByX = (rows: { mid: number[] }[], cut: number) => {
  const side = rows.map((r) => (r.mid[0] < cut ? 0 : 1));
  return side.filter((v, i) => i === 0 || v !== side[i - 1]).length <= 2;
};
const travelLen = (mv: Moves) => {
  let l = 0;
  for (let i = 1; i < mv.n; i++) if (mv.s[i] === 0) l += Math.hypot(mv.x[i] - mv.x[i - 1], mv.y[i] - mv.y[i - 1]);
  return l;
};
const engraveLen = (mv: Moves) => {
  let l = 0;
  for (let i = 1; i < mv.n; i++) if (mv.s[i] > 0 && mv.cls[i] === MOVE_ENGRAVE) l += Math.hypot(mv.x[i] - mv.x[i - 1], mv.y[i] - mv.y[i - 1]);
  return l;
};

await test('Füllreihenfolge: einzeln füllt jede Form am Stück, alles zusammen zeilenweise übergreifend', async () => {
  const objs = [square(100, 100, 10, 1), square(200, 100, 10, 2)];
  const patch = { mode: 'fill' as const, speed: 3000, power: 30, interval: 1 };
  const all = fillRowsOf((await cutJob(objs, patch)).moves);
  assert.ok(all.length > 0 && all.every((r) => r.n === 2), `jede Zeile trifft beide Formen: ${JSON.stringify(all.map((r) => r.n))}`);
  const shape = fillRowsOf((await cutJob(objs, { ...patch, fillOrder: 'shape' as const })).moves);
  assert.ok(shape.length > 0 && shape.every((r) => r.n === 1), `jede Zeile genau eine Form: ${JSON.stringify(shape.map((r) => r.n))}`);
  assert.ok(clusteredByX(shape, 150), 'kein Pendeln zwischen den Formen');
  // Gleiche Fläche, nur andere Reihenfolge
  assert.ok(Math.abs(engraveLen((await cutJob(objs, patch)).moves) - engraveLen((await cutJob(objs, { ...patch, fillOrder: 'shape' as const })).moves)) < 1e-6);
});

await test('Füllreihenfolge: gruppenweise hält die Gruppe zusammen, Ungruppiertes gemeinsam', async () => {
  const g1a: Obj = { id: 11, m: [1, 0, 0, 1, 100, 100], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never };
  const g1b: Obj = { id: 12, m: [1, 0, 0, 1, 115, 100], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never };
  const solo: Obj = { id: 13, m: [1, 0, 0, 1, 300, 100], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never };
  const grp: Obj = { id: 10, m: [1, 0, 0, 1, 0, 0], layer: 1, shape: { kind: 'group', children: [g1a, g1b] } };
  const patch = { mode: 'fill' as const, speed: 3000, power: 30, interval: 1 };
  // Form für Form: überall genau ein Lauf je Zeile
  const shape = fillRowsOf((await cutJob([grp, solo], { ...patch, fillOrder: 'shape' as const })).moves);
  assert.ok(shape.every((r) => r.n === 1), JSON.stringify(shape.map((r) => r.n)));
  // Gruppenweise: die Gruppenzeilen treffen beide Gruppenformen (2 Läufe), Rest einzeln, kein Pendeln
  const group = fillRowsOf((await cutJob([grp, solo], { ...patch, fillOrder: 'group' as const })).moves);
  assert.ok(group.some((r) => r.n === 2), `Gruppe gemeinsam: ${JSON.stringify(group.map((r) => r.n))}`);
  assert.ok(group.every((r) => r.n <= 2), JSON.stringify(group.map((r) => r.n)));
  assert.ok(clusteredByX(group, 200), 'Gruppe am Stück, kein Pendeln zum Einzelnen');
});

await test('Überfahrweg aus: kein An-/Auslauf, gleiche Gravurlänge', async () => {
  const objs = [square()];
  const patch = { mode: 'fill' as const, speed: 6000, power: 30, interval: 1, overscan: 10 };
  const withOv = (await cutJob(objs, patch)).moves;
  const without = (await cutJob(objs, { ...patch, overscanOn: false })).moves;
  assert.ok(travelLen(without) < travelLen(withOv) - 1, `Leerfahrt ${travelLen(without)} < ${travelLen(withOv)}`);
  assert.ok(Math.abs(engraveLen(without) - engraveLen(withOv)) < 1e-6, 'Gravur unverändert');
  // Schalter an (auch ohne explizites Feld) = bisheriges Verhalten
  const legacy = (await cutJob(objs, { ...patch, overscanOn: undefined as never })).moves;
  assert.ok(sameMoves(legacy, withOv, { x: 0, y: 0 }), 'ohne Schalter wie bisher');
});

await test('Leistungsrampe im Füllmodus: hochfahren an Lochkanten, außen nur mit Schalter', async () => {
  const frame: Obj[] = [
    { id: 1, m: [1, 0, 0, 1, 100, 100], layer: 1, shape: { kind: 'rect', w: 20, h: 20, r: 0 } as never },
    { id: 2, m: [1, 0, 0, 1, 105, 105], layer: 1, shape: { kind: 'rect', w: 10, h: 10, r: 0 } as never },
  ];
  const ramp = { enabled: true, length: 2, angle: 45, ends: false, inFill: true, outerEdge: false };
  const patch = { mode: 'fill' as const, speed: 3000, power: 80, minPower: 20, interval: 1, ramp };
  const mv = (await cutJob(frame, patch)).moves;
  const sVals = new Set<number>();
  for (let i = 0; i < mv.n; i++) if (mv.s[i] > 0 && mv.cls[i] === MOVE_ENGRAVE) sVals.add(Math.round(mv.s[i] * 1000) / 1000);
  assert.ok(sVals.has(0.8), 'volle Leistung in der Mitte');
  assert.ok([...sVals].some((v) => v > 0.2 && v < 0.8), `Rampe an den Lochkanten: ${JSON.stringify([...sVals])}`);
  // Ohne Füllmodus-Rampe: überall volle Leistung
  const plain = (await cutJob(frame, { ...patch, ramp: { ...ramp, inFill: false } })).moves;
  const plainS = new Set<number>();
  for (let i = 0; i < plain.n; i++) if (plain.s[i] > 0 && plain.cls[i] === MOVE_ENGRAVE) plainS.add(Math.round(plain.s[i] * 1000) / 1000);
  assert.deepEqual([...plainS], [0.8]);
  // Lochlose Form ohne Außenkanten-Schalter: keine Rampe (alle Kanten außen)
  const solid = (await cutJob([square()], patch)).moves;
  const solidS = new Set<number>();
  for (let i = 0; i < solid.n; i++) if (solid.s[i] > 0 && solid.cls[i] === MOVE_ENGRAVE) solidS.add(Math.round(solid.s[i] * 1000) / 1000);
  assert.deepEqual([...solidS], [0.8], 'außen bleibt voll ohne Schalter');
  // Mit Außenkanten-Schalter: Rampe auch dort
  const outer = (await cutJob([square()], { ...patch, ramp: { ...ramp, outerEdge: true } })).moves;
  const outerS = new Set<number>();
  for (let i = 0; i < outer.n; i++) if (outer.s[i] > 0 && outer.cls[i] === MOVE_ENGRAVE) outerS.add(Math.round(outer.s[i] * 1000) / 1000);
  assert.ok([...outerS].some((v) => v > 0.2 && v < 0.8), `Rampe auch außen: ${JSON.stringify([...outerS])}`);
});

await test('Flutfüllung: gleiche Fläche, weniger Leerfahrt ohne Bidirektional', async () => {
  const frame: Obj[] = [
    { id: 1, m: [1, 0, 0, 1, 100, 100], layer: 1, shape: { kind: 'rect', w: 20, h: 10, r: 0 } as never },
    { id: 2, m: [1, 0, 0, 1, 108, 102], layer: 1, shape: { kind: 'rect', w: 4, h: 6, r: 0 } as never },
  ];
  // Ohne Bidirektional fährt jede Zeile links→rechts; die Flutfüllung kettet stattdessen
  // nächstliegende Läufe (Seiten herunter/hoher) und spart die Rückfahrten über die volle Breite.
  const patch = { mode: 'fill' as const, speed: 3000, power: 30, interval: 1, bidirectional: false };
  const shape = (await cutJob(frame, { ...patch, fillOrder: 'shape' as const })).moves;
  const flood = (await cutJob(frame, { ...patch, floodFill: true })).moves;
  // Gleiche Gravurmenge, jeder Lauf genau einmal …
  assert.ok(Math.abs(engraveLen(flood) - engraveLen(shape)) < 1e-6, 'Gravur unverändert');
  const count = (mv: Moves) => {
    let n = 0;
    for (let i = 0; i < mv.n; i++) if (mv.s[i] > 0 && mv.cls[i] === MOVE_ENGRAVE) n++;
    return n;
  };
  assert.equal(count(flood), count(shape), 'jeder Lauf genau einmal');
  // … aber deutlich weniger Leerfahrt
  assert.ok(travelLen(flood) < travelLen(shape) - 10, `Leerfahrt ${travelLen(flood)} < ${travelLen(shape)}`);
});

await test('Flutfüllung füllt Form für Form und bündelt ohne Bidirektional die Richtung', async () => {
  const objs = [square(100, 100, 10, 1), square(200, 100, 10, 2)];
  const patch = { mode: 'fill' as const, speed: 3000, power: 30, interval: 1 };
  const flood = (await cutJob(objs, { ...patch, floodFill: true })).moves;
  // Kein Pendeln: Laufmitten in Emissionsreihenfolge wechseln höchstens einmal die Seite
  // (fillRowsOf taugt hier nicht: Bs erste Zeile teilt sich das Y mit As letzter).
  const mids: number[] = [];
  for (let i = 1; i < flood.n; i++) {
    if (flood.s[i] > 0 && flood.cls[i] === MOVE_ENGRAVE) mids.push((flood.x[i] + flood.x[i - 1]) / 2);
  }
  assert.ok(mids.length > 0, 'Läufe vorhanden');
  const side = mids.map((x) => (x < 150 ? 0 : 1));
  assert.ok(side.filter((v, i) => i === 0 || v !== side[i - 1]).length <= 2, 'Form für Form, kein Pendeln');
  // Gleiche Fläche wie Einzel-Reihenfolge
  const shape = (await cutJob(objs, { ...patch, fillOrder: 'shape' as const })).moves;
  assert.ok(Math.abs(engraveLen(flood) - engraveLen(shape)) < 1e-6, 'Gravur unverändert');
  // Ohne Bidirektional: alle Läufe in Leserichtung (kein Gegenfahren)
  const uni = (await cutJob(objs, { ...patch, floodFill: true, bidirectional: false })).moves;
  for (let i = 1; i < uni.n; i++) {
    if (uni.s[i] > 0 && uni.cls[i] === MOVE_ENGRAVE) assert.ok(uni.x[i] >= uni.x[i - 1] - 1e-9, 'eine Richtung');
  }
});

await test('Linienmodus: Text mit Konturverstärkung ergibt zwei geschlossene Konturen je Durchgang', async () => {
  const c = Math.SQRT1_2;
  const obj = {
    id: 1, m: [c, c, -c, c, 30, 30], layer: 1,
    shape: {
      kind: 'text', text: 'O', font: 'Roboto', size: 10, align: 'left', hSpace: 0, vSpace: 0, bold: false, italic: false,
      embolden: { value: 0.2, unit: 'mm' },
    },
  } satisfies Obj;
  const inp = {
    doc: loadDoc({ bed: { w: 100, h: 100 }, objs: [obj], layers: {} }),
    layer: (i: number) => ({ ...defaultLayer(i), passes: 2, mode: 'line' as const }),
    imgLayer: () => defaultImageLayer(),
    device: { ...newDevice({ fw: 'fluidnc' }), startFrom: 'absolute' as const, returnHome: false },
  };
  const buf = Uint8Array.from(readFileSync('node_modules/@fontsource/roboto/files/roboto-latin-400-normal.woff')).buffer;
  const path2D = globalThis.Path2D;
  globalThis.Path2D ??= class {
    moveTo() {}
    lineTo() {}
    bezierCurveTo() {}
    closePath() {}
  } as typeof Path2D;
  const [job, preview, baseline] = await withFonts([{ family: 'Roboto', bold: false, italic: false, buf }], async () => {
    const plain = { ...obj, shape: { ...obj.shape, embolden: { value: 0, unit: 'mm' } } };
    const doc = loadDoc({ bed: inp.doc.bed, objs: [plain], layers: {} });
    const createElement = document.createElement;
    document.createElement = (() => ({ getContext: () => ({ measureText: () => ({ width: 60 }) }) })) as unknown as typeof createElement;
    try {
      return [await buildJob(inp), await buildJob({ ...inp, forPreview: true }), await buildJob({ ...inp, doc })];
    } finally {
      document.createElement = createElement;
    }
  }).finally(() => { globalThis.Path2D = path2D; });
  const { moves } = job;
  assert.ok(sameMoves(preview.moves, moves, job.offset));
  assert.ok(job.bounds && baseline.bounds);
  const widthGrowth = (job.bounds.x1 - job.bounds.x0) - (baseline.bounds.x1 - baseline.bounds.x0);
  const heightGrowth = (job.bounds.y1 - job.bounds.y0) - (baseline.bounds.y1 - baseline.bounds.y0);
  assert.ok(Math.abs(widthGrowth - 0.4) < 0.04, `Breitenzuwachs: ${widthGrowth} mm; Höhenzuwachs: ${heightGrowth} mm`);
  assert.ok(Math.abs(heightGrowth - 0.4) < 0.04, `Höhenzuwachs: ${heightGrowth} mm`);
  let contours = 0;
  for (let i = 1; i < moves.n; i++) {
    if (moves.cls[i] !== MOVE_CUT || moves.cls[i - 1] === MOVE_CUT) continue;
    const start = i - 1;
    while (i + 1 < moves.n && moves.cls[i + 1] === MOVE_CUT) i++;
    assert.ok(Math.hypot(moves.x[i] - moves.x[start], moves.y[i] - moves.y[start]) < 0.001);
    contours++;
  }
  assert.equal(contours, 4);
});

await test('Migration: alte Dateien bekommen Füllmodus-Standardwerte', () => {
  const old = { ...defaultLayer(1), mode: 'fill' as const } as Record<string, unknown>;
  for (const k of ['fillOrder', 'floodFill', 'overscanOn']) delete old[k];
  (old.ramp as Record<string, unknown>).inFill = undefined;
  (old.ramp as Record<string, unknown>).outerEdge = undefined;
  const L = normalizeLayer(old as never as Layer);
  assert.equal(L.fillOrder, 'all');
  assert.equal(L.floodFill, false);
  assert.equal(L.overscanOn, true);
  assert.equal(L.ramp.inFill, false);
  assert.equal(L.ramp.outerEdge, false);
  // Überfahrweg 0 hieß aus (Schalter gab es noch nicht)
  const zeroOld = { ...defaultLayer(1), mode: 'fill' as const, overscan: 0 } as Record<string, unknown>;
  delete zeroOld.overscanOn;
  const zero = normalizeLayer(zeroOld as never as Layer);
  assert.equal(zero.overscanOn, false);
});

if (failed) {
  console.log(`${failed} Test(s) fehlgeschlagen`);
  process.exit(1);
}
