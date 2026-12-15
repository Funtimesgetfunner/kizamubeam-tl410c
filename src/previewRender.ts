import type { Estimate, Moves } from './gcode';
import { moveStartPoint } from './gcode';
import { segmentFraction } from './previewPlayback';

export interface PreviewView {
  z: number;
  ox: number;
  oy: number;
}

export const previewX = (x: number, view: PreviewView) => x * view.z + view.ox;
export const previewY = (y: number, view: PreviewView) => view.oy - y * view.z;

/** Zeichnet den Laserkopf und das laufende Teilstück über die gespeicherte Bahn. */
export function drawPreviewHead(
  c: CanvasRenderingContext2D,
  mv: Moves,
  est: Estimate,
  i: number,
  time: number,
  view: PreviewView,
  dpr: number,
  colorOf: (layer: number) => string,
): void {
  let hx = mv.x0,
    hy = mv.y0;
  if (i < mv.n) {
    // Während der Pause steht der Kopf am Bahnanfang; erst danach fährt er los.
    const f = segmentFraction(mv, est, i, time);
    const ax = i ? mv.x[i - 1] : mv.x0,
      ay = i ? mv.y[i - 1] : mv.y0;
    hx = ax + (mv.x[i] - ax) * f;
    hy = ay + (mv.y[i] - ay) * f;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (mv.f[i] > 0 && mv.s[i] > 0) {
      c.strokeStyle = colorOf(mv.layer[i]);
      c.lineWidth = Math.max(1, Math.min(3, view.z * 0.1));
      c.beginPath();
      c.moveTo(previewX(ax, view), previewY(ay, view));
      c.lineTo(previewX(hx, view), previewY(hy, view));
      c.stroke();
    }
  } else if (mv.n) {
    hx = mv.x[mv.n - 1];
    hy = mv.y[mv.n - 1];
  }
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.strokeStyle = '#e02020';
  c.lineWidth = 1.5;
  c.beginPath();
  c.arc(previewX(hx, view), previewY(hy, view), 5, 0, Math.PI * 2);
  c.stroke();
}

/**
 * Geplante Laserstartpunkte (moves.starts, nur Vorschau-Metadaten): ein Punkt je geplanter Bahn
 * oder Füllblock an der ersten Laser-Ein-Stelle. Reine Anzeige zwischen gespeicherter Bahn und
 * Kopf; gleicher Bildschirmort wird nur einmal gezeichnet, bei dichten Motiven pro kleinem
 * Bildschirmbereich aggregiert (die Startdaten selbst bleiben unverändert).
 *
 * Marker-Police (einzige Stelle für Schwelle, Zelle, Dedup, Radius und Palette; die
 * Arbeitsflächen-Malerei in editor/render.ts nutzt dieselben Werte):
 * ab START_MARKER_DENSE_N Punkten je START_MARKER_CELL_PX-Zelle zusammenfassen, sonst je
 * START_MARKER_FINE_PX. Ohne eigene Farbwahl trägt die helle Füllung einen dunklen Rand
 * (und umgekehrt), damit der Punkt auf hellem wie dunklem Bett Kontrast behält (mind. 3:1);
 * mit eigener Farbwahl gilt die gewählte Füllung, der Rand bleibt zum Untergrund kontrastreich.
 */
export const START_MARKER_DENSE_N = 400;
export const START_MARKER_CELL_PX = 12;
export const START_MARKER_FINE_PX = 0.5;
export const START_MARKER_R_PX = 3;

export function startMarkerStyle(dark: boolean, custom = ''): { fill: string; stroke: string } {
  const stroke = dark ? 'rgba(255,255,255,0.95)' : 'rgba(20,12,0,0.9)';
  if (custom) return { fill: custom, stroke };
  return dark ? { fill: '#ffd23f', stroke } : { fill: '#8a5a00', stroke };
}

/** Gleiche Zelleneinteilung für Arbeitsfläche (Weltkoordinaten) und Vorschau (Bildschirm): denselben
 *  Zellwert übergeben (Arbeitsfläche: Zellgröße durch Zoom teilen). */
export function startBinKey(ax: number, ay: number, cell: number): string {
  return `${Math.round(ax / cell)}:${Math.round(ay / cell)}`;
}
export function drawPlannedStarts(
  c: CanvasRenderingContext2D,
  mv: Moves,
  view: PreviewView,
  dpr: number,
  dark: boolean,
  custom = '',
): void {
  if (!mv.starts?.length) return;
  const dense = mv.starts.length > START_MARKER_DENSE_N;
  const cell = dense ? START_MARKER_CELL_PX : START_MARKER_FINE_PX;
  const seen = new Set<string>();
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.beginPath();
  let count = 0;
  for (const i of mv.starts) {
    const p = moveStartPoint(mv, i);
    const sx = previewX(p.x, view),
      sy = previewY(p.y, view);
    const key = startBinKey(sx, sy, cell);
    if (seen.has(key)) continue;
    seen.add(key);
    count++;
    c.moveTo(sx + START_MARKER_R_PX, sy);
    c.arc(sx, sy, START_MARKER_R_PX, 0, Math.PI * 2);
  }
  if (!count) return;
  const style = startMarkerStyle(dark, custom);
  c.fillStyle = style.fill;
  c.strokeStyle = style.stroke;
  c.lineWidth = 1.5;
  c.fill();
  c.stroke();
}
