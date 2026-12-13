// Tests for axis calibration (measuring pattern, squareness, steps per mm). Run: npm run test:axiscal
import './core-fixtures-env';
import { strict as assert } from 'node:assert';
import { buildJob, estimate, newDevice, writeGCode } from '../src/gcode';
import { defaultImageLayer } from '../src/model';
import { buildAxisCalDoc, cleanAxisCalOptions, defaultAxisCalOptions, diagonal, fitToBed, squareness, stepsFactor } from '../src/axiscal';
import { distanceError, distanceOk, emptyFacts, parseFluidConfig, stepsFix } from '../src/setup';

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

const bed = { w: 400, h: 300 };
const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≠ ${b}`);

await test('Pattern: cross centres exactly lenX / lenY apart, lower left corner at (x, y)', async () => {
  const o = { ...defaultAxisCalOptions(), lenX: 200, lenY: 150, cross: 10, x: 20, y: 30, labels: false };
  const { doc, bounds } = buildAxisCalDoc(o, bed, 'sans-serif');
  assert.equal(doc.objs.length, 8);
  assert.deepEqual(bounds, { x: 20, y: 300 - 30 - 160, w: 210, h: 160 });
  const device = { ...newDevice({ fw: 'grbl' }), bedW: 400, bedH: 300, startFrom: 'absolute' as const, returnHome: false };
  const job = await buildJob({ doc, layer: (i) => doc.layers[i], imgLayer: () => defaultImageLayer(), device });
  assert.equal(job.warnings.length, 0, job.warnings.join('; '));
  const g = writeGCode(job, device, estimate(job.moves, device)).lines;
  // Burned arms (G1, modal X/Y): their midpoints are the cross centres, 200 mm apart in X and 150 mm in Y
  let x = 0, y = 0;
  const segs: string[] = [];
  for (const l of g) {
    const px = x, py = y;
    const mx = / X(-?[\d.]+)/.exec(l), my = / Y(-?[\d.]+)/.exec(l);
    if (mx) x = +mx[1];
    if (my) y = +my[1];
    if (l.startsWith('G1')) segs.push(`${(px + x) / 2},${(py + y) / 2}`);
  }
  const centres = [...new Set(segs)].sort();
  assert.deepEqual(centres, ['225,185', '225,35', '25,185', '25,35']);
});

await test('Pattern: labels on their own layer, inside the rectangle', () => {
  const o = { ...defaultAxisCalOptions(), lenX: 100, lenY: 100, cross: 10, x: 10, y: 10, labels: true, labelSize: 4 };
  const { doc, bounds } = buildAxisCalDoc(o, bed, 'sans-serif');
  const texts = doc.objs.filter((ob) => ob.shape.kind === 'text');
  assert.equal(texts.length, 4);
  assert.ok(texts.every((ob) => ob.layer === 1));
  for (const ob of texts) {
    const [x, y] = [ob.m[4], ob.m[5]];
    assert.ok(x > bounds.x && x < bounds.x + bounds.w && y > bounds.y && y < bounds.y + bounds.h);
  }
});

await test('Options are clamped; fit to bed', () => {
  const o = cleanAxisCalOptions({ lenX: 5, lenY: 'x', power: 200, labels: false });
  assert.equal(o.lenX, 20);
  assert.equal(o.lenY, defaultAxisCalOptions().lenY);
  assert.equal(o.power, 100);
  assert.equal(o.labels, false);
  const f = fitToBed(defaultAxisCalOptions(), { w: 365, h: 305 });
  assert.deepEqual([f.lenX, f.lenY, f.x, f.y], [330, 270, 10, 10]);
  assert.ok(f.lenX + f.cross + f.x <= 365 - 10);
});

await test('Distance tolerance: 0.4 % is not correct any more', () => {
  assert.equal(distanceOk(100, 99.6), false);
  assert.equal(distanceOk(50, 49.8), false);
  assert.equal(distanceOk(200, 199.95), true);
  assert.equal(distanceOk(50, 50.05), true);
  near(distanceError(200, 199.2), -0.4);
});

await test('Steps per mm: GRBL, Marlin and FluidNC', () => {
  const grbl = { ...emptyFacts(), fw: 'grbl' as const, grbl: { 100: 80, 101: 80 } };
  const r = stepsFix('y', 200, 199.2, grbl)!;
  assert.equal(r.steps, 80.321);
  assert.deepEqual(r.fix?.send, ['$101=80.321']);
  assert.deepEqual(r.fix?.undo, ['$101=80']);
  const fluid = parseFluidConfig(['axes:', '  x:', '    steps_per_mm: 80.000', '  y:', '    steps_per_mm: 80.000']);
  const f = stepsFix('y', 200, 199.2, { ...emptyFacts(), fw: 'fluidnc', fluid, fluidFile: 'e6.yaml' })!;
  assert.deepEqual(f.fix?.send, ['$/axes/y/steps_per_mm=80.321', '$CD=e6.yaml']);
  assert.deepEqual(f.fix?.undo, ['$/axes/y/steps_per_mm=80.000', '$CD=e6.yaml']);
  // Smoothieware: value known nowhere, no command
  assert.equal(stepsFix('x', 200, 199.2, { ...emptyFacts(), fw: 'smoothie' }), null);
  near(stepsFactor(200, 199.2), 1.004016);
});

await test('Squareness from the diagonals', () => {
  const a = 200, b = 200;
  assert.deepEqual(squareness(a, b, diagonal({ lenX: a, lenY: b }), diagonal({ lenX: a, lenY: b })), { shift: 0, deg: 0 });
  // Y side leans 0.5 mm to the right over 200 mm: C = (0.5, 200), D = (200.5, 200)
  const ad = Math.hypot(200.5, 200), bc = Math.hypot(199.5, 200);
  const s = squareness(a, Math.hypot(0.5, 200), ad, bc)!;
  near(s.shift, 0.5, 0.002);
  near(s.deg, (Math.atan2(0.5, 200) * 180) / Math.PI, 0.002);
  assert.ok(squareness(a, -1, ad, bc) === null);
  assert.ok(squareness(200, 200, 300, 200) === null, 'absurd values are rejected');
});

if (failed) {
  console.log(`${failed} failed`);
  process.exit(1);
}
console.log('all passed');
