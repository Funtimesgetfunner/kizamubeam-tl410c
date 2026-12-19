import { flattenSub, SCALE } from './clip';
import { insideLasso, segsCross } from './lasso';
import { IDENT, type Pt, type SubPath } from './model';

const bounds = (points: Pt[]) => points.reduce((b, p) => ({
  x0: Math.min(b.x0, p.x), y0: Math.min(b.y0, p.y), x1: Math.max(b.x1, p.x), y1: Math.max(b.y1, p.y),
}), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
type Bounds = ReturnType<typeof bounds>;
const overlap = (a: Bounds, b: Bounds) => a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 && b.y0 <= a.y1;
const edges = (p: Pt[]) => p.map((a, i) => { const b = p[(i + 1) % p.length]; return { a, b, box: bounds([a, b]) }; });

/** Filled-region intersection (even-odd), including tangencies and the closing lasso edge. */
export function outlineAreaHits(holes: SubPath[][], area: Pt[], encloseRectangle = false): number[] {
  if (area.length < 3) return [];
  const box = bounds(area), border = edges(area);
  const hit = (subs: SubPath[]) => {
    // The detected outline plan is already on the same integer grid as flattenSub.
    const rings = subs.map(s => flattenSub(s, IDENT).map(p => ({ x: p.X / SCALE, y: p.Y / SCALE }))).filter(r => r.length >= 3);
    if (!rings.length) return false;
    if (encloseRectangle) return rings.every(r => r.every(p => p.x >= box.x0 && p.x <= box.x1 && p.y >= box.y0 && p.y <= box.y1));
    if (!rings.some(r => overlap(box, bounds(r)))) return false;
    // Whole island inside the area, or area inside the island (but not inside a hole).
    if (rings.some(r => insideLasso(r[0], area))) return true;
    if (rings.reduce((inFill, r) => inFill !== insideLasso(area[0], r), false)) return true;
    return rings.some(r => overlap(box, bounds(r)) && edges(r).some(e => overlap(box, e.box) &&
      border.some(f => overlap(e.box, f.box) && segsCross(e.a, e.b, f.a, f.b))));
  };
  return holes.flatMap((subs, i) => hit(subs) ? [i] : []);
}
