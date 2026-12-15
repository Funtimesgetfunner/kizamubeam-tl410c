// Regressionstests der Vorschau-Abspiellogik: Prozessarten, Glättung, Pausen, Zeitmarken.
// Aufruf: npm run test:preview-playback
import './core-fixtures-env';
import { strict as assert } from 'node:assert';
import { estimate, Moves, newDevice } from '../src/gcode';
import { advancePlayback, analyzePlayback, computeFactors, PROCESS_CUT, PROCESS_ENGRAVE, PROCESS_TRAVEL, type PlaybackAnalysis, type PlaybackSettings } from '../src/previewPlayback';
import { drawPlannedStarts, drawPreviewHead, START_MARKER_DENSE_N } from '../src/previewRender';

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

const near = (a: number, b: number, msg?: string) => assert.ok(Math.abs(a - b) < 1e-9, `${msg ?? ''} ${a} != ${b}`);

function fixture() {
  const mv = new Moves();
  const t: number[] = [];
  let x = 0;
  const add = (cls: number, dt: number, layer: number, s = cls === PROCESS_TRAVEL ? 0 : 0.5) => {
    x += 1;
    mv.push(x, 0, cls === PROCESS_TRAVEL ? 0 : 1000, s, layer, cls);
    t.push((t.at(-1) ?? 0) + dt);
  };
  add(PROCESS_ENGRAVE, 2, 0);
  add(PROCESS_ENGRAVE, 2, 0);
  add(PROCESS_TRAVEL, 2, 0);
  add(PROCESS_CUT, 2, 1);
  add(PROCESS_CUT, 2, 1);
  return { mv, est: { t: Float64Array.from(t), total: 10, cutLength: 0, rapidLength: 0 } };
}

const settings = (patch: Partial<PlaybackSettings> = {}): PlaybackSettings => ({ engrave: 50, cut: 10, smooth: false, target: 20, ...patch });

await test('Prozesszeiten trennen Gravieren, Schneiden und Leerweg', () => {
  const { mv, est } = fixture();
  const a = analyzePlayback(mv, est, settings());
  near(a.processTimes.engrave, 4);
  near(a.processTimes.travel, 2);
  near(a.processTimes.cut, 4);
  near(a.processTimes.engrave + a.processTimes.travel + a.processTimes.cut, est.total);
});

await test('Verfahrwege erben die vorige Prozessart', () => {
  const { mv, est } = fixture();
  const a = analyzePlayback(mv, est, settings());
  assert.equal(a.segmentProcess[2], PROCESS_ENGRAVE);
});

await test('Layerzeiten und Anteile in Layerreihenfolge', () => {
  const { mv, est } = fixture();
  const a = analyzePlayback(mv, est, settings());
  assert.deepEqual(a.layerTimes.map((l) => l.layer), [0, 1]);
  near(a.layerTimes[0].seconds, 6);
  near(a.layerTimes[0].share, 0.6);
  near(a.layerTimes[1].seconds, 4);
  near(a.layerTimes[1].share, 0.4);
});

await test('Zeitmarke am Layerwechsel mit Prozessartwechsel', () => {
  const { mv, est } = fixture();
  const a = analyzePlayback(mv, est, settings());
  assert.equal(a.markers.length, 1);
  near(a.markers[0].time, 6);
  assert.equal(a.markers[0].layer, 1);
  assert.equal(a.markers[0].process, PROCESS_CUT);
  assert.equal(a.markers[0].change, true);
});

await test('Zeitmarke nennt die erste Arbeitsart des Layers nach dem Eilgang', () => {
  const mv = new Moves();
  const t: number[] = [];
  let x = 0;
  const add = (cls: number, dt: number, layer: number) => {
    x += 1;
    mv.push(x, 0, cls === PROCESS_TRAVEL ? 0 : 1000, cls === PROCESS_TRAVEL ? 0 : 0.5, layer, cls);
    t.push((t.at(-1) ?? 0) + dt);
  };
  add(PROCESS_ENGRAVE, 2, 0);
  add(PROCESS_ENGRAVE, 2, 0);
  add(PROCESS_TRAVEL, 1, 0);
  add(PROCESS_TRAVEL, 1, 1);
  add(PROCESS_CUT, 2, 1);
  add(PROCESS_TRAVEL, 1, 2);
  add(PROCESS_ENGRAVE, 2, 2);
  const est = { t: Float64Array.from(t), total: 11, cutLength: 0, rapidLength: 0 };
  const a = analyzePlayback(mv, est, settings());
  assert.deepEqual(a.markers.map((m) => [m.layer, m.process, m.change]), [
    [1, PROCESS_CUT, true],
    [2, PROCESS_ENGRAVE, true],
  ]);
  near(a.markers[0].time, 5);
});

await test('Layer ohne Arbeitsbewegung bekommt keine Zeitmarke', () => {
  const mv = new Moves();
  const t: number[] = [];
  let x = 0;
  const add = (cls: number, dt: number, layer: number) => {
    x += 1;
    mv.push(x, 0, cls === PROCESS_TRAVEL ? 0 : 1000, cls === PROCESS_TRAVEL ? 0 : 0.5, layer, cls);
    t.push((t.at(-1) ?? 0) + dt);
  };
  add(PROCESS_ENGRAVE, 2, 0);
  add(PROCESS_TRAVEL, 2, 1);
  add(PROCESS_CUT, 2, 2);
  const est = { t: Float64Array.from(t), total: 6, cutLength: 0, rapidLength: 0 };
  const a = analyzePlayback(mv, est, settings());
  assert.deepEqual(a.markers.map((m) => m.layer), [2]);
  assert.equal(a.markers[0].change, true);
});

await test('Reiner Schneidjob nutzt den Schneidfaktor schon für die Anfahrt', () => {
  const mv = new Moves();
  const t: number[] = [];
  let x = 0;
  const add = (cls: number, dt: number, layer: number) => {
    x += 1;
    mv.push(x, 0, cls === PROCESS_TRAVEL ? 0 : 1000, cls === PROCESS_TRAVEL ? 0 : 0.5, layer, cls);
    t.push((t.at(-1) ?? 0) + dt);
  };
  add(PROCESS_TRAVEL, 1, 0);
  add(PROCESS_CUT, 4, 0);
  add(PROCESS_TRAVEL, 1, 0);
  const est = { t: Float64Array.from(t), total: 6, cutLength: 0, rapidLength: 0 };
  const a = analyzePlayback(mv, est, settings());
  assert.equal(a.segmentProcess[0], PROCESS_CUT);
  assert.equal(a.segmentProcess[2], PROCESS_CUT);
  const r = advancePlayback(mv, est, a, 0, 0.5, true);
  near(r.time, 5);
  assert.equal(r.paused, false);
});

await test('Sublayer trennen Zeiten und Marken im selben Layer', () => {
  const mv = new Moves();
  const t: number[] = [];
  let x = 0;
  const add = (cls: number, dt: number, layer: number, sub: number) => {
    x += 1;
    mv.push(x, 0, cls === PROCESS_TRAVEL ? 0 : 1000, cls === PROCESS_TRAVEL ? 0 : 0.5, layer, cls, sub);
    t.push((t.at(-1) ?? 0) + dt);
  };
  add(PROCESS_ENGRAVE, 2, 0, -1);
  add(PROCESS_TRAVEL, 1, 0, 0);
  add(PROCESS_CUT, 2, 0, 0);
  add(PROCESS_CUT, 2, 0, 1);
  const est = { t: Float64Array.from(t), total: 7, cutLength: 0, rapidLength: 0 };
  const a = analyzePlayback(mv, est, settings());
  // Zeiten je (Layer, Sublayer): Haupt, Sub 0 (inkl. Anfahrt), Sub 1
  assert.deepEqual(a.layerTimes.map((l) => [l.layer, l.sub]), [[0, -1], [0, 0], [0, 1]]);
  near(a.layerTimes[0].seconds, 2);
  near(a.layerTimes[1].seconds, 3);
  near(a.layerTimes[2].seconds, 2);
  // Marken je Bearbeitungswechsel, mit Sublayer-Zuordnung
  assert.deepEqual(a.markers.map((m) => [m.layer, m.sub, m.process]), [[0, 0, PROCESS_CUT], [0, 1, PROCESS_CUT]]);
  assert.equal(a.markers[0].change, true);
  assert.equal(a.markers[1].change, false);
});

await test('Traditionelle Faktoren kommen aus den Reglern', () => {
  const a = computeFactors({ engrave: 4, cut: 4, travel: 2 }, settings({ engrave: 50, cut: 10 }));
  assert.deepEqual(a, { engrave: 50, cut: 10 });
});

await test('Glättung rafft längere Prozessarten auf das Ziel', () => {
  assert.deepEqual(computeFactors({ engrave: 4, cut: 4, travel: 2 }, settings({ smooth: true, target: 2 })), { engrave: 2, cut: 2 });
  assert.deepEqual(computeFactors({ engrave: 120, cut: 20, travel: 5 }, settings({ smooth: true, target: 20 })), { engrave: 6, cut: 1 });
});

await test('Glättung verlangsamt nie und begrenzt den Faktor', () => {
  assert.deepEqual(computeFactors({ engrave: 4, cut: 4, travel: 0 }, settings({ smooth: true, target: 20 })), { engrave: 1, cut: 1 });
  assert.deepEqual(computeFactors({ engrave: 4, cut: 4, travel: 0 }, settings({ smooth: true, target: 0.001 })), { engrave: 1000, cut: 1000 });
  assert.deepEqual(computeFactors({ engrave: 0, cut: 0, travel: 2 }, settings({ smooth: true, target: 20 })), { engrave: 1, cut: 1 });
});

await test('Abspielen rückt mit dem Faktor der aktuellen Prozessart vor', () => {
  const { mv, est } = fixture();
  const a = analyzePlayback(mv, est, settings({ engrave: 2, cut: 2 }));
  near(advancePlayback(mv, est, a, 0, 2.5, false).time, 5);
  assert.equal(advancePlayback(mv, est, a, 0, 2.5, false).paused, false);
});

await test('Opt-in-Pause stoppt genau am Wechsel der Prozessart', () => {
  const { mv, est } = fixture();
  const a = analyzePlayback(mv, est, settings({ engrave: 2, cut: 2 }));
  const r = advancePlayback(mv, est, a, 3, 3, true);
  assert.equal(r.paused, true);
  near(r.time, 6);
});

await test('Ohne Pause läuft der Wechsel durch', () => {
  const { mv, est } = fixture();
  const a = analyzePlayback(mv, est, settings({ engrave: 2, cut: 2 }));
  const r = advancePlayback(mv, est, a, 3, 3, false);
  assert.equal(r.paused, false);
  near(r.time, 9);
});

await test('Fortsetzen an der Pausenzeit pausiert nicht erneut', () => {
  const { mv, est } = fixture();
  const a = analyzePlayback(mv, est, settings({ engrave: 2, cut: 2 }));
  const r = advancePlayback(mv, est, a, 6, 1, true);
  assert.equal(r.paused, false);
  near(r.time, 8);
});

await test('Bewegungen ohne Prozessmarke gelten als Gravieren', () => {
  const mv = new Moves();
  mv.push(1, 0, 1000, 0.4, 0);
  mv.push(2, 0, 0, 0, 0);
  const est = { t: Float64Array.from([2, 4]), total: 4, cutLength: 0, rapidLength: 0 };
  const a = analyzePlayback(mv, est, settings());
  near(a.processTimes.engrave, 2);
  near(a.processTimes.travel, 2);
  assert.equal(a.segmentProcess[0], PROCESS_ENGRAVE);
});

await test('Kein Zeitmarker am Jobanfang und bei leerer Schätzung', () => {
  const { mv, est } = fixture();
  assert.ok(analyzePlayback(mv, est, settings()).markers.every((m) => m.time > 0));
  const empty = new Moves();
  const a = analyzePlayback(empty, { t: new Float64Array(), total: 0, cutLength: 0, rapidLength: 0 }, settings({ smooth: true }));
  assert.deepEqual(a.markers, []);
  assert.deepEqual(a.factors, { engrave: 1, cut: 1 });
  assert.deepEqual(advancePlayback(empty, { t: new Float64Array(), total: 0, cutLength: 0, rapidLength: 0 }, a, 0, 1, true), { time: 0, paused: false });
});

await test('Analyse verändert die Bewegungen nicht', () => {
  const { mv, est } = fixture();
  const before = {
    x: [...mv.x.slice(0, mv.n)], y: [...mv.y.slice(0, mv.n)], s: [...mv.s.slice(0, mv.n)],
    f: [...mv.f.slice(0, mv.n)], layer: [...mv.layer.slice(0, mv.n)], cls: [...mv.cls.slice(0, mv.n)],
  };
  analyzePlayback(mv, est, settings({ smooth: true, target: 2 }));
  assert.deepEqual({ x: [...mv.x.slice(0, mv.n)], y: [...mv.y.slice(0, mv.n)], s: [...mv.s.slice(0, mv.n)], f: [...mv.f.slice(0, mv.n)], layer: [...mv.layer.slice(0, mv.n)], cls: [...mv.cls.slice(0, mv.n)] }, before);
});

await test('Pause am Wechsel innerhalb eines Layers', () => {
  const mv = new Moves();
  mv.push(1, 0, 1000, 0.5, 0, PROCESS_ENGRAVE);
  mv.push(2, 0, 1500, 0.9, 0, PROCESS_CUT);
  const est = { t: Float64Array.from([1, 2]), total: 2, cutLength: 0, rapidLength: 0 };
  const a = analyzePlayback(mv, est, settings({ engrave: 1, cut: 1 }));
  const r = advancePlayback(mv, est, a, 0, 2, true);
  assert.equal(r.paused, true);
  near(r.time, 1);
  assert.equal(a.markers.length, 0, 'kein Layerwechsel');
});

await test('Glättungsfaktoren wirken auf die Abspielzeit', () => {
  const { mv, est } = fixture();
  const a: PlaybackAnalysis = analyzePlayback(mv, est, settings({ smooth: true, target: 2 }));
  near(a.factors.engrave, 2);
  near(a.factors.cut, 2);
  near(advancePlayback(mv, est, a, 0, 2, false).time, 4);
});

await test('Pausen laufen in der Vorschau in Echtzeit', () => {
  const mv = new Moves();
  mv.push(1, 0, 1000, 0.5, 0, PROCESS_CUT);
  mv.push(2, 0, 1000, 0.5, 0, PROCESS_CUT);
  mv.push(3, 0, 1000, 0.5, 0, PROCESS_CUT);
  mv.dwell[1] = 2;
  // Bewegung je 2 s, Pause (2 s) vor Bewegung 1: dwell [2,4], Bewegung [4,6]
  const est = { t: Float64Array.from([2, 6, 8]), total: 8, cutLength: 0, rapidLength: 0 };
  const a = analyzePlayback(mv, est, settings());
  // Mitten in der Pause: 1 echte Sekunde rückt genau 1 s vor, trotz Schnittfaktor 10
  near(advancePlayback(mv, est, a, 2.5, 1, false).time, 3.5);
  // 0,6 echte Sekunden ab 3,5: 0,5 s Pause + 0,1 s Bewegung im Faktor 10
  near(advancePlayback(mv, est, a, 3.5, 0.6, false).time, 5);
});

await test('Endpause verbraucht Echtzeit auch nach der letzten Bewegung', () => {
  const mv = new Moves();
  mv.push(10, 0, 600, 0.5, 1, PROCESS_CUT);
  mv.dwellTrailing = { sec: 5, s: 0 };
  const est = estimate(mv, newDevice({ fw: 'grbl' }));
  const a = analyzePlayback(mv, est, settings());
  const end = est.t[0];
  near(advancePlayback(mv, est, a, end + 1, 0.01, false).time, end + 1.01);
  near(advancePlayback(mv, est, a, end - 0.1, 0.11, false).time, end + 0.1);
  near(advancePlayback(mv, est, a, est.total - 0.01, 1, false).time, est.total);
});

await test('Ruida spielt keine nicht ausgegebenen Schnittpausen ab', () => {
  const mv = new Moves();
  mv.push(10, 0, 600, 0.5, 1, PROCESS_CUT);
  const device = newDevice({ fw: 'ruida' });
  const plain = estimate(mv, device);
  const a0 = analyzePlayback(mv, plain, settings());
  const expected = advancePlayback(mv, plain, a0, 0, 0.05, false).time;
  mv.dwell[0] = 2;
  mv.dwellTrailing = { sec: 3, s: 0 };
  const est = estimate(mv, device);
  near(est.total, plain.total);
  const a = analyzePlayback(mv, est, settings());
  near(advancePlayback(mv, est, a, 0, 0.05, false).time, expected);
});

await test('Canvas-Renderer zeichnet Pausen, Bewegung und Ende mit Zoom, Offset und DPR 2', () => {
  const mv = new Moves();
  mv.x0 = 7;
  mv.y0 = 3;
  mv.push(17, 7, 600, 0.5, 1, PROCESS_CUT);
  mv.dwell[0] = 2;
  mv.dwellTrailing = { sec: 3, s: 0 };
  const view = { z: 2.5, ox: 11, oy: 73 };
  for (const fw of ['grbl', 'ruida'] as const) {
    const est = estimate(mv, newDevice({ fw }));
    const dwell = fw === 'ruida' ? 0 : 2;
    const cases = [
      { name: 'hold', time: dwell / 2, i: 0, point: [57, 131] },
      { name: 'midmotion', time: dwell + (est.t[0] - dwell) / 2, i: 0, point: [82, 121] },
      { name: 'end', time: est.t[0], i: 0, point: [107, 111] },
      { name: 'trailing/end', time: est.total, i: mv.n, point: [107, 111] },
    ];
    for (const sample of cases) {
      const lines: number[][] = [];
      const arcs: number[][] = [];
      const strokes: string[] = [];
      const transforms: number[][] = [];
      let matrix = [1, 0, 0, 1, 0, 0];
      // Canvas double applies only the Canvas 2D matrix; world projection is production code.
      const point = (x: number, y: number) => [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]];
      const context = {
        strokeStyle: '', lineWidth: 0,
        setTransform(...values: number[]) { matrix = values; transforms.push(values); },
        beginPath() {},
        moveTo(x: number, y: number) { lines.push(point(x, y)); },
        lineTo(x: number, y: number) { lines.push(point(x, y)); },
        arc(x: number, y: number, radius: number) { arcs.push([...point(x, y), radius * matrix[0]]); },
        stroke() { strokes.push(this.strokeStyle); },
      };
      const before = JSON.stringify({ view, est, x: [...mv.x], y: [...mv.y], dwell: [...mv.dwell] });
      drawPreviewHead(context as unknown as CanvasRenderingContext2D, mv, est, sample.i, sample.time, view, 2, () => '#123456');
      assert.deepEqual(arcs, [[...sample.point, 10]], `${fw} ${sample.name}: head in device pixels`);
      assert.ok(transforms.every(t => JSON.stringify(t) === '[2,0,0,2,0,0]'), 'DPR must be applied exactly once');
      if (sample.i < mv.n) {
        assert.deepEqual(lines, [[57, 131], sample.point], `${fw} ${sample.name}: partial cut`);
        assert.deepEqual(strokes, ['#123456', '#e02020']);
      } else {
        assert.deepEqual(lines, []);
        assert.deepEqual(strokes, ['#e02020']);
      }
      assert.equal(JSON.stringify({ view, est, x: [...mv.x], y: [...mv.y], dwell: [...mv.dwell] }), before, 'render must not mutate its inputs');
    }
  }
});

await test('Startmarker folgen Zoom, Pan und DPR 2 (nicht nur Identität)', () => {
  const mv = new Moves(10, 20);
  mv.push(20, 30, 1000, 0.5, 0, PROCESS_ENGRAVE);
  mv.push(30, 40, 0, 0, 0, PROCESS_TRAVEL);
  mv.push(40, 50, 1000, 0.5, 1, PROCESS_CUT);
  mv.starts = [0, 2];
  const view = { z: 2.5, ox: 11, oy: 73 };
  const arcs: number[][] = [];
  const strokes: string[] = [];
  const fills: string[] = [];
  const context = {
    setTransform() {},
    beginPath() {},
    moveTo() {},
    arc(x: number, y: number, radius: number) { arcs.push([x, y, radius]); },
    fill() { fills.push(this.fillStyle); },
    stroke() { strokes.push(this.strokeStyle); },
  };
  const before = JSON.stringify({ view, starts: [...mv.starts], x: [...mv.x], y: [...mv.y] });
  drawPlannedStarts(context as unknown as CanvasRenderingContext2D, mv, view, 2, false);
  // starts[0] → Jobstart (10,20), starts[2] → Ende von Bewegung 1 (30,40); Vorschau-y nach oben
  assert.deepEqual(arcs, [[10 * 2.5 + 11, 73 - 20 * 2.5, 3], [30 * 2.5 + 11, 73 - 40 * 2.5, 3]]);
  assert.equal(fills.length, 1, 'ein Füllaufruf für alle Marker');
  assert.equal(strokes.length, 1, 'ein kontrastreicher Rand für alle Marker');
  assert.notEqual(fills[0], strokes[0], 'Füllung hebt sich vom Rand ab');
  assert.equal(JSON.stringify({ view, starts: [...mv.starts], x: [...mv.x], y: [...mv.y] }), before, 'render must not mutate its inputs');
});

await test('Startmarker ohne starts und bei dichten Jobs ohne Überlappung', () => {
  const arcs: number[][] = [];
  const context = {
    setTransform() {}, beginPath() {}, moveTo() {},
    arc(x: number, y: number, radius: number) { arcs.push([x, y, radius]); },
    fill() {}, stroke() {},
  };
  const bare = new Moves();
  drawPlannedStarts(context as unknown as CanvasRenderingContext2D, bare, { z: 1, ox: 0, oy: 0 }, 1, true);
  assert.equal(arcs.length, 0, 'keine starts → keine Marker, kein Absturz');
  const dense = new Moves(0, 0);
  for (let i = 0; i <= START_MARKER_DENSE_N + 10; i++) dense.push(i * 0.1, 0, 1000, 0.5, 0, PROCESS_ENGRAVE);
  dense.starts = dense.x.map((_, i) => i).filter((i) => i < dense.n);
  drawPlannedStarts(context as unknown as CanvasRenderingContext2D, dense, { z: 1, ox: 0, oy: 0 }, 1, true);
  assert.ok(arcs.length < dense.starts.length, `dichte Jobs aggregieren: ${arcs.length} < ${dense.starts.length}`);
  assert.ok(arcs.length > 0, 'dichte Jobs zeigen trotzdem Marker');
});

await test('Startmarker mit eigener Farbe nutzen die gewählte Füllung', () => {
  const mv = new Moves(10, 20);
  mv.push(20, 30, 1000, 0.5, 0, PROCESS_ENGRAVE);
  mv.starts = [0];
  const fills: string[] = [];
  const strokes: string[] = [];
  const context = {
    setTransform() {}, beginPath() {}, moveTo() {},
    arc() {}, fill() { fills.push(this.fillStyle); }, stroke() { strokes.push(this.strokeStyle); },
  };
  drawPlannedStarts(context as unknown as CanvasRenderingContext2D, mv, { z: 1, ox: 0, oy: 0 }, 1, false, '#123456');
  assert.deepEqual(fills, ['#123456'], 'eigene Farbe wird als Füllung genutzt');
  assert.notEqual(strokes[0], fills[0], 'Rand bleibt zur Füllung kontrastreich');
  drawPlannedStarts(context as unknown as CanvasRenderingContext2D, mv, { z: 1, ox: 0, oy: 0 }, 1, true, '#123456');
  assert.deepEqual(fills.slice(-1), ['#123456'], 'eigene Farbe gilt auch auf dunklem Grund');
});

if (failed) {
  console.log(`${failed} Vorschau-Abspieltests fehlgeschlagen`);
  process.exit(1);
}
console.log('Vorschau-Abspieltests: alle bestanden');
