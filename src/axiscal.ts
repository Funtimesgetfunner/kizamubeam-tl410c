// Axis calibration (steps per mm and squareness): a measuring pattern to laser and the evaluation of what
// the person measures on it. DOM-free (tests: npm run test:axiscal); the dialog is axiscalDialog.ts.
// Pattern: four crosses at the corners of a rectangle lenX × lenY. Distances are measured from the centre
// of one cross to the centre of another (or from one edge of a line to the same edge of the other line),
// so the kerf cancels out. The diagonals show whether X and Y are square to each other.
// Like the focus test, the pattern is its own document and never lands on the workspace.
import { CutSettings, defaultCutSettings, defaultTabs, Doc, Layer, newDoc, Obj, translate } from './model';
import { t } from './i18n';

export interface AxisCalOptions {
  /** Distance between the cross centres along X and along Y (mm) */
  lenX: number;
  lenY: number;
  /** Length of each arm of a cross, end to end (mm) */
  cross: number;
  speed: number;
  power: number;
  air: boolean;
  /** Lower left corner of the pattern (incl. half a cross) in machine coordinates (mm) */
  x: number;
  y: number;
  labels: boolean;
  labelSize: number;
}

export function defaultAxisCalOptions(): AxisCalOptions {
  return { lenX: 200, lenY: 200, cross: 10, speed: 1500, power: 20, air: false, x: 10, y: 10, labels: true, labelSize: 4 };
}

/** Stored options filled with defaults and clamped to sensible ranges */
export function cleanAxisCalOptions(s: unknown): AxisCalOptions {
  const d = defaultAxisCalOptions();
  const o = { ...d, ...(s && typeof s === 'object' ? (s as Partial<AxisCalOptions>) : {}) };
  const num = (v: unknown, def: number, min: number, max: number) => (typeof v === 'number' && isFinite(v) ? Math.max(min, Math.min(max, v)) : def);
  return {
    lenX: num(o.lenX, d.lenX, 20, 3000),
    lenY: num(o.lenY, d.lenY, 20, 3000),
    cross: num(o.cross, d.cross, 2, 50),
    speed: num(o.speed, d.speed, 1, 100000),
    power: num(o.power, d.power, 0, 100),
    air: !!o.air,
    x: num(o.x, d.x, -10000, 10000),
    y: num(o.y, d.y, -10000, 10000),
    labels: o.labels !== false,
    labelSize: num(o.labelSize, d.labelSize, 1, 30),
  };
}

/** Largest pattern that fits the bed with the given margin on every side (lengths rounded down to 10 mm) */
export function fitToBed(o: AxisCalOptions, bed: { w: number; h: number }, margin = 10): AxisCalOptions {
  const fit = (bedLen: number) => Math.max(20, Math.floor((bedLen - 2 * margin - o.cross) / 10) * 10);
  return { ...o, lenX: fit(bed.w), lenY: fit(bed.h), x: margin, y: margin };
}

export interface AxisCalDoc {
  doc: Doc;
  /** Whole pattern in document coordinates (mm, y down) */
  bounds: { x: number; y: number; w: number; h: number };
}

const line = (id: number, layer: number, x0: number, y0: number, x1: number, y1: number): Obj => ({
  id, m: translate(0, 0), layer,
  shape: { kind: 'path', subs: [{ nodes: [{ x: x0, y: y0 }, { x: x1, y: y1 }], closed: false }] },
});

function lineSettings(o: AxisCalOptions): CutSettings {
  return { ...defaultCutSettings('line'), mode: 'line', speed: o.speed, power: o.power, minPower: 0, passes: 1, air: o.air, tabs: defaultTabs(), kerf: 0 };
}

/** Names of the four crosses: origin, end of X, end of Y, opposite corner */
export const CROSS_NAMES = ['A', 'B', 'C', 'D'] as const;

/**
 * Build the pattern. Layer 0 = crosses, layer 1 = letters A–D (same settings, a separate layer so that it
 * can be switched off). A = lower left, B = lower right (A–B = X), C = upper left (A–C = Y), D = upper right.
 */
export function buildAxisCalDoc(o: AxisCalOptions, bed: { w: number; h: number }, font: string): AxisCalDoc {
  const doc = newDoc();
  doc.bed = { ...bed };
  const half = o.cross / 2;
  // Machine coordinates (y up) of the cross centres
  const cx0 = o.x + half,
    cy0 = o.y + half;
  const centres = [
    { x: cx0, y: cy0 },
    { x: cx0 + o.lenX, y: cy0 },
    { x: cx0, y: cy0 + o.lenY },
    { x: cx0 + o.lenX, y: cy0 + o.lenY },
  ];
  const dy = (y: number) => bed.h - y;
  const objs: Obj[] = [];
  let id = 1;
  const layers: Layer[] = [{ ...lineSettings(o), index: 0, name: t('Messkreuze'), output: true, show: true, priority: 0 }];
  for (const c of centres) {
    objs.push(line(id++, 0, c.x - half, dy(c.y), c.x + half, dy(c.y)));
    objs.push(line(id++, 0, c.x, dy(c.y - half), c.x, dy(c.y + half)));
  }
  if (o.labels) {
    layers.push({ ...lineSettings(o), index: 1, name: t('Beschriftung'), output: true, show: true, priority: 1 });
    const ls = o.labelSize;
    // Letters sit inside the rectangle, diagonally next to each cross, so they never touch the lines being measured
    centres.forEach((c, i) => {
      const right = i === 1 || i === 3,
        top = i >= 2;
      const x = c.x + (right ? -(half + ls * 0.4) : half + ls * 0.4);
      const y = top ? c.y - half - ls * 1.2 : c.y + half + ls * 0.3;
      objs.push({
        id: id++, m: translate(x, dy(y)), layer: 1,
        shape: { kind: 'text', text: CROSS_NAMES[i], font, size: ls, bold: false, italic: false, upper: false, align: right ? 'right' : 'left', hSpace: 0, vSpace: 0 },
      });
    });
  }
  doc.objs = objs;
  layers.forEach((L) => (doc.layers[L.index] = L));
  const w = o.lenX + o.cross,
    h = o.lenY + o.cross;
  return { doc, bounds: { x: o.x, y: bed.h - o.y - h, w, h } };
}

/** Commanded diagonal of the pattern */
export const diagonal = (o: Pick<AxisCalOptions, 'lenX' | 'lenY'>) => Math.hypot(o.lenX, o.lenY);

/**
 * Squareness from the measured sides and diagonals (A–D and B–C).
 * For a parallelogram with sides a (X) and b (Y): AD² − BC² = 4·a·b·cos(angle). shift = how far the Y side
 * leans in X over its length (mm, positive = C lies right of A), deg = deviation from 90°.
 */
export function squareness(a: number, b: number, ad: number, bc: number): { shift: number; deg: number } | null {
  if (!(a > 0 && b > 0 && ad > 0 && bc > 0)) return null;
  const cos = (ad * ad - bc * bc) / (4 * a * b);
  if (Math.abs(cos) > 0.2) return null; // more than ~11.5°: a mistyped value, not a crooked machine
  return { shift: Math.round(cos * b * 1000) / 1000, deg: Math.round((Math.asin(cos) * 180) / Math.PI * 1000) / 1000 };
}

/** Squareness is fine when the Y side leans less than this over its length (mm) */
export const SQUARE_TOL = 0.1;

/**
 * Factor for controllers whose steps per mm KizamuBeam cannot write: the new value is the old one times
 * this factor (Smoothieware alpha/beta_steps_per_mm). Ruida stores a step length in µm: use the inverse.
 */
export const stepsFactor = (commanded: number, measured: number) => Math.round((commanded / measured) * 1e6) / 1e6;
