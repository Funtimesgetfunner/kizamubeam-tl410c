// Editor: Zeichnen der Arbeitsfläche.
import { apply, IDENT, ImageShape, inv, leaves, Mat, mul, noLaserLeaves, Node, Obj, PALETTE, Pt, SubPath, TextShape, visibleLeaves } from '../model';
import { displayCanvas, displayCanvasDraft, ImageProcessingError, isReducedImageDisplay, imageDisplayActivity, cancelImageDisplay } from '../images';
import { resolveImageContour } from '../imageContour';
import { cancelStartPoints, scheduleStartPoints } from '../startPoints';
import { START_MARKER_CELL_PX, START_MARKER_DENSE_N, START_MARKER_FINE_PX, START_MARKER_R_PX, startBinKey, startMarkerStyle } from '../previewRender';
import { resolveImageRasterGeometry } from '../imageRaster';
import { EdgePick, pickPoints } from '../joints';
import { bezierPt, Box, boundsOf, drawText, localPath, segments, shapeSubs, subsToPath2D, textOutline, worldPath } from '../geom';
import { SNAP_LABELS } from '../snap';
import { shapeCenters, shownMark } from '../arcs';
import { measureOf, RelElem } from '../relations';
import { coincidentRoots, entOf, isDim, measureCon, ptOf, sketchSubs, SkCon } from '../sketch/model';
import type { Sketch } from '../sketch/model';
import { infiniteLineEnds, isConstructionGeometry, isEntVisible, sketchVisibilityOf } from '../sketch/sidepanel';
import { dimensionSegment } from '../sketch/dimensionPlacement';
import { solveDiagnostics } from '../sketch/diagnostics';
import { planSmoothOffset } from '../sketch/smoothOffset';
import { planSplitInset } from '../sketch/splitInset';
import { sketchPolylineArc } from '../sketch/polyline';
import { CON_GLYPHS, PATTERN_PREVIEW_SUB_CAP, cachedPatternPreviewGeom, isSketchCircleTool, isSketchLineEdit, isSketchShapePlacement, isSketchTransform, patternBadgeAnchor, patternParamResolver, patternSpacingArrows } from './sketch';
import { gestureSpline } from '../shaperSpline';
import { sketchRigidMatrix, transformedSketch } from '../sketch/transform';
import { planSketchCircleOffset } from '../sketch/circleOffset';
import { sketchSlotAxis, sketchSlotWidth } from '../sketch/slot';
import { arcSlotCenterPreview, arcSlotThroughPreview } from '../sketch/slotModes';
import { roundedRectangleSize } from '../sketch/roundedRectangle';
import { sketchPolygonEdgeVertices, sketchPolygonVertices } from '../sketch/polygon';
import { centerCornerRectCorners, threePointRectCorners } from '../sketch/rectModes';
import { refEndDir, tangentArcPreview } from '../sketch/arcTangent';
import { twoTangentPreview } from '../sketch/circleModes';
import type { SketchConstrMode } from '../sketch/constrLines';
import { arcNodes } from '../sketch/model';
import { dec, t } from '../i18n';
import { displayUnit, fmtLen, unitLabel, unitMm } from '../units';
import { degreeNumber } from '../sketchDimensionInput';
import type { Editor } from '../editor';
import { RULER, HANDLE_OFF, cachedWorldPath, SNAP_COLOR } from './shared';
import { curvaturePreview } from './vector';
import { arcSubPath } from './arc';
import { GRID_MIN_PX, gridLevels, gridLines, LEVEL_ALPHA } from '../grid';
import { closurePreview } from '../shaper';
import { renderImageCropOverlay } from '../imageCropUi';
import { imageDraftEdit } from './imageHandles';
import { groupFactor, withBaselineTypography } from '../uiTypography';

const imageErrorStatuses = new WeakMap<Editor, HTMLSpanElement>();
const imageProgressStatuses = new WeakMap<Editor, { root: HTMLSpanElement; label: HTMLSpanElement; progress: HTMLProgressElement; button: HTMLButtonElement; owners: object[]; cursor?: string }>();

function showImageDisplayProgress(editor: Editor, owners: object[]) {
  let status = imageProgressStatuses.get(editor);
  for (const previous of status?.owners ?? []) if (!owners.includes(previous)) cancelImageDisplay(previous);
  if (!owners.length) {
    if (status) {
      status.owners = []; status.root.hidden = true;
      if (status.cursor !== undefined && editor.canvas.style.cursor === 'progress') editor.canvas.style.cursor = status.cursor;
      if (document.activeElement === status.button) editor.canvas.focus();
    }
    return;
  }
  if (!status) {
    const parent = document.getElementById('status');
    if (!parent) return;
    const root = document.createElement('span'), label = document.createElement('span');
    const progress = document.createElement('progress'), button = document.createElement('button');
    root.setAttribute('role', 'group'); root.setAttribute('aria-label', t('Bild'));
    label.setAttribute('role', 'status'); label.setAttribute('aria-live', 'polite');
    progress.max = 4; progress.setAttribute('aria-label', t('Vorschau'));
    button.type = 'button'; button.textContent = t('Abbrechen');
    button.style.minWidth = button.style.minHeight = '24px';
    root.append(label, progress, button); parent.append(root);
    status = { root, label, progress, button, owners: [] };
    imageProgressStatuses.set(editor, status);
    const cancel = () => { for (const owner of imageProgressStatuses.get(editor)?.owners ?? []) cancelImageDisplay(owner); };
    button.onclick = cancel;
    root.onkeydown = (event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel(); } };
  }
  status.owners = owners; status.root.hidden = false;
  if (editor.canvas.style.cursor !== 'progress') status.cursor = editor.canvas.style.cursor;
  editor.canvas.style.cursor = 'progress';
  // One worker executes at a time: queued images must not hide its phase progress.
  status.progress.value = Math.max(...owners.map(owner => imageDisplayActivity(owner)?.phase ?? 0));
  const text = `${t('Vorschau')} ${status.progress.value} / ${status.progress.max}`;
  if (status.label.textContent !== text) status.label.textContent = text;
}

/** Keep image failures in the existing status bar without replacing tool hints or stealing focus. */
function showImageErrors(editor: Editor, errors: string[]) {
  let status = imageErrorStatuses.get(editor);
  if (!status) {
    if (!errors.length) return;
    const root = document.getElementById('status');
    if (!root) return;
    status = document.createElement('span');
    status.className = 'hint';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('aria-atomic', 'true');
    root.append(status);
    imageErrorStatuses.set(editor, status);
  }
  const text = errors.join('\n');
  if (status.textContent !== text) status.textContent = text;
}

function rectPath(w: number, h: number): Path2D {
  const p = new Path2D();
  p.rect(0, 0, w, h);
  return p;
}

function closedPath(subs: SubPath[], m: Mat): Path2D {
  const p = new Path2D();
  p.addPath(subsToPath2D(subs.filter((sp) => sp.closed)), new DOMMatrix(m));
  return p;
}

/** Punkt-Modi des Konstruktionslinien-Werkzeugs (Entwurf ab erstem Punkt als Linie vorschauen). */
function isPointConstrMode(mode: SketchConstrMode | undefined): boolean {
  return mode === undefined || mode === 'free' || mode === 'horizontal' || mode === 'vertical' || mode === 'angle';
}

/** Vorschau des Tangentenbogens (Start + Referenz + Cursor); null ohne gültige Lage. */
function tangentArcDraft(sk: Sketch, refId: number, start: Pt, startId: number | null, cursor: Pt, flip: boolean) {
  if (startId == null) return null;
  const dir = refEndDir(sk, refId, startId);
  return dir ? tangentArcPreview(start, dir, cursor, flip) : null;
}

// Anzeigewünsche der Arbeitsfläche (Phase 3 der Settings-Quick-Wins): eigenes Thema-unabhängiges
// Dunkel, Griffgröße, Fadenkreuz und Bettmittel-Kreuz. Alles Opt-in, Defaults = heutiges Verhalten.
const CANVAS_DARK_KEY = 'kizamubeam.canvasDark';
const HANDLE_SIZE_KEY = 'kizamubeam.handleSize';
const CROSSHAIR_KEY = 'kizamubeam.crosshair';
const BED_CENTER_CROSS_KEY = 'kizamubeam.bedCenterCross';
const CANVAS_FILLED_KEY = 'kizamubeam.canvasFilled';
const IMAGE_SMOOTHING_KEY = 'kizamubeam.imageSmoothing';
const START_POINTS_KEY = 'kizamubeam.startPoints';
const START_POINT_COLOR_KEY = 'kizamubeam.startPointColor';
/** Eigene Markerfarbe als #rrggbb; '' = Design-Vorgabe (Palette aus startMarkerStyle) */
/** Kantenglättung beim Bild-Zoomen: true = heutiges automatisches Verhalten (vergrößert scharf, verkleinert geglättet) */
export const DEFAULT_IMAGE_SMOOTHING = true;

export function loadCanvasFilled(): boolean {
  try {
    return JSON.parse(localStorage.getItem(CANVAS_FILLED_KEY) ?? 'true') !== false;
  } catch {
    return true;
  }
}

export function saveCanvasFilled(on: boolean) {
  try {
    localStorage.setItem(CANVAS_FILLED_KEY, JSON.stringify(on));
  } catch {
    /* Speicher nicht verfügbar */
  }
}

export function loadImageSmoothing(): boolean {
  try {
    return JSON.parse(localStorage.getItem(IMAGE_SMOOTHING_KEY) ?? 'true') !== false;
  } catch {
    return true;
  }
}

export function saveImageSmoothing(on: boolean) {
  try {
    localStorage.setItem(IMAGE_SMOOTHING_KEY, JSON.stringify(on));
  } catch {
    /* Speicher nicht verfügbar */
  }
}
export const DEFAULT_HANDLE_SIZE = 8;
export const MIN_HANDLE_SIZE = 4;
export const MAX_HANDLE_SIZE = 16;

export function loadCanvasDark(): boolean {
  try {
    return JSON.parse(localStorage.getItem(CANVAS_DARK_KEY) ?? 'false') === true;
  } catch {
    return false;
  }
}

export function saveCanvasDark(on: boolean) {
  try {
    localStorage.setItem(CANVAS_DARK_KEY, JSON.stringify(on));
  } catch {
    /* Speicher nicht verfügbar */
  }
}

export function loadHandleSize(): number {
  try {
    const v = JSON.parse(localStorage.getItem(HANDLE_SIZE_KEY) ?? String(DEFAULT_HANDLE_SIZE));
    if (Number.isFinite(v) && v >= MIN_HANDLE_SIZE && v <= MAX_HANDLE_SIZE) return Math.round(v);
  } catch {
    /* Speicher nicht verfügbar oder beschädigt */
  }
  return DEFAULT_HANDLE_SIZE;
}

export function saveHandleSize(v: number) {
  try {
    localStorage.setItem(HANDLE_SIZE_KEY, JSON.stringify(v));
  } catch {
    /* Speicher nicht verfügbar */
  }
}

export function loadShowCrosshair(): boolean {
  try {
    return JSON.parse(localStorage.getItem(CROSSHAIR_KEY) ?? 'false') === true;
  } catch {
    return false;
  }
}

export function saveShowCrosshair(on: boolean) {
  try {
    localStorage.setItem(CROSSHAIR_KEY, JSON.stringify(on));
  } catch {
    /* Speicher nicht verfügbar */
  }
}

export function loadShowStartPoints(): boolean {
  try {
    return JSON.parse(localStorage.getItem(START_POINTS_KEY) ?? 'false') === true;
  } catch {
    return false;
  }
}

export function saveShowStartPoints(on: boolean) {
  try {
    localStorage.setItem(START_POINTS_KEY, JSON.stringify(on));
  } catch {
    /* Speicher nicht verfügbar */
  }
}

export function loadStartPointColor(): string {
  try {
    const v = localStorage.getItem(START_POINT_COLOR_KEY) ?? '';
    return /^#[0-9a-fA-F]{6}$/.test(v) ? v : '';
  } catch {
    return '';
  }
}

export function saveStartPointColor(v: string) {
  try {
    if (/^#[0-9a-fA-F]{6}$/.test(v)) localStorage.setItem(START_POINT_COLOR_KEY, v);
    else localStorage.removeItem(START_POINT_COLOR_KEY);
  } catch {
    /* Speicher nicht verfügbar */
  }
}

export function loadBedCenterCross(): boolean {
  try {
    return JSON.parse(localStorage.getItem(BED_CENTER_CROSS_KEY) ?? 'false') === true;
  } catch {
    return false;
  }
}

export function saveBedCenterCross(on: boolean) {
  try {
    localStorage.setItem(BED_CENTER_CROSS_KEY, JSON.stringify(on));
  } catch {
    /* Speicher nicht verfügbar */
  }
}

/** Sehr dunkle Layerfarben auf dunklem Grund aufhellen (Farbton bleibt), Schwarz wird Hellgrau. */
const darkColorCache = new Map<string, string>();

function brightenForDark(hex: string): string {
  let out = darkColorCache.get(hex);
  if (out) return out;
  const v = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const lum = (0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]) / 255;
  if (lum < 0.02) out = '#e8e8e8';
  else if (lum < 0.15) {
    const mix = 0.45;
    out = '#' + v.map((c) => Math.round(c + (255 - c) * mix).toString(16).padStart(2, '0')).join('');
  } else out = hex;
  darkColorCache.set(hex, out);
  return out;
}

const fmt = (v: number) => (Math.abs(v) < 1e-9 ? '0' : String(Math.round(v * 100) / 100));

/** Anker- und Anfasser-Markierungen für den Zeichen-Draft (Geisterknoten ausgenommen). */
export function draftHandleMarks(nodes: Node[], count: number): { anchor: Node; arms: Pt[] }[] {
  return nodes.slice(0, count).map((n) => ({ anchor: n, arms: [n.cin, n.cout].filter((p): p is Pt => !!p) }));
}

/**
 * Skizzen-Bestimmungsfarben (Strich): unterbestimmt = klar gesättigtes Blau, unbekannt =
 * entsättigtes Neutralgrau. Pfirsich markiert nur offene Enden (Marker), nie den Strich.
 * Hell: Blau #2866b2 (gesättigt) vs. Grau #5a5a5a (achromatisch, dunkler als das vorige
 * bläuliche #606d7d). Dunkel: Blau #83b3f5 vs. Grau #8a8a8a (entsättigt gegenüber #a2aab7,
 * dunkler für Abstand zum fast weißen Neutral #e4e9f0). Alle Werte sind paarweise verschieden
 * und liegen im Farbton weit weg von Konflikt-Rot (#b52626/#ff7777) und Auswahl-Orange (#ff6020).
 */
export const SKETCH_STATE_COLORS = {
  free: { light: '#2866b2', dark: '#83b3f5' },
  unknown: { light: '#5a5a5a', dark: '#8a8a8a' },
  openMarker: { light: '#FFC478', dark: '#E69A3C' },
} as const;

/**
 * Offene Ketten-Enden (Grad 1 im Nicht-Hilfs-Profilgraphen, koinzidente Punkte vereint).
 * Kreise/Ellipsen sind eigene geschlossene Umrisse, Konstruktionsgeometrie zählt nicht.
 */
export function sketchOpenEndPts(sk: Sketch): Pt[] {
  const root = coincidentRoots(sk);
  const degree = new Map<number, number>();
  const ends: number[] = [];
  for (const e of sk.ents) {
    if (isConstructionGeometry(e) || e.t === 'point' || e.t === 'circle' || e.t === 'ellipse') continue;
    const pair = e.t === 'line' ? [e.a, e.b] : [e.s, e.e];
    for (const p of pair) {
      degree.set(root(p), (degree.get(root(p)) ?? 0) + 1);
      ends.push(p);
    }
  }
  const seen = new Set<number>(), out: Pt[] = [];
  for (const p of ends) {
    const r = root(p);
    if (degree.get(r) !== 1 || seen.has(r)) continue;
    seen.add(r);
    const q = ptOf(sk, p);
    if (q) out.push(q);
  }
  return out;
}

export class EditorRender {
  draftCloseHit(this: Editor): boolean {
    const ns = this.draft?.nodes;
    if (!ns || ns.length < 2) return false;
    if (this.drag?.type === 'linenode' && this.drag.close) return true;
    if (this.drag && this.drag.type !== 'linenode') return false;
    const f = this.toScreen(ns[0]), c = this.toScreen(this.cursor);
    return Math.hypot(f.x - c.x, f.y - c.y) < 8;
  }
  setDark(this: Editor, dark: boolean) {
    this.themeDark = dark;
    this.dark = this.canvasDark || dark;
    this.redraw();
  }

  /** Griff- und Knotengröße als Faktor (Standard 8 px); Fadenkreuz und Bettmitte s. unten */
  handleScale(this: Editor): number {
    return (this.handleSize ?? DEFAULT_HANDLE_SIZE) / DEFAULT_HANDLE_SIZE;
  }

  /** Dunkle Arbeitsfläche unabhängig vom UI-Design (Edit → Settings → Darstellung → Arbeitsfläche) */
  setCanvasDark(this: Editor, on: boolean) {
    this.canvasDark = on;
    saveCanvasDark(on);
    this.dark = on || this.themeDark;
    this.redraw();
  }

  /** Griff- und Knotengröße in px (Edit → Settings → Darstellung → Arbeitsfläche) */
  setHandleSize(this: Editor, v: number) {
    if (!Number.isFinite(v) || v < MIN_HANDLE_SIZE || v > MAX_HANDLE_SIZE) throw new Error(t('Die Griffgröße muss zwischen 4 und 16 px liegen.'));
    this.handleSize = Math.round(v);
    saveHandleSize(this.handleSize);
    this.redraw();
  }

  /** Vollbild-Fadenkreuz an der Zeigerposition (Edit → Settings → Darstellung → Arbeitsfläche) */
  setShowCrosshair(this: Editor, on: boolean) {
    this.showCrosshair = on;
    saveShowCrosshair(on);
    this.redraw();
  }

  /** Geplante Laserstartpunkte anzeigen (Edit → Settings → Darstellung → Arbeitsfläche).
   *  Gilt für Arbeitsfläche und Jobvorschau; AusBlendung beendet die Zusatzplanung. Die offene
   *  Vorschau malt über das view-Ereignis sofort neu (auch pausiert), nicht erst beim nächsten Tick. */
  setShowStartPoints(this: Editor, on: boolean) {
    this.showStartPoints = on;
    saveShowStartPoints(on);
    if (on) scheduleStartPoints(this);
    else cancelStartPoints(this);
    this.redraw();
    this.emit('view');
  }

  /** Eigene Farbe der Laserstartpunkt-Marker (Edit → Settings → Darstellung → Arbeitsfläche).
   *  '' = Design-Vorgabe; gilt für Arbeitsfläche und Jobvorschau (über das view-Ereignis neu). */
  setStartPointColor(this: Editor, v: string) {
    this.startPointColor = /^#[0-9a-fA-F]{6}$/.test(v) ? v : '';
    saveStartPointColor(this.startPointColor);
    this.redraw();
    this.emit('view');
  }

  /** Kreuz in der Bettmitte (Edit → Settings → Darstellung → Arbeitsfläche) */
  setBedCenterCross(this: Editor, on: boolean) {
    this.bedCenterCross = on;
    saveBedCenterCross(on);
    this.redraw();
  }

  /** Füll-Layer gefüllt anzeigen (Edit → Settings → Darstellung → Arbeitsfläche; Alt+W) */
  setFilled(this: Editor, on: boolean) {
    this.filled = on;
    saveCanvasFilled(on);
    this.emit('view');
  }

  /** Kantenglättung beim Bild-Zoomen (Edit → Settings → Darstellung → Arbeitsfläche) */
  setImageSmoothing(this: Editor, on: boolean) {
    this.imageSmoothing = on;
    saveImageSmoothing(on);
    this.redraw();
  }
  /** Layerfarbe zum Zeichnen: Schwarz wird auf dunklem Grund hell dargestellt */
  layerDrawColor(this: Editor, i: number): string {
    const c = PALETTE[i] ?? '#000000';
    return this.dark ? brightenForDark(c) : c;
  }

  /**
   * Arbeitsfläche als PNG (data:-URL) für KI-Agenten: Ausschnitt `box` in Weltkoordinaten, längere Seite
   * etwa `size` Pixel, mit Linealen, ohne Auswahl und Hilfslinien. Die Ansicht der Person bleibt unverändert.
   */
  renderImage(this: Editor, box: Box, size: number): string {
    const pad = 12;
    const z = (size - RULER - pad * 2) / Math.max(box.w, box.h, 1);
    const off = document.createElement('canvas');
    off.width = Math.round(RULER + pad * 2 + box.w * z);
    off.height = Math.round(RULER + pad * 2 + box.h * z);
    const saved = {
      canvas: this.canvas, ctx: this.ctx, dpr: this.dpr, view: this.view, sel: this.sel,
      nodeHover: this.nodeHover, segHover: this.segHover, snapHit: this.snapHit, alignGuides: this.alignGuides, draft: this.draft,
      continuedFrom: this.continuedFrom,
      centerMarks: this.centerMarks,
      isolation: this.isolation, builderSession: this.builderSession, overlapHover: this.overlapHover,
    };
    try {
      this.canvas = off;
      this.ctx = off.getContext('2d')!;
      this.dpr = 1;
      this.view = { zoom: z, ox: RULER + pad - box.x * z, oy: RULER + pad - box.y * z };
      this.sel = [];
      this.nodeHover = this.segHover = this.snapHit = null;
      this.alignGuides = [];
      this.draft = null;
      this.continuedFrom = null;
      this.centerMarks = 'off';
      this.isolation = null; this.builderSession = null; this.overlapHover = null;
      withBaselineTypography(this, () => this.render());
      return off.toDataURL('image/png');
    } finally {
      Object.assign(this, saved);
      this.dirty = true;
    }
  }

  render(this: Editor) {
    const ctx = this.ctx,
      dpr = this.dpr,
      { zoom: z, ox, oy } = this.view;
    const W = this.w,
      H = this.h;
    const bed = this.doc.bed;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const T = this.colors;
    ctx.fillStyle = T.outside;
    ctx.fillRect(0, 0, W, H);

    // Bett und Raster (in Bildschirmkoordinaten für scharfe Linien)
    const p0 = this.toScreen({ x: 0, y: 0 }),
      p1 = this.toScreen({ x: bed.w, y: bed.h });
    ctx.fillStyle = T.bed;
    ctx.fillRect(p0.x, p0.y, p1.x - p0.x, p1.y - p0.y);
    if (this.background) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(p0.x, p0.y, p1.x - p0.x, p1.y - p0.y);
      ctx.clip();
      ctx.setTransform(dpr * z, 0, 0, dpr * z, dpr * ox, dpr * oy);
      this.background(ctx);
      ctx.restore();
    }
    const G = this.grid;
    if (G.show) {
      const levelColor = { fine: T.grid1, major: T.grid10, bold: T.grid100 };
      ctx.save();
      const xa = Math.max(0, this.toWorld(0, 0).x),
        xb = Math.min(bed.w, this.toWorld(W, 0).x);
      // y-Raster von unten (Maschinennull) gezählt: sichtbarer Bereich in Maschinen-y
      const ya = Math.max(0, bed.h - this.toWorld(0, H).y),
        yb = Math.min(bed.h, bed.h - this.toWorld(0, 0).y);
      for (const { level, step } of gridLevels(G)) {
        if (step * z < GRID_MIN_PX) continue;
        ctx.beginPath();
        for (const x of gridLines(step, xa, xb)) {
          const s = Math.round(x * z + ox) + 0.5;
          ctx.moveTo(s, p0.y);
          ctx.lineTo(s, p1.y);
        }
        for (const y of gridLines(step, ya, yb)) {
          const s = Math.round((bed.h - y) * z + oy) + 0.5;
          ctx.moveTo(p0.x, s);
          ctx.lineTo(p1.x, s);
        }
        ctx.strokeStyle = G.color || levelColor[level];
        ctx.globalAlpha = (G.opacity / 100) * (G.color ? LEVEL_ALPHA[level] : 1);
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.restore();
    }
    ctx.strokeStyle = T.border;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(p0.x, p0.y, p1.x - p0.x, p1.y - p0.y);
    // Ursprungsmarker
    ctx.fillStyle = '#e02020';
    ctx.fillRect(p0.x - 4, p1.y - 4, 8, 8);
    ctx.fillStyle = '#20a020';
    ctx.fillRect(p1.x - 4, p0.y - 4, 8, 8);

    // Objekte
    ctx.setTransform(dpr * z, 0, 0, dpr * z, dpr * ox, dpr * oy);
    const px = 1 / z;
    const selSet = new Set<Obj>();
    for (const o of this.sel) for (const [l] of leaves([o])) selSet.add(l);
    // Pfade je Layer sammeln und gebündelt zeichnen (deutlich schneller als einzeln)
    const batches = new Map<string, { color: string; fill: boolean; sel: boolean; faded: boolean; stroke: Path2D; fillPath: Path2D }>();
    const texts: [Obj, Mat, boolean, boolean][] = [];
    const images: [Obj, Mat, boolean][] = [];
    // Objects that are not lasered are drawn faded
    const faded = noLaserLeaves(this.doc.objs);
    const FADE = 0.35;
    for (const [o, m] of visibleLeaves(this.viewObjects())) {
      const ly = this.layer(o.layer);
      if (!ly.show) continue;
      const selected = selSet.has(o);
      const fill = this.filled && ly.mode === 'fill';
      if (o.shape.kind === 'image') {
        images.push([o, m, selected]);
        continue;
      }
      if (o.shape.kind === 'text') {
        texts.push([o, m, selected, fill]);
        continue;
      }
      const off = faded.has(o);
      const key = `${o.layer}|${selected ? 1 : 0}|${off ? 1 : 0}`;
      let bt = batches.get(key);
      if (!bt) batches.set(key, (bt = { color: this.layerDrawColor(o.layer), fill, sel: selected, faded: off, stroke: new Path2D(), fillPath: new Path2D() }));
      const p = cachedWorldPath(o, m);
      bt.stroke.addPath(p);
      if (fill) {
        // Offene Pfade werden auf Füll-Layern nicht gefüllt (gilt auch für Generator-Formen
        // wie offene Skizzenprofile, deren Umriss die Füllung sonst implizit schließen würde)
        const subs = shapeSubs(o.shape);
        bt.fillPath.addPath(subs.every((sp) => sp.closed) ? p : closedPath(subs, m));
      }
    }
    // Bilder liegen unter den Vektoren und zeigen das Ergebnis der Bildverarbeitung
    const imageErrors: string[] = [];
    const pendingImageDisplays: object[] = [];
    for (const [o, m, selected] of images) {
      const s = o.shape as ImageShape;
      // Live-Vorschau: aktiver Entwurf speist die Pixel, sonst das Modell.
      const draftEdit = imageDraftEdit(this, o.id);
      const eff: ImageShape = draftEdit ? { ...s, edit: draftEdit } : s;
      let cv: HTMLCanvasElement | null = null;
      const geometry = eff.edit === undefined ? null : resolveImageRasterGeometry(eff);
      if (eff.edit !== undefined) {
        let error = '';
        if (geometry && !geometry.ok && geometry.reason !== 'geometry' && geometry.reason !== 'invalid-rounding') error = t('Ungültiger Bildzuschnitt oder ungültige Perspektive. Zuschnitt und Perspektive zurücksetzen oder das Bild ersetzen.');
        else if (!geometry?.ok || !resolveImageContour(eff, m).ok) error = t('Bildverarbeitung fehlgeschlagen. Bildeinstellungen prüfen oder das Bild ersetzen.');
        else {
          const output = this.imgOutput(o.layer);
          // Validate now; completed worker errors surface through this same boundary.
          const displayOptions = { zoom: z, dpr, dragging: this.drag?.type === 'image-crop', owner: o };
          try {
            cv = draftEdit ? displayCanvasDraft(eff, m, output, draftEdit, displayOptions) : displayCanvas(eff, m, output, true, displayOptions);
            if (imageDisplayActivity(o)) pendingImageDisplays.push(o);
          }
          catch (cause) {
            if (!(cause instanceof ImageProcessingError)) throw cause;
            error = t('Bildverarbeitung fehlgeschlagen. Bildeinstellungen prüfen oder das Bild ersetzen.');
          }
        }
        if (error) {
          imageErrors.push(`${o.id}: ${error}`);
          // Original dimensions locate an explicitly marked error, never a valid contour.
          ctx.save();
          ctx.transform(...m);
          const w = Number.isFinite(s.w) && s.w > 0 ? s.w : 32;
          const h = Number.isFinite(s.h) && s.h > 0 ? s.h : 32;
          ctx.strokeStyle = this.colors.sel;
          ctx.lineWidth = 2 * px;
          ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(w, h); ctx.moveTo(w, 0); ctx.lineTo(0, h); ctx.stroke();
          ctx.restore();
          const at = this.toScreen(apply(m, 0, 0));
          ctx.save(); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.font = '12px sans-serif'; ctx.textBaseline = 'top';
          const tw = ctx.measureText(error).width;
          ctx.fillStyle = '#ffffff'; ctx.fillRect(at.x, at.y, tw + 8, 20);
          ctx.fillStyle = '#111111'; ctx.fillText(error, at.x + 4, at.y + 3);
          ctx.restore();
          continue;
        }
      } else cv = displayCanvas(eff, m, this.imgOutput(o.layer));
      const edited = eff.edit !== undefined;
      // Sampling fills the raster rectangle, not the smaller rounded visible bounds.
      const box = geometry?.ok ? { x: geometry.bounds.x, y: geometry.bounds.y,
        w: geometry.bounds.width, h: geometry.bounds.height } : { x: 0, y: 0, w: s.w, h: s.h };
      const outline = edited ? localPath(eff, m) : null;
      ctx.save();
      if (faded.has(o)) ctx.globalAlpha = FADE;
      ctx.transform(m[0], m[1], m[2], m[3], m[4], m[5]);
      if (outline) { ctx.save(); ctx.clip(outline); }
      if (cv) {
        // Vergrößert scharfe Punkte zeigen, verkleinert glätten (abschaltbar über die Kantenglättung)
        const scr = (z * Math.hypot(m[0], m[1]) * box.w) / cv.width;
        ctx.imageSmoothingEnabled = (this.imageSmoothing ?? DEFAULT_IMAGE_SMOOTHING) && (edited ? isReducedImageDisplay(cv) : scr < 1.5);
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(cv, box.x, box.y, box.w, box.h);
      } else {
        ctx.fillStyle = 'rgba(128,128,128,0.25)';
        if (outline) ctx.fill(outline);
        else ctx.fillRect(0, 0, s.w, s.h);
      }
      if (outline) ctx.restore();
      const k = 1 / Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]) || 1);
      ctx.strokeStyle = this.layerDrawColor(o.layer);
      ctx.lineWidth = (selected ? 1.5 : 1) * px * k;
      ctx.setLineDash(selected ? [5 * px * k, 3 * px * k] : []);
      if (outline) ctx.stroke(outline);
      else ctx.strokeRect(0, 0, s.w, s.h);
      ctx.restore();
    }
    showImageErrors(this, imageErrors);
    showImageDisplayProgress(this, pendingImageDisplays);
    for (const bt of batches.values()) {
      const a = bt.faded ? FADE : 1;
      ctx.strokeStyle = ctx.fillStyle = bt.color;
      if (bt.fill) {
        ctx.globalAlpha = 0.55 * a;
        ctx.fill(bt.fillPath, 'evenodd');
      }
      ctx.globalAlpha = a;
      ctx.setLineDash(bt.sel ? [5 * px, 3 * px] : []);
      ctx.lineWidth = bt.sel ? 1.5 * px : 1.2 * px;
      ctx.stroke(bt.stroke);
      ctx.globalAlpha = 1;
    }
    for (const [o, m, selected, fill] of texts) {
      const t = o.shape as TextShape;
      ctx.strokeStyle = ctx.fillStyle = this.layerDrawColor(o.layer);
      ctx.setLineDash(selected ? [5 * px, 3 * px] : []);
      ctx.globalAlpha = faded.has(o) ? FADE : 1;
      drawText(ctx, t, m, fill ? 'fill' : 'stroke', fill ? px : px * 1.2);
      ctx.globalAlpha = 1;
      if (selected && t.path && t.path.link === undefined) {
        // Kurve des Texts als Hilfslinie, wenn die Form nicht mehr da ist
        const g = new Path2D();
        g.addPath(subsToPath2D([t.path.sub]), new DOMMatrix(m));
        ctx.save();
        ctx.setLineDash([2 * px, 3 * px]);
        ctx.globalAlpha = 0.6;
        ctx.lineWidth = px;
        ctx.strokeStyle = this.colors.sel;
        ctx.stroke(g);
        ctx.restore();
      }
      if (selected) {
        ctx.setLineDash([5 * px, 3 * px]);
        ctx.globalAlpha = 0.5;
        const b = boundsOf([o], mul(m, inv(o.m)))!;
        ctx.lineWidth = px;
        ctx.strokeStyle = this.colors.sel;
        ctx.strokeRect(b.x, b.y, b.w, b.h);
        ctx.globalAlpha = 1;
      }
    }
    ctx.setLineDash([]);

    // Linie im Entstehen (nur Geometrie im Welt-Transform; Anker-/Anfasser-Markierungen liegen in renderOverlay)
    let preview: SubPath | null = null;
    if (this.draft && this.draft.nodes.length) {
      const closeHit = this.draftCloseHit();
      preview = this.tool === 'curvature'
        ? curvaturePreview(this.draft, this.drag ? null : this.cursor, closeHit)
        : { nodes: !this.drag && !closeHit ? [...this.draft.nodes, { x: this.cursor.x, y: this.cursor.y }] : [...this.draft.nodes], closed: closeHit };
    } else if (this.tool === 'arc' && this.arcDraft) {
      preview = arcSubPath(this.arcDraft, this.arcCw);
    }
    if (preview) {
      const tmp: Obj = { id: 0, m: IDENT, layer: this.currentLayer, shape: { kind: 'path', subs: [preview] } };
      ctx.strokeStyle = this.layerDrawColor(this.currentLayer);
      ctx.lineWidth = 1.2 * px;
      ctx.stroke(worldPath(tmp.shape, IDENT));
    }

    if (this.builderSession) {
      const s = this.builderSession;
      ctx.save();
      ctx.fillStyle = s.erase ? 'rgba(220,40,40,0.35)' : 'rgba(255,140,20,0.35)';
      ctx.strokeStyle = s.erase ? '#e04040' : '#ff8c20'; ctx.lineWidth = 1.5 * px;
      s.faces.forEach((f, index) => {
        if (s.hover !== index && !s.picked.has(index)) return;
        const p = subsToPath2D(f.subs); ctx.fill(p, 'evenodd'); ctx.stroke(p);
      });
      ctx.restore();
    }
    if (this.drag?.type === 'pencil' || this.drag?.type === 'shaper') {
      ctx.strokeStyle = this.layerDrawColor(this.currentLayer);
      ctx.lineWidth = 1.2 * px;
      ctx.stroke(subsToPath2D([{ nodes: this.drag.points, closed: false }]));
    }
    if (this.drag?.type === 'shaper') {
      // Schließ-Vorschau in Weltkoordinaten (dieser Block läuft im Welt-Transform):
      // Ring = erlaubter Endpunktabstand, Linie = würde schließen.
      const pv = closurePreview(this.drag.points, this.shaperCloseGap);
      if (pv) {
        // Radius exakt = erlaubter Abstand; die Mindestgröße kommt vom Startpunkt-Punkt
        const ring = pv.limit;
        ctx.save();
        ctx.setLineDash([4 * px, 3 * px]);
        ctx.lineWidth = 1.2 * px;
        ctx.strokeStyle = pv.closed ? '#3fb950' : 'rgba(150,160,170,0.85)';
        ctx.beginPath();
        ctx.arc(pv.start.x, pv.start.y, ring, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        if (pv.closed) {
          ctx.strokeStyle = '#3fb950';
          ctx.beginPath();
          ctx.moveTo(pv.end.x, pv.end.y);
          ctx.lineTo(pv.start.x, pv.start.y);
          ctx.stroke();
          ctx.fillStyle = '#3fb950';
          ctx.beginPath();
          ctx.arc(pv.start.x, pv.start.y, 3.5 * px, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }
    if (this.vectorPreview) {
      ctx.strokeStyle = '#ff6020'; ctx.lineWidth = 1.5 * px;
      ctx.setLineDash([4 * px, 2 * px]);
      for (const p of this.vectorPreview) ctx.stroke(subsToPath2D(p.subs));
      ctx.setLineDash([]);
    }
    // Vorschau der Biegeschnitte
    if (this.hingePreview) {
      ctx.strokeStyle = '#ff6020';
      ctx.lineWidth = 1.2 * px;
      ctx.stroke(subsToPath2D(this.hingePreview));
    }
    // Preview of the pattern fill
    if (this.patternPreview) {
      ctx.strokeStyle = '#ff6020';
      ctx.lineWidth = 1.2 * px;
      ctx.stroke(subsToPath2D(this.patternPreview));
    }

    // Offset-Vorschau
    if (this.outlinePreview) {
      const preview = this.outlinePreview;
      ctx.save();
      if (preview.original) {
        ctx.strokeStyle = '#a4a9b0'; ctx.lineWidth = 1.2 * px;
        ctx.setLineDash([2 * px, 3 * px]); ctx.stroke(subsToPath2D(preview.original));
      }
      if (preview.hover >= 0 && preview.holes[preview.hover]) {
        const hovered = subsToPath2D(preview.holes[preview.hover]);
        ctx.fillStyle = 'rgba(255,150,35,0.3)';
        ctx.fill(hovered, 'evenodd');
        if (preview.selected) {
          ctx.setLineDash([]);
          ctx.strokeStyle = '#ffab53'; ctx.lineWidth = 3 * px; ctx.stroke(hovered);
        }
      }
      if (preview.selected?.length) {
        const selected = subsToPath2D(preview.selected);
        ctx.fillStyle = 'rgba(255,215,85,0.18)'; ctx.fill(selected, 'evenodd');
        ctx.setLineDash([]);
        ctx.strokeStyle = '#22222a'; ctx.lineWidth = 6 * px; ctx.stroke(selected);
        ctx.strokeStyle = '#ffdb59'; ctx.lineWidth = 3 * px; ctx.stroke(selected);
      }
      if (preview.subGroups?.length) {
        preview.subGroups.forEach((g, i) => {
          const path = subsToPath2D(g.subs);
          const active = preview.hover === i;
          if (g.dim && !active) {
            ctx.fillStyle = g.color + '22';
            ctx.fill(path, 'evenodd');
            ctx.strokeStyle = '#6b7280'; ctx.lineWidth = 1 * px;
            ctx.setLineDash([3 * px, 3 * px]);
            ctx.stroke(path);
            return;
          }
          ctx.fillStyle = g.color + (active ? 'aa' : '55');
          ctx.fill(path, 'evenodd');
          ctx.strokeStyle = g.color; ctx.lineWidth = (active ? 3 : 2) * px;
          ctx.setLineDash([]);
          ctx.stroke(path);
        });
      } else {
        ctx.strokeStyle = '#0d9488'; ctx.lineWidth = 2 * px;
        ctx.setLineDash([6 * px, 4 * px]);
        ctx.stroke(subsToPath2D(preview.subs));
      }
      if (preview.accentResult && preview.subs.length) {
        ctx.save();
        ctx.fillStyle = 'rgba(13,148,136,0.22)';
        ctx.fill(subsToPath2D(preview.subs), 'evenodd');
        ctx.strokeStyle = '#14e0c8'; ctx.lineWidth = 3 * px;
        ctx.setLineDash([]);
        ctx.stroke(subsToPath2D(preview.subs));
        ctx.restore();
      }
      if (preview.approximate?.length) {
        ctx.strokeStyle = '#b88aff'; ctx.lineWidth = 2 * px;
        ctx.setLineDash([6 * px, 3 * px, 1 * px, 3 * px]); ctx.stroke(subsToPath2D(preview.approximate));
      }
      if (preview.problem?.length) {
        ctx.strokeStyle = '#ff5473'; ctx.lineWidth = 3 * px;
        ctx.setLineDash([2 * px, 3 * px]); ctx.stroke(subsToPath2D(preview.problem));
      }
      if (preview.inspected?.length) {
        const path = subsToPath2D(preview.inspected);
        ctx.setLineDash([]);
        ctx.strokeStyle = '#22222a'; ctx.lineWidth = 6 * px; ctx.stroke(path);
        ctx.strokeStyle = '#ffa657'; ctx.lineWidth = 3 * px; ctx.stroke(path);
      }
      const problemPoints = preview.problemPoints ?? (preview.problemPoint ? [preview.problemPoint] : []);
      if (problemPoints.length) {
        ctx.setLineDash([]);
        ctx.beginPath();
        for (const p of problemPoints) {
          ctx.moveTo(p.x + 7 * px, p.y);
          ctx.arc(p.x, p.y, 7 * px, 0, Math.PI * 2);
        }
        ctx.strokeStyle = '#22222a'; ctx.lineWidth = 6 * px; ctx.stroke();
        ctx.strokeStyle = '#ff5473'; ctx.lineWidth = 3 * px; ctx.stroke();
      }
      if (preview.removed?.length) {
        ctx.strokeStyle = '#c77414'; ctx.lineWidth = 3 * px;
        ctx.setLineDash([4 * px, 3 * px]); ctx.stroke(subsToPath2D(preview.removed));
      }
      if (preview.excluded?.length) {
        ctx.strokeStyle = '#ff465b'; ctx.lineWidth = 3 * px;
        ctx.setLineDash([]); ctx.stroke(subsToPath2D(preview.excluded));
      for (const p of preview.markers ?? []) {
        ctx.beginPath(); ctx.arc(p.x, p.y, 5 * px, 0, Math.PI * 2);
        ctx.fillStyle = '#e74757'; ctx.fill();
      }
      }
      if (preview.area?.length) {
        ctx.beginPath();
        preview.area.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
        ctx.closePath();
        const enclose = preview.areaStyle === 'enclose', cross = preview.areaStyle === 'cross';
        ctx.fillStyle = enclose ? 'rgba(208,32,32,0.06)' : cross ? 'rgba(16,160,48,0.06)' : 'rgba(255,215,85,0.12)';
        ctx.fill('evenodd');
        ctx.strokeStyle = enclose ? '#d02020' : cross ? '#10a030' : '#ffdb59'; ctx.lineWidth = (enclose || cross ? 1 : 2) * px;
        ctx.setLineDash(enclose ? [] : [5 * px, 3 * px]); ctx.stroke();
      }
      ctx.restore();
    }
    if (this.offsetPreview) {
      ctx.strokeStyle = '#ff6020';
      ctx.setLineDash([4 * px, 2 * px]);
      ctx.lineWidth = 1.5 * px;
      ctx.stroke(subsToPath2D(this.offsetPreview));
      ctx.setLineDash([]);
    }

    // Konstruktion prüfen: Befunde markieren
    if (this.checkMarks && this.checkIssues.length) this.drawCheckMarks(ctx, px);

    // Verbindungen: gewählte Kanten (nummeriert), Kante unter dem Mauszeiger und Vorschau
    if (this.tool === 'joint') {
      ctx.save();
      // A straight edge, or a curve with its smooth run (#513)
      const edge = (p: EdgePick) => {
        const pts = pickPoints(p);
        ctx.beginPath();
        pts.forEach((q, i) => (i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y)));
        ctx.stroke();
        return pts;
      };
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (this.jointHover) {
        ctx.strokeStyle = SNAP_COLOR;
        ctx.lineWidth = 4 * px;
        edge(this.jointHover);
      }
      this.validJointPicks().forEach((p, i) => {
        ctx.strokeStyle = '#ff6020';
        ctx.lineWidth = 4 * px;
        const pts = edge(p);
        // Marker in the middle of a straight edge, on the middle point of a curve
        const a = pts[0],
          b = pts[pts.length - 1];
        const mid = pts.length > 2 ? pts[Math.floor(pts.length / 2)] : { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const mx = mid.x,
          my = mid.y;
        // Arbeitsflächen-Skalierung: Zahl und Markierung wachsen gemeinsam
        const fWs = groupFactor(this.typo, 'workspace');
        ctx.fillStyle = '#ff6020';
        ctx.beginPath();
        ctx.arc(mx, my, 8 * px * fWs, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.font = `bold ${11 * px * fWs}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(i + 1), mx, my + 0.5 * px);
      });
      if (this.jointPreview) {
        ctx.strokeStyle = '#ff6020';
        ctx.setLineDash([4 * px, 2 * px]);
        ctx.lineWidth = 1.5 * px;
        ctx.stroke(subsToPath2D(this.jointPreview));
        ctx.setLineDash([]);
      }
      ctx.restore();
    }

    // Kanten-Werkzeug: gewählte Kanten (nummeriert), Kante unter dem Mauszeiger und Vorschau
    if (this.tool === 'fillet') {
      ctx.save();
      const edge = (p: EdgePick) => {
        const pts = pickPoints(p);
        ctx.beginPath();
        pts.forEach((q, i) => (i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y)));
        ctx.stroke();
        return pts;
      };
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (this.filletHover) {
        ctx.strokeStyle = SNAP_COLOR;
        ctx.lineWidth = 4 * px;
        edge(this.filletHover);
      }
      this.validFilletPicks().forEach((p, i) => {
        ctx.strokeStyle = '#ff6020';
        ctx.lineWidth = 4 * px;
        const pts = edge(p);
        const a = pts[0], b = pts[pts.length - 1];
        const mid = pts.length > 2 ? pts[Math.floor(pts.length / 2)] : { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const fWs = groupFactor(this.typo, 'workspace');
        ctx.fillStyle = '#ff6020';
        ctx.beginPath();
        ctx.arc(mid.x, mid.y, 8 * px * fWs, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.font = `bold ${11 * px * fWs}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(i + 1), mid.x, mid.y + 0.5 * px);
      });
      if (this.filletPreview) {
        ctx.strokeStyle = '#ff6020';
        ctx.setLineDash([4 * px, 2 * px]);
        ctx.lineWidth = 1.5 * px;
        ctx.stroke(subsToPath2D(this.filletPreview));
        ctx.setLineDash([]);
      }
      ctx.restore();
    }

    // Trimmen: Abschnitt unter dem Mauszeiger rot
    if (this.tool === 'trim' && this.trimHover) {
      ctx.save();
      ctx.strokeStyle = '#e02020';
      ctx.lineWidth = 3 * px;
      ctx.lineCap = 'round';
      ctx.stroke(subsToPath2D([this.trimHover.piece]));
      ctx.restore();
    }

    // Verlängern: bei Ziel grüne Vorschau bis zum aktiven Kandidaten, alle
    // Kandidaten als Punkte, der aktive mit größerem Kreis; ohne Ziel (path
    // leer) wird nichts gezeichnet — den Zustand meldet der Hint.
    if (this.tool === 'extend' && this.extendHover && this.extendHover.path.length > 1) {
      const h = this.extendHover;
      const cand = h.cands[h.cand];
      ctx.save();
      ctx.strokeStyle = '#20a020';
      ctx.lineWidth = 3 * px;
      ctx.lineCap = 'round';
      const p = new Path2D();
      // Der Canvas ist hier bereits auf Weltkoordinaten transformiert.
      h.path.forEach(({ x, y }, i) => {
        if (i) p.lineTo(x, y);
        else p.moveTo(x, y);
      });
      ctx.stroke(p);
      if (cand) {
        for (const { pt } of h.cands) {
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 3 * px, 0, 2 * Math.PI);
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(cand.pt.x, cand.pt.y, 5 * px, 0, 2 * Math.PI);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Startpunkt: Knoten und Startpfeile der gewählten Formen und der Form unter dem Mauszeiger
    if (this.tool === 'start') this.drawStartPoints(ctx, px);

    // Array-Vorschau: Umrisse der Kopien
    if (this.arrayPreview && this.sel.length) {
      const p = new Path2D();
      for (const M of this.arrayPreview.slice(1)) {
        for (const [leaf, m] of visibleLeaves(this.sel, M)) {
          const s = leaf.shape;
          const local = s.kind === 'text' ? textOutline(s)?.path : s.kind === 'image' && s.edit === undefined ? rectPath(s.w, s.h) : localPath(s, m);
          if (local) p.addPath(local, new DOMMatrix(m));
        }
      }
      ctx.strokeStyle = '#ff6020';
      ctx.setLineDash([4 * px, 2 * px]);
      ctx.lineWidth = 1.2 * px;
      ctx.stroke(p);
      ctx.setLineDash([]);
      if (this.arrayCenter) {
        const { x, y } = this.arrayCenter;
        ctx.lineWidth = 1.5 * px;
        ctx.beginPath();
        ctx.moveTo(x - 7 * px, y);
        ctx.lineTo(x + 7 * px, y);
        ctx.moveTo(x, y - 7 * px);
        ctx.lineTo(x, y + 7 * px);
        ctx.stroke();
      }
    }

    // Laserkopf (Werkstückkoordinaten der Maschine, y nach oben)
    if (this.laserPos) {
      const lx = this.laserPos.x,
        ly = bed.h - this.laserPos.y;
      ctx.strokeStyle = '#e02020';
      ctx.lineWidth = 1.5 * px;
      ctx.beginPath();
      ctx.arc(lx, ly, 5 * px, 0, Math.PI * 2);
      ctx.moveTo(lx - 9 * px, ly);
      ctx.lineTo(lx + 9 * px, ly);
      ctx.moveTo(lx, ly - 9 * px);
      ctx.lineTo(lx, ly + 9 * px);
      ctx.stroke();
    }

    // Geplante Laserstartpunkte (opt-in): ein Punkt je geplanter Bahn/Füllblock auf der vorgesehenen Bahn
    if (this.showStartPoints && this.startPointsCache?.length) {
      const pts = this.startPointsCache;
      const dark = this.canvasDark || this.themeDark;
      // Dichte Jobs pro kleinem Bildschirmbereich (START_MARKER_CELL_PX) zusammenfassen (gleiche
      // Einteilung wie die Vorschau, hier in Weltkoordinaten); Startdaten bleiben unverändert
      const dense = pts.length > START_MARKER_DENSE_N;
      const q = (dense ? START_MARKER_CELL_PX : START_MARKER_FINE_PX) / this.view.zoom;
      const seen = new Set<string>();
      ctx.beginPath();
      for (const p of pts) {
        const key = startBinKey(p.x, p.y, q);
        if (seen.has(key)) continue;
        seen.add(key);
        ctx.moveTo(p.x + START_MARKER_R_PX * px, p.y);
        ctx.arc(p.x, p.y, START_MARKER_R_PX * px, 0, Math.PI * 2);
      }
      const style = startMarkerStyle(dark, this.startPointColor);
      ctx.fillStyle = style.fill;
      ctx.strokeStyle = style.stroke;
      ctx.lineWidth = 1.5 * px;
      ctx.fill();
      ctx.stroke();
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.renderGuides(ctx);
    this.renderOverlay(ctx);
    this.renderRulers(ctx);
  }

  renderOverlay(this: Editor, ctx: CanvasRenderingContext2D) {
    const T = this.colors;
    if(this.overlapHover && this.doc.objs.includes(this.overlapHover) && this.selectable(this.overlapHover)) {
      ctx.save();ctx.translate(this.view.ox,this.view.oy);ctx.scale(this.view.zoom,this.view.zoom);
      ctx.strokeStyle='#e0218a';ctx.lineWidth=3/this.view.zoom;ctx.setLineDash([]);
      for(const [leaf,m] of visibleLeaves([this.overlapHover])) if(this.layer(leaf.layer).show)ctx.stroke(cachedWorldPath(leaf,m));
      ctx.restore();
    }
    if(this.drag?.type==='freehand-edit') {
      ctx.save();ctx.strokeStyle='#e0218a';ctx.lineWidth=2;ctx.beginPath();
      this.drag.points.forEach((point,i)=>{const p=this.toScreen(point);if(i)ctx.lineTo(p.x,p.y);else ctx.moveTo(p.x,p.y)});ctx.stroke();ctx.restore();
    }
    // Auswahlrahmen
    const b = this.selBounds();
    // Im Skizzenmodus keine Dok-Auswahl zeigen: das Skizzen-Objekt bleibt beim
    // Skizzeneintritt selektiert, Rahmen und Griffe wären dort tot (pointer.ts leitet alles an sketchDown).
    if (b && this.tool !== 'node' && !this.sketchEdit) {
      const hs = this.handlePoints(b);
      ctx.strokeStyle = T.sel;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(hs[0].x + HANDLE_OFF, hs[0].y + HANDLE_OFF, hs[4].x - hs[0].x - 2 * HANDLE_OFF, hs[4].y - hs[0].y - 2 * HANDLE_OFF);
      ctx.setLineDash([]);
      hs.forEach((h, i) => {
        if (this.rotateMode) {
          if (i % 2) return;
          const cx = hs[0].x + (hs[4].x - hs[0].x) / 2,
            cy = hs[0].y + (hs[4].y - hs[0].y) / 2;
          const a = Math.atan2(h.y - cy, h.x - cx);
          ctx.beginPath();
          ctx.arc(h.x, h.y, 6, a + Math.PI / 2 - 0.9, a + Math.PI / 2 + 0.9 + Math.PI);
          ctx.strokeStyle = T.sel;
          ctx.lineWidth = 2;
          ctx.stroke();
          return;
        }
        ctx.fillStyle = T.handleFill;
        ctx.strokeStyle = T.sel;
        ctx.lineWidth = 1;
        const hz = this.handleSize ?? DEFAULT_HANDLE_SIZE, hh = hz / 2;
        ctx.fillRect(h.x - hh, h.y - hh, hz, hz);
        ctx.strokeRect(h.x - hh + 0.5, h.y - hh + 0.5, hz - 1, hz - 1);
      });
      if (this.rotateMode) {
        const c = this.toScreen(this.rotationCenter()!);
        ctx.beginPath();
        ctx.arc(c.x, c.y, 5, 0, Math.PI * 2);
        ctx.strokeStyle = T.sel;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(c.x - 6, c.y);
        ctx.lineTo(c.x + 6, c.y);
        ctx.moveTo(c.x, c.y - 6);
        ctx.lineTo(c.x, c.y + 6);
        ctx.strokeStyle = T.sel;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      const rr = this.rectRadiusScreen();
      if (rr) {
        ctx.fillStyle = T.handleFill;
        ctx.strokeStyle = T.sel;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(rr.x, rr.y, 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }
    // Derived Bézier curve: square anchors, round tangent controls.
    const se = this.shaperEdit;
    if (se && this.shaperEditValid()) {
      const hz = this.handleSize ?? DEFAULT_HANDLE_SIZE, hh = hz / 2;
      ctx.fillStyle = T.handleFill;
      ctx.strokeStyle = T.sel;
      ctx.lineWidth = 1;
      const path = gestureSpline(se, this.shaperSmoothing).path;
      ctx.save();
      ctx.setLineDash([]);
      ctx.beginPath();
      path.nodes.forEach((n, i) => {
        const q = this.toScreen(n);
        if (!i) ctx.moveTo(q.x, q.y);
        else {
          const a = path.nodes[i - 1], c = this.toScreen(a.cout ?? a), d = this.toScreen(n.cin ?? n);
          ctx.bezierCurveTo(c.x, c.y, d.x, d.y, q.x, q.y);
        }
      });
      ctx.stroke();
      for (const n of path.nodes) {
        const a = this.toScreen(n);
        for (const control of [n.cin, n.cout]) if (control) {
          const q = this.toScreen(control);
          ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(q.x, q.y); ctx.stroke();
          ctx.beginPath(); ctx.arc(q.x, q.y, Math.max(2, hh - 1), 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        }
      }
      for (const p of path.nodes) {
        const q = this.toScreen(p);
        ctx.fillRect(q.x - hh, q.y - hh, hz, hz);
        ctx.strokeRect(q.x - hh + 0.5, q.y - hh + 0.5, hz - 1, hz - 1);
      }
      ctx.restore();
    }
    // Winkelanzeige beim Drehen
    const d = this.drag;
    if (d && d.type === 'rotate') {
      const q = this.toScreen(this.cursor);
      const label = `${degreeNumber(d.angle)}°`;
      // Arbeitsflächen-Skalierung: Schrift und Box wachsen gemeinsam (Baseline: 12/18/10/19)
      const fWs = groupFactor(this.typo, 'workspace');
      ctx.font = `${12 * fWs}px system-ui, sans-serif`;
      const w = ctx.measureText(label).width + 10;
      ctx.fillStyle = T.label;
      ctx.fillRect(q.x + 14, q.y + 10, w, 18 * fWs);
      ctx.fillStyle = T.labelText;
      ctx.textBaseline = 'middle';
      ctx.fillText(label, q.x + 14 + 5 * fWs, q.y + 10 + 9 * fWs);
      const c = this.toScreen(d.center);
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = T.sel;
      ctx.beginPath();
      ctx.moveTo(c.x, c.y);
      ctx.lineTo(q.x, q.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    // Auswahlrechteck
    if (d && d.type === 'marquee') {
      const a = this.toScreen(d.start),
        c = this.toScreen(d.end);
      const enclose = c.x >= a.x;
      ctx.strokeStyle = enclose ? '#d02020' : '#10a030';
      ctx.fillStyle = enclose ? 'rgba(208,32,32,0.06)' : 'rgba(16,160,48,0.06)';
      ctx.setLineDash(enclose ? [] : [5, 3]);
      ctx.fillRect(a.x, a.y, c.x - a.x, c.y - a.y);
      ctx.strokeRect(a.x + 0.5, a.y + 0.5, c.x - a.x, c.y - a.y);
      ctx.setLineDash([]);
    }
    // Textrahmen im Entstehen
    if (d && d.type === 'textframe' && d.end !== d.start) {
      const a = this.toScreen(d.start),
        c = this.toScreen(d.end);
      ctx.strokeStyle = T.sel;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(a.x + 0.5, a.y + 0.5, c.x - a.x, c.y - a.y);
      ctx.setLineDash([]);
    }
    if (d && d.type === 'nodebox') {
      const a = this.toScreen(d.start),
        c = this.toScreen(d.end);
      ctx.strokeStyle = T.sel;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(a.x + 0.5, a.y + 0.5, c.x - a.x, c.y - a.y);
      ctx.setLineDash([]);
    }
    if(d?.type==='lasso') {
      ctx.save();ctx.strokeStyle=d.touch?'#ff6020':T.sel;ctx.fillStyle=d.touch?'#ff602020':(this.dark?'#5b93f520':'#3070ff20');ctx.lineWidth=1;ctx.setLineDash([4,3]);ctx.beginPath();
      d.points.forEach((p,i)=>{const q=this.toScreen(p);if(i)ctx.lineTo(q.x,q.y);else ctx.moveTo(q.x,q.y)});
      ctx.closePath();ctx.fill('evenodd');ctx.stroke();ctx.restore();
    }
    // Bogenwerkzeug: Mitte, Radiushilfe und gesetzte Punkte im Bildschirmraum (nicht doppelt transformiert)
    const arcDraft = this.tool === 'arc' ? this.arcDraft : null;
    if (arcDraft) {
      ctx.save();
      ctx.strokeStyle = T.sel;
      ctx.fillStyle = T.handleFill;
      ctx.lineWidth = 1.5;
      if (arcDraft.mode === 'center') {
        const c = this.toScreen(arcDraft.center);
        ctx.beginPath();
        ctx.moveTo(c.x - 7, c.y); ctx.lineTo(c.x + 7, c.y);
        ctx.moveTo(c.x, c.y - 7); ctx.lineTo(c.x, c.y + 7);
        ctx.stroke();
        if (arcDraft.radius > 0) {
          if (arcDraft.phase === 2) {
            ctx.setLineDash([4, 3]);
            ctx.beginPath(); ctx.arc(c.x, c.y, arcDraft.radius * this.view.zoom, 0, Math.PI * 2); ctx.stroke();
            ctx.setLineDash([]);
          }
          const s = this.toScreen(arcDraft.start);
          ctx.setLineDash([3, 3]);
          ctx.beginPath(); ctx.moveTo(c.x, c.y); ctx.lineTo(s.x, s.y); ctx.stroke();
          ctx.setLineDash([]);
          const ah = 3.5 * this.handleScale();
          ctx.fillRect(s.x - ah, s.y - ah, 2 * ah, 2 * ah);
          ctx.strokeRect(s.x - ah + 0.5, s.y - ah + 0.5, 2 * ah - 1, 2 * ah - 1);
        }
      } else {
        for (const pt of [arcDraft.start, arcDraft.mid, arcDraft.end].slice(0, arcDraft.phase)) {
          const q = this.toScreen(pt);
          const ah = 3.5 * this.handleScale();
          ctx.fillRect(q.x - ah, q.y - ah, 2 * ah, 2 * ah);
          ctx.strokeRect(q.x - ah + 0.5, q.y - ah + 0.5, 2 * ah - 1, 2 * ah - 1);
        }
      }
      ctx.restore();
    }
    // Knoten
    for (const o of this.tool === 'node' || this.tool === 'freehand-edit' ? this.nodeTargets() : []) {
      const scr = (p: Pt) => this.toScreen(apply(o.m, p.x, p.y));
      const sel = this.nodeSelection(o);
      const subsO = shapeSubs(o.shape);
      // Segmente zwischen ausgewählten Knoten hervorheben (Ziel für Gerade/Kurve)
      const selectedSegments = this.segmentSelection(o);
      if (sel.size >= 2 || selectedSegments.size) {
        ctx.strokeStyle = '#ff6020';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        subsO.forEach((sp, si) =>
          segments(sp).forEach((sg, gi) => {
            if (!selectedSegments.has(`${si}:${gi}`) && (!sel.has(`${si}:${sg.ia}`) || !sel.has(`${si}:${sg.ib}`))) return;
            const a = scr(sg.a), c1 = scr(sg.c1), c2 = scr(sg.c2), b = scr(sg.b);
            ctx.moveTo(a.x, a.y);
            if (sg.curve) ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, b.x, b.y);
            else ctx.lineTo(b.x, b.y);
          }),
        );
        ctx.stroke();
      }
      subsO.forEach((sp, si) => {
        sp.nodes.forEach((n, ni) => {
          const q = scr(n);
          for (const which of ['cin', 'cout'] as const) {
            const hp = n[which];
            if (!hp) continue;
            const hq = scr(hp);
            ctx.strokeStyle = T.nodeLine;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(q.x, q.y);
            ctx.lineTo(hq.x, hq.y);
            ctx.stroke();
            const hot = this.nodeHover?.obj === o && this.nodeHover.sub === si && this.nodeHover.idx === ni && this.nodeHover.which === which;
            const pickedHandle=this.handleSelection(o).has(`${si}:${ni}:${which}`);
            ctx.fillStyle = hot ? '#ff6020' : pickedHandle?T.sel:T.handleFill;
            ctx.beginPath();
            ctx.arc(hq.x, hq.y, 3.5 * this.handleScale(), 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }
          const hot = this.nodeHover?.obj === o && this.nodeHover.sub === si && this.nodeHover.idx === ni && this.nodeHover.which === 'p';
          const picked = sel.has(`${si}:${ni}`);
          const col = ni === 0 ? '#20a040' : T.sel;
          // ausgewählt: gefüllt, sonst hohl
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = hot ? '#ff6020' : col;
          ctx.fillStyle = hot ? '#ff6020' : picked ? col : T.handleFill;
          const r = (picked ? 4.5 : 3.5) * this.handleScale();
          ctx.fillRect(q.x - r, q.y - r, 2 * r, 2 * r);
          ctx.strokeRect(q.x - r, q.y - r, 2 * r, 2 * r);
        });
      });
      if (this.segHover && this.segHover.obj === o) {
        const sg = segments(shapeSubs(o.shape)[this.segHover.sub])[this.segHover.seg];
        const t = this.segHover.t;
        const p = sg.curve ? bezierPt(sg.a, sg.c1, sg.c2, sg.b, t) : { x: sg.a.x + (sg.b.x - sg.a.x) * t, y: sg.a.y + (sg.b.y - sg.a.y) * t };
        const q = scr(p);
        ctx.strokeStyle = '#ff6020';
        ctx.beginPath();
        ctx.arc(q.x, q.y, 4, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    this.renderCenters(ctx);
    if (this.tool === 'relate') this.renderRelations(ctx);
    if (this.tool === 'measure') this.renderMeasure(ctx);
    if (this.sketchEdit) this.renderSketch(ctx);
    this.renderSnap(ctx);
    // Kurvenwerkzeug: gesetzte Anker und Anfasser im Screen-Space (konsistent zum Knoten-Werkzeug)
    if (this.tool === 'curvature' && this.draft && this.draft.nodes.length) {
      const closeHit = this.draftCloseHit();
      const preview = curvaturePreview(this.draft, this.drag ? null : this.cursor, closeHit);
      const active = this.drag?.type === 'linenode' ? this.draft.nodes.indexOf(this.drag.node) : -1;
      for (const [i, mk] of draftHandleMarks(preview.nodes, this.draft.nodes.length).entries()) {
        const q = this.toScreen(mk.anchor);
        for (const arm of mk.arms) {
          const hq = this.toScreen(arm);
          ctx.strokeStyle = T.nodeLine;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(q.x, q.y);
          ctx.lineTo(hq.x, hq.y);
          ctx.stroke();
          ctx.fillStyle = T.handleFill;
          ctx.beginPath();
          ctx.arc(hq.x, hq.y, 3.5 * this.handleScale(), 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
        ctx.lineWidth = i === active ? 2 : 1.5;
        ctx.strokeStyle = i === 0 ? '#20a040' : T.sel;
        ctx.fillStyle = T.handleFill;
        const r = 3.5 * this.handleScale();
        ctx.fillRect(q.x - r, q.y - r, 2 * r, 2 * r);
        ctx.strokeRect(q.x - r, q.y - r, 2 * r, 2 * r);
      }
    }
    // Startknoten der Linie hervorheben (Schließen)
    if (this.draft && this.draft.nodes.length >= 2) {
      const q = this.toScreen(this.draft.nodes[0]);
      ctx.strokeStyle = '#20a040';
      ctx.lineWidth = this.draftCloseHit() ? 2 : 1.5;
      ctx.strokeRect(q.x - 5, q.y - 5, 10, 10);
    }
    // Bettmittel-Kreuz (Edit → Settings → Darstellung → Arbeitsfläche)
    if (this.bedCenterCross) {
      const bed = this.doc.bed;
      const c = this.toScreen({ x: bed.w / 2, y: bed.h / 2 });
      ctx.strokeStyle = T.sel;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(c.x - 9, c.y); ctx.lineTo(c.x + 9, c.y);
      ctx.moveTo(c.x, c.y - 9); ctx.lineTo(c.x, c.y + 9);
      ctx.stroke();
    }
    // Vollbild-Fadenkreuz an der Zeigerposition (Edit → Settings → Darstellung → Arbeitsfläche)
    if (this.showCrosshair && this.cursorOnCanvas) {
      const c = this.toScreen(this.cursor);
      ctx.save();
      ctx.globalAlpha = 0.35;
      ctx.strokeStyle = T.sel;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, c.y); ctx.lineTo(this.w, c.y);
      ctx.moveTo(c.x, 0); ctx.lineTo(c.x, this.h);
      ctx.stroke();
      ctx.restore();
    }
    // Bild-Entwurf: 8 Zuschnitt-Griffe bzw. 4 Perspektiv-Ecken in Bild-lokalen Achsen
    renderImageCropOverlay(this, ctx);
  }

  /** Befunde aus „Konstruktion prüfen“: Stellen farbig nach Schwere, der angeklickte Befund kräftiger */
  drawCheckMarks(this: Editor, ctx: CanvasRenderingContext2D, px: number) {
    const COLORS = { error: '#e02020', warn: '#ff8a00', info: '#2f8fe8' };
    ctx.save();
    ctx.lineCap = ctx.lineJoin = 'round';
    const active = this.checkActive;
    for (const x of [...this.checkIssues.filter((i) => i.key !== active?.key), ...(active ? [active] : [])]) {
      const on = x.key === active?.key;
      ctx.strokeStyle = COLORS[x.level];
      ctx.globalAlpha = on ? 0.95 : 0.55;
      ctx.lineWidth = (on ? 5 : 3.5) * px;
      ctx.setLineDash(x.kind === 'bed' || x.kind === 'import' ? [6 * px, 4 * px] : []);
      if (x.kind === 'bed' || x.kind === 'import') ctx.lineWidth = (on ? 2.5 : 1.5) * px;
      ctx.beginPath();
      for (const l of x.lines) {
        if (!l.length) continue;
        ctx.moveTo(l[0].x, l[0].y);
        for (let i = 1; i < l.length; i++) ctx.lineTo(l[i].x, l[i].y);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.lineWidth = (on ? 2.5 : 1.5) * px;
      for (const p of x.pts) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, (on ? 10 : 7) * px, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  /**
   * Mittelpunktkreuze von Kreisen, Ellipsen, Vielecken und großen Bögen (auch Löchern in Pfaden).
   * „auto“: gewählte Objekte, Objekt unter dem Mauszeiger und Mittelpunkte in der Nähe des Mauszeigers.
   */
  renderCenters(this: Editor, ctx: CanvasRenderingContext2D) {
    const mode = this.centerMarks;
    if (mode === 'off') return;
    const focus = new Set<Obj>(this.sel);
    if (this.centerHover) focus.add(this.centerHover);
    const cur = this.toScreen(this.cursor);
    const NEAR = 40;
    ctx.save();
    ctx.lineWidth = 1;
    ctx.strokeStyle = SNAP_COLOR;
    ctx.beginPath();
    const seen: Pt[] = [];
    for (const top of this.viewObjects()) {
      const inFocus = mode === 'all' || focus.has(top);
      for (const [leaf, m] of visibleLeaves([top])) {
        if (!this.layer(leaf.layer).show || leaf.shape.kind === 'text') continue;
        for (const c of shapeCenters(leaf.shape, () => shapeSubs(leaf.shape))) {
          if (!shownMark(c)) continue;
          const q = this.toScreen(apply(m, c.x, c.y));
          if (q.x < RULER || q.y < RULER || q.x > this.w || q.y > this.h) continue;
          if (!inFocus && Math.hypot(q.x - cur.x, q.y - cur.y) > NEAR) continue;
          // konzentrische Kreise nur einmal markieren
          if (seen.some((p) => Math.abs(p.x - q.x) < 0.5 && Math.abs(p.y - q.y) < 0.5)) continue;
          seen.push(q);
          const x = Math.round(q.x) + 0.5,
            y = Math.round(q.y) + 0.5;
          ctx.moveTo(x - 7, y);
          ctx.lineTo(x - 2, y);
          ctx.moveTo(x + 2, y);
          ctx.lineTo(x + 7, y);
          ctx.moveTo(x, y - 7);
          ctx.lineTo(x, y - 2);
          ctx.moveTo(x, y + 2);
          ctx.lineTo(x, y + 7);
          ctx.rect(x - 0.5, y - 0.5, 1, 1);
        }
      }
    }
    ctx.stroke();
    ctx.restore();
  }

  /**
   * Skizzenmodus: übrige Arbeitsfläche abdunkeln, Elemente in Zustandsfarbe (blau = unterbestimmt, neutral =
   * voll bestimmt, grau = nicht ausgewertet, Pfirsich-Marker = offenes Ende, rot = Widerspruch),
   * Hilfsgeometrie gestrichelt, Punkte, Beziehungssymbole und Bemaßungen.
   */
  renderSketch(this: Editor, ctx: CanvasRenderingContext2D) {
    this.syncSketch();
    const s = this.sketchEdit;
    if (!s) return;
    const sk = s.sk;
    const T = this.colors;
    const dpr = this.dpr;
    ctx.save();
    ctx.fillStyle = this.dark ? 'rgba(18,20,24,0.6)' : 'rgba(255,255,255,0.62)';
    ctx.fillRect(RULER, RULER, this.w - RULER, this.h - RULER);
    const base = this.dark ? '#e4e9f0' : '#222936';
    const bad = new Set([...solveDiagnostics(s.status), ...(s.rejectedDiagnostics ?? [])].flatMap((issue) => issue.ids));
    const conflicting = new Set(solveDiagnostics(s.status).filter((issue) => issue.kind === 'conflict').flatMap((issue) => issue.ids));
    const SEL = '#ff6020',
      DIM = '#d0451b';
    const mode = this.dark ? 'dark' : 'light';
    const related = new Set<number>(), conflictGeometry = new Set<number>();
    for (const c of sk.cons) for (const id of c.r) {
      if (s.sel.has(c.id) || s.hover?.id === c.id) related.add(id);
      if (conflicting.has(c.id)) conflictGeometry.add(id);
    }
    const definitionColor = (id: number) => {
      const state = s.status?.ok ? s.status.definition?.get(id) : undefined;
      return state === 'fixed' ? base : state === 'free' ? SKETCH_STATE_COLORS.free[mode] : SKETCH_STATE_COLORS.unknown[mode];
    };
    const colorOf = (id: number) => conflictGeometry.has(id) ? (this.dark ? '#ff7777' : '#b52626')
      : s.sel.has(id) ? SEL : s.hover?.id === id || related.has(id) ? SNAP_COLOR : definitionColor(id);
    // Elemente in Skizzenkoordinaten zeichnen
    const { zoom: z, ox, oy } = this.view;
    const m = s.m;
    const k = this.skScale() || 1;
    const vis = sketchVisibilityOf(s);
    // Sichtbarer Ausschnitt in Skizzenkoordinaten (für unendliche Linien).
    const toSketch = (sx: number, sy: number) => apply(inv(m), (sx - ox) / z, (sy - oy) / z);
    const corners = [toSketch(RULER, RULER), toSketch(this.w, this.h)];
    const viewRect = {
      minX: Math.min(corners[0].x, corners[1].x), minY: Math.min(corners[0].y, corners[1].y),
      maxX: Math.max(corners[0].x, corners[1].x), maxY: Math.max(corners[0].y, corners[1].y),
    };
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.transform(z, 0, 0, z, ox, oy);
    ctx.transform(m[0], m[1], m[2], m[3], m[4], m[5]);
    for (const e of sk.ents) {
      // Sichtbarkeitsschalter des Seitenmenüs: reine Anzeige (kein Einfluss auf Geometrie/Ausgabe).
      if (!isEntVisible(e, vis)) continue;
      ctx.beginPath();
      if (e.t === 'point') {
        if (!vis.points) continue;
        // Einzelpunkt als bildschirmkonstantes X-Kreuz (kein Profil, keine Offen-Farbe)
        const p = ptOf(sk, e.p);
        if (!p) continue;
        const h = 4 / k;
        ctx.moveTo(p.x - h, p.y - h);
        ctx.lineTo(p.x + h, p.y + h);
        ctx.moveTo(p.x - h, p.y + h);
        ctx.lineTo(p.x + h, p.y - h);
      } else if (e.t === 'line') {
        const a = ptOf(sk, e.a),
          b = ptOf(sk, e.b);
        if (!a || !b) continue;
        // Unendlich: über die Viewportgrenzen verlängert zeichnen (Solver sieht weiter die 2-Punkt-Linie).
        const ends = e.infinite ? infiniteLineEnds(a, b, viewRect) : null;
        const from = ends?.[0] ?? a, to = ends?.[1] ?? b;
        ctx.moveTo(from.x, from.y);
        ctx.lineTo(to.x, to.y);
      } else {
        const c = ptOf(sk, e.c);
        if (!c) continue;
        if (e.t === 'circle') ctx.arc(c.x, c.y, e.r, 0, Math.PI * 2);
        else if (e.t === 'arc') ctx.arc(c.x, c.y, e.r, e.a0, e.a1);
        else {
          // Volle Ellipse, rotiert um die Hauptachse (Mitte c → Ende m); aux gestrichelt wie Kreis.
          const m = ptOf(sk, e.m);
          if (!m) continue;
          const dx = m.x - c.x, dy = m.y - c.y, major = Math.hypot(dx, dy);
          if (!(major > 0) || !(e.r > 0)) continue;
          ctx.ellipse(c.x, c.y, major, e.r, Math.atan2(dy, dx), 0, Math.PI * 2);
        }
      }
      ctx.strokeStyle = colorOf(e.id);
      ctx.lineWidth = (s.sel.has(e.id) || s.hover?.id === e.id ? 2.5 : 1.6) / k;
      // Mittellinie: Strich-Punkt; Hilfsgeometrie (aux): gestrichelt; sonst voll.
      ctx.setLineDash(e.t === 'line' && e.centerline ? [12 / k, 4 / k, 2.5 / k, 4 / k] : e.aux ? [6 / k, 4 / k] : []);
      ctx.stroke();
    }
    // Offene Enden: Pfirsich-Marker (bildschirmkonstant wie das Punkt-X-Kreuz), über Auswahl/Hover
    // sichtbar, aber klein; ersetzt die Bestimmungs-Strichfarbe nicht.
    const openEnds = sketchOpenEndPts(sk);
    if (openEnds.length) {
      ctx.save();
      ctx.fillStyle = SKETCH_STATE_COLORS.openMarker[mode];
      for (const p of openEnds) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 3.5 / k, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
    // Muster-Badges (Phase 4): je Muster eine dezente Glyphe am Anker (Quellenschwerpunkt,
    // sonst Kreismitte/erster Quellpunkt — siehe patternBadgeAnchor). Violett-Ring mit Punkt,
    // eigene Farbe/Form gegenüber Vorschau (grün) und Pfeilen (orange/blau). Reine Anzeige:
    // liest nur, mutiert nie den Input.
    if (sk.patterns?.length) {
      ctx.save();
      ctx.strokeStyle = '#7a4fd0';
      ctx.fillStyle = '#7a4fd0';
      ctx.lineWidth = 1.6 / k;
      for (const pattern of sk.patterns) {
        const a = patternBadgeAnchor(sk, pattern);
        if (!a) continue;
        ctx.beginPath();
        ctx.arc(a.x, a.y, 5 / k, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(a.x, a.y, 1.4 / k, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
    ctx.setLineDash([]);
    if (s.polyline) {
      const draft = s.polyline;
      ctx.strokeStyle = SNAP_COLOR;
      ctx.lineWidth = 1.2 / k;
      ctx.setLineDash([5 / k, 3 / k]);
      ctx.beginPath();
      let from = draft.start;
      ctx.moveTo(from.x, from.y);
      const segment = (end: Pt, through?: Pt) => {
        const arc = through && sketchPolylineArc(from, through, end);
        if (arc && typeof arc !== 'string') {
          const { center: c, radius, forward } = arc;
          ctx.arc(c.x, c.y, radius, Math.atan2(from.y - c.y, from.x - c.x), Math.atan2(end.y - c.y, end.x - c.x), !forward);
        } else if (!through) ctx.lineTo(end.x, end.y);
        from = end;
      };
      for (const edge of draft.segments) segment(edge.end, edge.through);
      if (this.cursorOnCanvas) {
        if (s.polylineArc && !draft.through) ctx.moveTo(from.x, from.y);
        segment(this.skFromWorld(this.cursor), draft.through);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(draft.start.x, draft.start.y, 4 / k, 0, Math.PI * 2);
      ctx.stroke();
    }
    if (s.trimPreview) {
      const plan = s.trimPreview;
      ctx.beginPath();
      ctx.strokeStyle = s.tool === 'extend' ? SNAP_COLOR : SEL;
      ctx.lineWidth = 4 / k;
      ctx.setLineDash([6 / k, 3 / k]);
      if ('sides' in plan) {
        const [a, b] = plan.sides.map((side) => side.cut);
        if (plan.center) {
          const c = plan.center, start = plan.reverse ? b : a, end = plan.reverse ? a : b;
          ctx.arc(c.x, c.y, plan.size, Math.atan2(start.y - c.y, start.x - c.x), Math.atan2(end.y - c.y, end.x - c.x));
        } else {
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
        }
      } else if ('splitAt' in plan) {
        ctx.setLineDash([]);
        ctx.strokeStyle = SNAP_COLOR;
        ctx.arc(plan.splitAt.x, plan.splitAt.y, 5 / k, 0, Math.PI * 2);
      } else if (!('stroke' in plan)) {
        ctx.moveTo(plan.hit.x, plan.hit.y);
        ctx.lineTo(plan.drop.x, plan.drop.y);
      } else if ('center' in plan.stroke) {
        const { center, radius, start, end } = plan.stroke;
        ctx.arc(center.x, center.y, radius, start, end);
      } else {
        ctx.moveTo(plan.stroke.from.x, plan.stroke.from.y);
        ctx.lineTo(plan.stroke.to.x, plan.stroke.to.y);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if ((s.tool === 'polyline' || s.tool === 'centerRect' || isSketchShapePlacement(s.tool) || isSketchCircleTool(s.tool) || isSketchLineEdit(s.tool)) && s.polylineKeys) {
      const p = this.skFromWorld(isSketchLineEdit(s.tool) ? this.toWorld(s.polylineKeys.x, s.polylineKeys.y) : this.cursor);
      ctx.strokeStyle = SNAP_COLOR;
      ctx.lineWidth = 1.2 / k;
      const r = 5 / k;
      ctx.strokeRect(p.x - r, p.y - r, r * 2, r * 2);
    }
    if (s.translationPreview) {
      const { delta, subs } = s.translationPreview;
      ctx.save();
      ctx.translate(delta.x, delta.y);
      ctx.strokeStyle = SNAP_COLOR;
      ctx.lineWidth = 1.2 / k;
      ctx.setLineDash([5 / k, 3 / k]);
      ctx.stroke(subsToPath2D(subs));
      ctx.restore();
    }
    // Muster-Fenster: Kopien-Geometrie als grünes Overlay (auf geklontem Sketch berechnet — Dokument unberührt;
    // Budget-Guard: pro Belegungs-Signatur höchstens einmal aufgebaut, höchstens PATTERN_PREVIEW_SUB_CAP Subs gezeichnet).
    if (s.patternDraft) {
      const preview = cachedPatternPreviewGeom(s.sk, s.patternDraft, patternParamResolver(this.doc.params));
      if (preview && (preview.subs.length || preview.points.length)) {
        ctx.save();
        ctx.strokeStyle = '#1f9d55';
        ctx.lineWidth = 1.2 / k;
        ctx.setLineDash([5 / k, 3 / k]);
        for (const sub of preview.subs.slice(0, PATTERN_PREVIEW_SUB_CAP)) ctx.stroke(subsToPath2D([sub]));
        ctx.setLineDash([]);
        const h = 4 / k;
        for (const p of preview.points) {
          ctx.beginPath();
          ctx.moveTo(p.x - h, p.y - h);
          ctx.lineTo(p.x + h, p.y + h);
          ctx.moveTo(p.x - h, p.y + h);
          ctx.lineTo(p.x + h, p.y - h);
          ctx.stroke();
        }
        ctx.restore();
      }
      // Abstands-Pfeile (nur Rechteck, gültige Belegung): je Richtung ein Pfeil ab dem
      // Quellenschwerpunkt, eigene Farbe plus „1“/„2“-Beschriftung. Kreisfenster: kein Pfeil.
      const arrows = patternSpacingArrows(s.sk, s.patternDraft, patternParamResolver(this.doc.params));
      if (arrows?.length) {
        const colors = ['#ff6020', '#1f6fe0'];
        ctx.save();
        ctx.lineWidth = 2 / k;
        ctx.font = `${12 / k}px sans-serif`;
        ctx.textBaseline = 'middle';
        for (const a of arrows) {
          const col = colors[a.dir] ?? colors[0];
          const ex = a.origin.x + a.vec.x * a.spacing, ey = a.origin.y + a.vec.y * a.spacing;
          const len = Math.hypot(ex - a.origin.x, ey - a.origin.y);
          ctx.strokeStyle = col;
          ctx.fillStyle = col;
          ctx.beginPath();
          ctx.arc(a.origin.x, a.origin.y, 3 / k, 0, Math.PI * 2);
          ctx.fill();
          ctx.beginPath();
          ctx.moveTo(a.origin.x, a.origin.y);
          ctx.lineTo(ex, ey);
          ctx.stroke();
          if (len > 1e-9) {
            const ux = (ex - a.origin.x) / len, uy = (ey - a.origin.y) / len;
            const head = 8 / k, ang = Math.PI / 6;
            const c = Math.cos(ang), si = Math.sin(ang);
            ctx.beginPath();
            ctx.moveTo(ex, ey);
            ctx.lineTo(ex - head * (ux * c - uy * si), ey - head * (uy * c + ux * si));
            ctx.moveTo(ex, ey);
            ctx.lineTo(ex - head * (ux * c + uy * si), ey - head * (uy * c - ux * si));
            ctx.stroke();
            ctx.fillText(String(a.dir + 1), ex + (6 / k) * ux - 3 / k, ey + (6 / k) * uy);
          }
        }
        ctx.restore();
      }
    }
    if (isSketchTransform(s.tool) && (s.draft.length || s.mirrorLineMode)) {
      const mirror = s.tool === 'mirror', cursor = this.skFromWorld(this.cursor);
      const pointer = s.polylineKeys ?? s.snapPointer;
      const axis = mirror && s.mirrorLineMode && pointer && (this.cursorOnCanvas || s.polylineKeys) ? this.sketchMirrorAxis(pointer.x, pointer.y) : undefined;
      const m = axis ? sketchRigidMatrix(true, [axis[0]], axis[1]) : s.mirrorLineMode ? undefined : sketchRigidMatrix(mirror, s.draft, cursor);
      const preview = m && transformedSketch(sk, s.sel, m, mirror);
      ctx.save();
      ctx.strokeStyle = SNAP_COLOR;
      ctx.lineWidth = 1.2 / k;
      ctx.setLineDash([5 / k, 3 / k]);
      if (preview && 'sketch' in preview) ctx.stroke(subsToPath2D(sketchSubs({ ...preview.sketch, ents: preview.sketch.ents.filter((e) => s.sel.has(e.id)) })));
      const [pivot, from] = axis ?? s.draft, end = axis?.[1] ?? cursor;
      if (pivot) {
        ctx.beginPath();
        ctx.moveTo(pivot.x, pivot.y);
        ctx.lineTo(end.x, end.y);
        if (from && !axis) { ctx.moveTo(pivot.x, pivot.y); ctx.lineTo(from.x, from.y); }
        ctx.stroke();
      }
      ctx.restore();
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const scr = (p: { x: number; y: number }) => this.skToScreen(p);
    if (s.frame || s.frameKeys) {
      ctx.strokeStyle = SNAP_COLOR;
      ctx.lineWidth = 1.2;
      if (s.frame) {
        const { from, to } = s.frame;
        ctx.setLineDash(to.x < from.x ? [5, 3] : []);
        ctx.strokeRect(from.x, from.y, to.x - from.x, to.y - from.y);
        ctx.setLineDash([]);
      }
      if (s.frameKeys) ctx.strokeRect(s.frameKeys.x - 4, s.frameKeys.y - 4, 8, 8);
    }
    // Zeichnen im Entstehen
    if (s.draft.length && s.tool !== 'dim' && ((s.tool !== 'polygon' && !isSketchCircleTool(s.tool)) || this.cursorOnCanvas || s.polylineKeys || s.splitInsetPending)) {
      const cur = this.toScreen(this.cursor);
      const d0 = scr(s.draft[0]);
      ctx.strokeStyle = '#1f6fe0';
      ctx.lineWidth = 1.2;
      ctx.setLineDash([5, 3]);
      ctx.beginPath();
      if (s.tool === 'line' || (s.tool === 'constr' && isPointConstrMode(s.constrMode))) {
        const last = scr(s.draft[s.draft.length - 1]);
        ctx.moveTo(last.x, last.y);
        ctx.lineTo(cur.x, cur.y);
      } else if (s.tool === 'polygon') {
        const mode = s.polygonMode ?? 'inscribed';
        const vertices = mode === 'edge'
          ? sketchPolygonEdgeVertices(s.draft[0], this.skFromWorld(this.cursor), s.polygonSides ?? 6)
          : sketchPolygonVertices(s.draft[0], this.skFromWorld(this.cursor), s.polygonSides ?? 6, mode);
        vertices.forEach((vertex, i) => { const p = scr(vertex); if (i) ctx.lineTo(p.x, p.y); else ctx.moveTo(p.x, p.y); });
        if (vertices.length) ctx.closePath();
      } else if (s.tool === 'circleOffset') {
        const id = s.draftIds[0] ?? -1, position = this.skFromWorld(this.cursor);
        const split = s.splitInsetPending ?? planSplitInset(s.sk, id, position);
        const plan = split ? undefined : planSketchCircleOffset(s.sk, id, position);
        if (split) {
          for (const points of split.contours) {
            points.forEach((pt, i) => { const p = scr(pt); if (i) ctx.lineTo(p.x, p.y); else ctx.moveTo(p.x, p.y); });
            ctx.closePath();
          }
        } else if (plan) {
          const nodes = arcNodes(plan.center, plan.radius, 0, 2 * Math.PI);
          const start = scr(nodes[0]);
          ctx.moveTo(start.x, start.y);
          for (let i = 1; i < nodes.length; i++) {
            const a = scr(nodes[i - 1].cout!), b = scr(nodes[i].cin!), c = scr(nodes[i]);
            ctx.bezierCurveTo(a.x, a.y, b.x, b.y, c.x, c.y);
          }
          ctx.closePath();
        } else if (entOf(s.sk, id)?.t !== 'circle') {
          const candidate = planSmoothOffset(s.sk, id, position);
          if (candidate) for (const sub of sketchSubs(candidate)) {
            const start = scr(sub.nodes[0]);
            ctx.moveTo(start.x, start.y);
            for (let i = 0; i < sub.nodes.length; i++) {
              const a = sub.nodes[i], b = sub.nodes[(i + 1) % sub.nodes.length], end = scr(b);
              if (a.cout || b.cin) {
                const u = scr(a.cout ?? a), v = scr(b.cin ?? b);
                ctx.bezierCurveTo(u.x, u.y, v.x, v.y, end.x, end.y);
              } else ctx.lineTo(end.x, end.y);
            }
            ctx.closePath();
          }
        }
      } else if (s.tool === 'slot') {
        const slotMode = s.slotMode ?? 'centerToCenter';
        const [a, b, c] = s.draft;
        const edge = this.skFromWorld(this.cursor);
        if (slotMode === 'arcCenter' || slotMode === 'arcThreePoint') {
          const arc = slotMode === 'arcCenter'
            ? arcSlotCenterPreview(a, b, c, edge)
            : arcSlotThroughPreview(a, b, c, edge);
          if (!arc) {
            ctx.moveTo(d0.x, d0.y);
            ctx.lineTo(cur.x, cur.y);
          } else {
            const nodes = arcNodes(arc.c, arc.r, arc.a0, arc.a1);
            const first = scr(nodes[0]);
            ctx.moveTo(first.x, first.y);
            for (let j = 1; j < nodes.length; j++) {
              const u = scr(nodes[j - 1].cout!), v = scr(nodes[j].cin!), w = scr(nodes[j]);
              ctx.bezierCurveTo(u.x, u.y, v.x, v.y, w.x, w.y);
            }
          }
        } else {
          const q = b ?? (slotMode === 'overall' ? edge : sketchSlotAxis(a, edge, 4 / this.skScale(), !!s.linkedSnap));
          const r = sketchSlotWidth(a, q, edge) / 2;
          if (!b || !r) {
            const end = scr(q);
            ctx.moveTo(d0.x, d0.y);
            ctx.lineTo(end.x, end.y);
          } else {
            const angle = Math.atan2(q.y - a.y, q.x - a.x) + Math.PI / 2;
            for (const [i, [center, start]] of ([[a, angle], [q, angle + Math.PI]] as const).entries()) {
              const nodes = arcNodes(center, r, start, start + Math.PI);
              const p = scr(nodes[0]);
              if (i) ctx.lineTo(p.x, p.y); else ctx.moveTo(p.x, p.y);
              for (let j = 1; j < nodes.length; j++) {
                const u = scr(nodes[j - 1].cout!), v = scr(nodes[j].cin!), w = scr(nodes[j]);
                ctx.bezierCurveTo(u.x, u.y, v.x, v.y, w.x, w.y);
              }
            }
            ctx.closePath();
          }
        }
      } else if (s.tool === 'roundRect') {
        const [center, corner] = s.draft, cursor = this.skFromWorld(this.cursor);
        const { width, height, radius } = roundedRectangleSize(center, corner ?? cursor, corner ? cursor : undefined);
        const x = width / 2, y = height / 2, r = radius > 1e-6 && radius < Math.min(x, y) - 1e-6 ? radius : 0;
        for (const [i, [dx, dy]] of ([[1, -1], [1, 1], [-1, 1], [-1, -1]] as const).entries()) {
          const c = { x: center.x + dx * (x - r), y: center.y + dy * (y - r) };
          const a = (i - 1) * Math.PI / 2, nodes: Node[] = r ? arcNodes(c, r, a, a + Math.PI / 2) : [c];
          const p = scr(nodes[0]);
          if (i) ctx.lineTo(p.x, p.y); else ctx.moveTo(p.x, p.y);
          if (r) {
            const [u, v, w] = [scr(nodes[0].cout!), scr(nodes[1].cin!), scr(nodes[1])];
            ctx.bezierCurveTo(u.x, u.y, v.x, v.y, w.x, w.y);
          }
        }
        ctx.closePath();
      } else if (s.tool === 'centerRect') {
        const a = s.draft[0], b = this.skFromWorld(this.cursor);
        const x = Math.abs(b.x - a.x), y = Math.abs(b.y - a.y);
        const p = scr({ x: a.x - x, y: a.y - y });
        ctx.moveTo(p.x, p.y);
        for (const corner of [{ x: a.x + x, y: a.y - y }, { x: a.x + x, y: a.y + y }, { x: a.x - x, y: a.y + y }]) {
          const q = scr(corner);
          ctx.lineTo(q.x, q.y);
        }
        ctx.closePath();
      } else if (s.tool === 'rect') {
        const corners = (s.rectMode ?? 'corners') === 'threePoint' && s.draft.length >= 2
          ? threePointRectCorners(s.draft[0], s.draft[1], this.skFromWorld(this.cursor))
          : (s.rectMode ?? 'corners') === 'centerCorner' && s.draft.length >= 1
            ? centerCornerRectCorners(s.draft[0], this.skFromWorld(this.cursor))
            : null;
        if (corners) {
          corners.forEach((corner, i) => { const p = scr(corner); if (i) ctx.lineTo(p.x, p.y); else ctx.moveTo(p.x, p.y); });
          ctx.closePath();
        } else ctx.rect(d0.x, d0.y, cur.x - d0.x, cur.y - d0.y);
      }
      else if (s.tool === 'circle' && (s.circleMode ?? 'centerRim') === 'centerRim') ctx.arc(d0.x, d0.y, Math.hypot(cur.x - d0.x, cur.y - d0.y), 0, Math.PI * 2);
      else if (s.tool === 'ellipse') {
        // 1. Klick: Hauptachse als Linie; 2. Klick: volle Ellipse mit Nebenradius am Cursor.
        const c = s.draft[0], m = s.draft[1] ?? this.skFromWorld(this.cursor);
        const dx = m.x - c.x, dy = m.y - c.y, major = Math.hypot(dx, dy);
        if (s.draft.length < 2 || !(major > 1e-9)) {
          ctx.moveTo(d0.x, d0.y);
          ctx.lineTo(cur.x, cur.y);
        } else {
          const p = this.skFromWorld(this.cursor);
          const minor = Math.abs((p.x - c.x) * dy - (p.y - c.y) * dx) / major;
          if (minor > 1e-9) {
            const a = scr(c), b = scr(m);
            const scale = Math.hypot(b.x - a.x, b.y - a.y) / major;
            ctx.ellipse(a.x, a.y, major * scale, minor * scale, Math.atan2(b.y - a.y, b.x - a.x), 0, Math.PI * 2);
          }
        }
      }
      else if (s.tool === 'arc') {
        const tangentDraft = (s.arcMode ?? 'centerStartEnd') === 'tangent' && s.draft.length && s.arcRef != null
          ? tangentArcDraft(s.sk, s.arcRef, s.draft[0], s.draftIds[0], this.skFromWorld(this.cursor), !!s.arcFlip)
          : null;
        if (tangentDraft) {
          const nodes = arcNodes(tangentDraft.c, tangentDraft.r, tangentDraft.a0, tangentDraft.a1);
          const first = scr(nodes[0]);
          ctx.moveTo(first.x, first.y);
          for (let j = 1; j < nodes.length; j++) {
            const u = scr(nodes[j - 1].cout!), v = scr(nodes[j].cin!), w = scr(nodes[j]);
            ctx.bezierCurveTo(u.x, u.y, v.x, v.y, w.x, w.y);
          }
        } else {
          const st = s.draft.length > 1 ? scr(s.draft[1]) : cur;
          const r = Math.hypot(st.x - d0.x, st.y - d0.y);
        ctx.moveTo(d0.x, d0.y);
        ctx.lineTo(st.x, st.y);
        if (s.draft.length > 1) {
          const a0 = Math.atan2(st.y - d0.y, st.x - d0.x),
            a1 = Math.atan2(cur.y - d0.y, cur.x - d0.x);
          ctx.moveTo(st.x, st.y);
          ctx.arc(d0.x, d0.y, r, a0, a1 <= a0 ? a1 + Math.PI * 2 : a1);
        }
        }
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }
    // 2-Tangenten-Kreis: Kandidatenkreis unter dem Cursor (Radius aus Klickabstand).
    if (s.tool === 'circle' && (s.circleMode ?? 'centerRim') === 'twoTangent'
      && (s.circleRefs?.length ?? 0) === 2 && this.cursorOnCanvas) {
      const cursor = this.skFromWorld(this.cursor);
      const preview = twoTangentPreview(s.sk, s.circleRefs![0], s.circleRefs![1], cursor);
      if (preview) {
        ctx.strokeStyle = '#1f6fe0';
        ctx.lineWidth = 1.2;
        ctx.setLineDash([5, 3]);
        ctx.beginPath();
        const nodes = arcNodes(preview.center, preview.radius, 0, 2 * Math.PI);
        const start = scr(nodes[0]);
        ctx.moveTo(start.x, start.y);
        for (let i = 1; i < nodes.length; i++) {
          const a = scr(nodes[i - 1].cout!), b = scr(nodes[i].cin!), c = scr(nodes[i]);
          ctx.bezierCurveTo(a.x, a.y, b.x, b.y, c.x, c.y);
        }
        ctx.closePath();
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
    // Punkte
    for (const p of sk.pts) {
      if (!vis.points) break;
      const q = scr(p);
      ctx.fillStyle = colorOf(p.id);
      const r = s.sel.has(p.id) || s.hover?.id === p.id ? 4 : 2.5;
      ctx.fillRect(q.x - r, q.y - r, r * 2, r * 2);
    }
    // Beschriftungen: Symbole der Beziehungen und Bemaßungen
    s.labels = [];
    // Arbeitsflächen-Skalierung: Schrift, Boxen und Abstände wachsen gemeinsam (Baseline: 11/16)
    const fWs = groupFactor(this.typo, 'workspace');
    ctx.font = `${11 * fWs}px system-ui, sans-serif`;
    ctx.textBaseline = 'middle';
    const box = (id: number, text: string, x: number, y: number, fg: string, bg: string) => {
      const w = ctx.measureText(text).width + 8,
        h = 16 * fWs;
      const bx = Math.round(x - w / 2),
        by = Math.round(y - h / 2);
      const sel = s.sel.has(id),
        hov = s.hover?.id === id;
      ctx.fillStyle = bad.has(id) ? '#d02020' : sel ? SEL : hov ? SNAP_COLOR : bg;
      ctx.fillRect(bx, by, w, h);
      if (sel) {
        ctx.strokeStyle = this.dark ? '#ffffff' : '#15181d';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(bx - 2, by - 2, w + 4, h + 4);
      }
      ctx.fillStyle = bad.has(id) || sel || hov ? '#ffffff' : fg;
      ctx.fillText(text, bx + 4, by + h / 2 + 0.5);
      s.labels.push({ id, x: bx, y: by, w, h });
    };
    const glyphBg = this.dark ? 'rgba(40,44,52,0.9)' : 'rgba(235,240,250,0.95)';
    const glyphFg = this.dark ? '#d8e2f0' : '#1f3a66';
    const stack = new Map<string, number>();
    const place = (key: string, x: number, y: number, dx: number, dy: number) => {
      const n = stack.get(key) ?? 0;
      stack.set(key, n + 1);
      return { x: x + dx * (1 + n * 1.6), y: y + dy * (1 + n * 1.6) };
    };
    for (const c of sk.cons) {
      if (!vis.relations || isDim(c.t)) continue;
      const g = CON_GLYPHS[c.t] ?? '?';
      const first = c.r[0];
      const e0 = entOf(sk, first);
      if (c.t === 'coincident') {
        const p = ptOf(sk, first);
        if (!p) continue;
        const q = scr(p);
        ctx.fillStyle = bad.has(c.id) ? '#d02020' : s.sel.has(c.id) ? SEL : base;
        ctx.beginPath();
        ctx.arc(q.x, q.y, 3.5, 0, Math.PI * 2);
        ctx.fill();
        if (s.sel.has(c.id)) {
          ctx.strokeStyle = this.dark ? '#ffffff' : '#15181d';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(q.x, q.y, 6, 0, Math.PI * 2);
          ctx.stroke();
        }
        s.labels.push({ id: c.id, x: q.x - 5, y: q.y - 5, w: 10, h: 10 });
        continue;
      }
      // Anker: Linienmitte (seitlich versetzt), Kreis oben rechts, Punkt daneben
      const anchorOf = (id: number) => {
        const e = entOf(sk, id);
        if (e?.t === 'line') {
          const a = scr(ptOf(sk, e.a)!),
            b = scr(ptOf(sk, e.b)!);
          const L = Math.hypot(b.x - a.x, b.y - a.y) || 1;
          return { key: `e${id}`, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, dx: (-(b.y - a.y) / L) * 13 * fWs, dy: ((b.x - a.x) / L) * 13 * fWs };
        }
        if (e && (e.t === 'circle' || e.t === 'arc')) {
          const c0 = scr(ptOf(sk, e.c)!);
          const r = e.r * k;
          return { key: `e${id}`, x: c0.x + r * 0.71, y: c0.y - r * 0.71, dx: 11 * fWs, dy: -11 * fWs };
        }
        const p = ptOf(sk, id);
        const q = p ? scr(p) : { x: 0, y: 0 };
        return { key: `p${id}`, x: q.x, y: q.y, dx: 12 * fWs, dy: -12 * fWs };
      };
      const refs = c.t === 'fixed' || c.t === 'horizontal' || c.t === 'vertical' ? [first] : c.t === 'midpoint' || c.t === 'pointOnLine' || c.t === 'pointOnCircle' ? [c.r[0]] : c.t === 'symmetric' ? [c.r[2]] : c.r;
      if ((c.t === 'horizontal' || c.t === 'vertical') && !e0) refs.splice(0, 1, ...c.r);
      for (const id of refs) {
        const an = anchorOf(id);
        const p = place(an.key, an.x, an.y, an.dx, an.dy);
        box(c.id, g, p.x, p.y, glyphFg, glyphBg);
      }
    }
    // Bemaßungen
    const fmt = (c: SkCon) => {
      const v = c.v ?? measureCon(sk, c) ?? 0;
      const num = dec(v.toFixed(2));
      const pre = c.t === 'radius' ? 'R' : c.t === 'diameter' ? 'Ø' : c.t === 'arcLength' ? '⌒' : '';
      const unit = c.t === 'angle' ? '°' : '';
      const text = (c.expr ? `${c.expr} = ` : '') + pre + num + unit;
      // Referenzmaß: misst nur mit (getrieben)
      return c.driven ? `(${text})` : text;
    };
    ctx.strokeStyle = DIM;
    ctx.lineWidth = 1;
    // Ausgeblendete Bemaßungen: keine Striche, keine Labels (und damit keine Treffer), Geometrie bleibt.
    const dimCons = !vis.dims ? [] : s.valueEdit?.draft ? [...sk.cons, s.valueEdit.draft] : sk.cons;
    for (const c of dimCons) {
      if (!isDim(c.t)) continue;
      const at = c.at ?? { x: 0, y: 0 };
      let label: { x: number; y: number } | null = null;
      if (c.t === 'radialOffset') {
        const a = entOf(sk, c.r[0]), b = entOf(sk, c.r[1]);
        if (a?.t !== 'circle' || b?.t !== 'circle') continue;
        const center = ptOf(sk, a.c)!;
        const dir = Math.hypot(at.x, at.y) > 1e-9 ? Math.atan2(at.y, at.x) : -Math.PI / 4;
        const atRadius = (r: number) => scr({ x: center.x + r * Math.cos(dir), y: center.y + r * Math.sin(dir) });
        const from = atRadius(a.r), to = atRadius(b.r), outer = atRadius(Math.max(a.r, b.r));
        ctx.beginPath();
        ctx.moveTo(from.x, from.y);
        ctx.lineTo(to.x, to.y);
        ctx.stroke();
        label = { x: outer.x + 14 * fWs, y: outer.y + 11 * fWs };
      } else if (c.t === 'radius' || c.t === 'diameter') {
        const e = entOf(sk, c.r[0]);
        if (!e || e.t === 'line' || e.t === 'point') continue;
        const C = ptOf(sk, e.c)!;
        const dir = Math.hypot(at.x, at.y) > 1e-9 ? Math.atan2(at.y, at.x) : e.t === 'arc' ? (e.a0 + e.a1) / 2 : -Math.PI / 4;
        const rim = { x: C.x + e.r * Math.cos(dir), y: C.y + e.r * Math.sin(dir) };
        const from = c.t === 'diameter' ? { x: C.x - e.r * Math.cos(dir), y: C.y - e.r * Math.sin(dir) } : C;
        const a = scr(from),
          b = scr(rim);
        const out = { x: b.x + Math.cos(dir) * 18 * fWs, y: b.y + Math.sin(dir) * 18 * fWs };
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(out.x, out.y);
        ctx.stroke();
        label = { x: out.x + Math.cos(dir) * 14 * fWs, y: out.y + Math.sin(dir) * 8 * fWs };
      } else if (c.t === 'arcLength') {
        const e = entOf(sk, c.r[0]);
        if (e?.t !== 'arc') continue;
        const C = ptOf(sk, e.c)!;
        const mid = (e.a0 + e.a1) / 2;
        const dir = Math.hypot(at.x, at.y) > 1e-9 ? Math.atan2(at.y, at.x) : mid;
        const rim = { x: C.x + e.r * Math.cos(mid), y: C.y + e.r * Math.sin(mid) };
        const a = scr(rim);
        const out = { x: a.x + Math.cos(dir) * 18 * fWs, y: a.y + Math.sin(dir) * 18 * fWs };
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(out.x, out.y);
        ctx.stroke();
        label = { x: out.x + Math.cos(dir) * 14 * fWs, y: out.y + Math.sin(dir) * 8 * fWs };
      } else if (c.t === 'angle') {
        const l1 = entOf(sk, c.r[0]),
          l2 = entOf(sk, c.r[1]);
        if (l1?.t !== 'line' || l2?.t !== 'line') continue;
        const m1 = ptOf(sk, l1.a)!,
          n1 = ptOf(sk, l1.b)!,
          m2 = ptOf(sk, l2.a)!,
          n2 = ptOf(sk, l2.b)!;
        const mid = { x: (m1.x + n1.x + m2.x + n2.x) / 4 + at.x, y: (m1.y + n1.y + m2.y + n2.y) / 4 + at.y };
        label = scr(mid);
      } else {
        // Abstände: Punkt–Punkt (auch Linienlänge) oder Punkt–Linie
        const segment = dimensionSegment(sk, c);
        if (!segment) continue;
        const { a, b, endpoint } = segment;
        // Maßlinie seitlich versetzt (um den Anteil von at senkrecht zur Strecke, sonst 5 mm)
        const L = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        const nx = -(b.y - a.y) / L,
          ny = (b.x - a.x) / L;
        const off = c.at ? at.x * nx + at.y * ny : 5;
        const along = c.at ? at.x * ((b.x - a.x) / L) + at.y * ((b.y - a.y) / L) : 0;
        const A = scr({ x: a.x + nx * off, y: a.y + ny * off }),
          B = scr({ x: b.x + nx * off, y: b.y + ny * off });
        const sa = scr(a),
          sb = scr(endpoint ?? b);
        ctx.beginPath();
        ctx.moveTo(sa.x, sa.y);
        ctx.lineTo(A.x, A.y);
        ctx.moveTo(sb.x, sb.y);
        ctx.lineTo(B.x, B.y);
        ctx.moveTo(A.x, A.y);
        ctx.lineTo(B.x, B.y);
        ctx.stroke();
        const arrow = (P: { x: number; y: number }, Q: { x: number; y: number }) => {
          const ang = Math.atan2(Q.y - P.y, Q.x - P.x);
          ctx.beginPath();
          ctx.moveTo(P.x, P.y);
          ctx.lineTo(P.x + Math.cos(ang + 0.4) * 7, P.y + Math.sin(ang + 0.4) * 7);
          ctx.moveTo(P.x, P.y);
          ctx.lineTo(P.x + Math.cos(ang - 0.4) * 7, P.y + Math.sin(ang - 0.4) * 7);
          ctx.stroke();
        };
        arrow(A, B);
        arrow(B, A);
        const mid = scr({ x: (a.x + b.x) / 2 + nx * off + ((b.x - a.x) / L) * along, y: (a.y + b.y) / 2 + ny * off + ((b.y - a.y) / L) * along });
        label = mid;
      }
      if (label) box(c.id, fmt(c), label.x, label.y, '#ffffff', DIM);
    }
    // Bemaßungs-Werkzeug: gewählte Elemente
    for (const h of s.dimPick) {
      if (!h) continue;
      const p = h.kind === 'pt' ? ptOf(sk, h.id) : undefined;
      if (p) {
        const q = scr(p);
        ctx.strokeStyle = SEL;
        ctx.strokeRect(q.x - 6, q.y - 6, 12, 12);
      }
    }
    void T;
    ctx.restore();
  }

  /** Gewählte Elemente (orange) und Element unter dem Mauszeiger im Werkzeug „Beziehung“ */
  renderRelations(this: Editor, ctx: CanvasRenderingContext2D) {
    const draw = (e: RelElem, color: string) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 3;
      ctx.beginPath();
      if (e.kind === 'circle') {
        const c = this.toScreen(e.c);
        if (e.r > 0) ctx.arc(c.x, c.y, e.r * this.view.zoom, 0, Math.PI * 2);
        ctx.moveTo(c.x - 6, c.y);
        ctx.lineTo(c.x + 6, c.y);
        ctx.moveTo(c.x, c.y - 6);
        ctx.lineTo(c.x, c.y + 6);
      } else if (e.kind === 'edge') {
        const a = this.toScreen(e.a),
          b = this.toScreen(e.b);
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
      } else {
        const p = this.toScreen(e.p);
        ctx.rect(p.x - 5, p.y - 5, 10, 10);
      }
      ctx.stroke();
    };
    ctx.save();
    ctx.lineCap = 'round';
    for (const p of this.relPicks) draw(p.elem, '#ff6020');
    if (this.relHover) draw(this.relHover.elem, SNAP_COLOR);
    ctx.restore();
  }

  /** Messlinie mit Länge, Δx, Δy und Winkel; über einem Kreis Radius und Durchmesser */
  renderMeasure(this: Editor, ctx: CanvasRenderingContext2D) {
    const T = this.colors;
    const label = (text: string, x: number, y: number) => {
      // Arbeitsflächen-Skalierung: Schrift und Box wachsen gemeinsam (Baseline: 12/10/20/5)
      const fWs = groupFactor(this.typo, 'workspace');
      ctx.font = `${12 * fWs}px system-ui, sans-serif`;
      ctx.textBaseline = 'middle';
      const w = ctx.measureText(text).width + 10;
      ctx.fillStyle = T.label;
      ctx.fillRect(x, y - 10 * fWs, w, 20 * fWs);
      ctx.fillStyle = T.labelText;
      ctx.fillText(text, x + 5 * fWs, y);
    };
    const mm = (v: number) => dec(fmtLen(v));
    ctx.save();
    const m = this.measure;
    if (m) {
      const b = m.b ?? this.cursor;
      const p = this.toScreen(m.a),
        q = this.toScreen(b);
      ctx.strokeStyle = '#ff6020';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 3]);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(q.x, q.y);
      ctx.stroke();
      ctx.setLineDash([]);
      for (const s of [p, q]) {
        ctx.beginPath();
        ctx.moveTo(s.x - 5, s.y - 5);
        ctx.lineTo(s.x + 5, s.y + 5);
        ctx.moveTo(s.x + 5, s.y - 5);
        ctx.lineTo(s.x - 5, s.y + 5);
        ctx.stroke();
      }
      const r = measureOf(m.a, b);
      label(
        t('{len} {unit} · Δx {dx} · Δy {dy} · {angle}°', { unit: unitLabel(), len: mm(r.len), dx: mm(r.dx), dy: mm(r.dy), angle: degreeNumber(r.angle) }),
        (p.x + q.x) / 2 + 10, (p.y + q.y) / 2 - 22,
      );
    }
    const c = this.measureCircle;
    if (c) {
      const s = this.toScreen(c.c);
      ctx.strokeStyle = SNAP_COLOR;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(s.x, s.y, c.r * this.view.zoom, 0, Math.PI * 2);
      ctx.stroke();
      const cur = this.toScreen(this.cursor);
      label(t('Ø {d} {unit} · r {r} {unit}', { unit: unitLabel(), d: mm(c.r * 2), r: mm(c.r) }), cur.x + 14, cur.y - 22);
    }
    ctx.restore();
  }

  /** Ausrichtungshilfen und Fangpunkt mit Art (wie das Fang-Symbol am Mauszeiger in LightBurn) */
  renderSnap(this: Editor, ctx: CanvasRenderingContext2D) {
    const T = this.colors;
    if (this.alignGuides.length) {
      ctx.strokeStyle = SNAP_COLOR;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      for (const g of this.alignGuides) {
        if (g.axis === 'seg') {
          const a = this.toScreen(g.a),
            b = this.toScreen(g.b);
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          continue;
        }
        const a = this.toScreen(g.axis === 'x' ? { x: g.v, y: g.a } : { x: g.a, y: g.v }),
          b = this.toScreen(g.axis === 'x' ? { x: g.v, y: g.b } : { x: g.b, y: g.v });
        const pad = 12;
        if (g.axis === 'x') {
          const x = Math.round(a.x) + 0.5;
          ctx.moveTo(x, Math.min(a.y, b.y) - pad);
          ctx.lineTo(x, Math.max(a.y, b.y) + pad);
        } else {
          const y = Math.round(a.y) + 0.5;
          ctx.moveTo(Math.min(a.x, b.x) - pad, y);
          ctx.lineTo(Math.max(a.x, b.x) + pad, y);
        }
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (this.trackPts?.length) {
      ctx.strokeStyle = SNAP_COLOR;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([]);
      ctx.beginPath();
      for (const t of this.trackPts) {
        const q = this.toScreen(t);
        const x = Math.round(q.x) + 0.5, y = Math.round(q.y) + 0.5;
        ctx.rect(x - 4, y - 4, 8, 8);
        ctx.moveTo(x - 6, y);
        ctx.lineTo(x + 6, y);
        ctx.moveTo(x, y - 6);
        ctx.lineTo(x, y + 6);
      }
      ctx.stroke();
    }
    const hit = this.snapHit;
    if (!hit) return;
    const q = this.toScreen(hit.p);
    const x = Math.round(q.x) + 0.5,
      y = Math.round(q.y) + 0.5;
    ctx.strokeStyle = SNAP_COLOR;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    switch (hit.kind) {
      case 'node':
        ctx.rect(x - 5, y - 5, 10, 10);
        break;
      case 'mid':
        ctx.moveTo(x, y - 6);
        ctx.lineTo(x + 6, y + 4.5);
        ctx.lineTo(x - 6, y + 4.5);
        ctx.closePath();
        break;
      case 'center':
        ctx.arc(x, y, 5.5, 0, Math.PI * 2);
        ctx.moveTo(x - 8, y);
        ctx.lineTo(x + 8, y);
        ctx.moveTo(x, y - 8);
        ctx.lineTo(x, y + 8);
        break;
      case 'quad':
        // Viertelkreis mit Radien
        ctx.moveTo(x - 5, y + 5);
        ctx.lineTo(x - 5, y - 5);
        ctx.arc(x - 5, y + 5, 10, -Math.PI / 2, 0);
        ctx.closePath();
        break;
      case 'cross':
        if (this.sketchEdit?.boundCrossSnap) ctx.rect(x - 7, y - 7, 14, 14);
        ctx.moveTo(x - 5, y - 5);
        ctx.lineTo(x + 5, y + 5);
        ctx.moveTo(x + 5, y - 5);
        ctx.lineTo(x - 5, y + 5);
        break;
      case 'intersection':
        ctx.arc(x, y, 7, 0, Math.PI * 2);
        ctx.moveTo(x - 4, y - 4);
        ctx.lineTo(x + 4, y + 4);
        ctx.moveTo(x + 4, y - 4);
        ctx.lineTo(x - 4, y + 4);
        break;
      case 'line':
      case 'ext':
        ctx.moveTo(x, y - 5);
        ctx.lineTo(x + 5, y);
        ctx.lineTo(x, y + 5);
        ctx.lineTo(x - 5, y);
        ctx.closePath();
        break;
      case 'track':
        ctx.rect(x - 5, y - 5, 10, 10);
        ctx.moveTo(x - 5, y - 5);
        ctx.lineTo(x + 5, y + 5);
        ctx.moveTo(x + 5, y - 5);
        ctx.lineTo(x - 5, y + 5);
        break;
      case 'angle':
        ctx.moveTo(x + 4, y);
        ctx.arc(x, y, 4, 0, Math.PI * 2);
        break;
    }
    ctx.stroke();
    const label = SNAP_LABELS[hit.kind];
    // Arbeitsflächen-Skalierung: Schrift und Box wachsen gemeinsam (Baseline: 11/8/16/14/16)
    const fWs = groupFactor(this.typo, 'workspace');
    ctx.font = `${11 * fWs}px system-ui, sans-serif`;
    ctx.textBaseline = 'middle';
    const w = ctx.measureText(label).width + 8;
    ctx.fillStyle = T.label;
    ctx.fillRect(x + 10, y + 8, w, 16 * fWs);
    ctx.fillStyle = T.labelText;
    ctx.fillText(label, x + 14, y + 8 + 8 * fWs);
  }

  renderRulers(this: Editor, ctx: CanvasRenderingContext2D) {
    const T = this.colors;
    const W = this.w,
      H = this.h,
      z = this.view.zoom;
    ctx.fillStyle = T.ruler;
    ctx.fillRect(0, 0, W, RULER);
    ctx.fillRect(0, 0, RULER, H);
    ctx.strokeStyle = T.rulerLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, RULER + 0.5);
    ctx.lineTo(W, RULER + 0.5);
    ctx.moveTo(RULER + 0.5, 0);
    ctx.lineTo(RULER + 0.5, H);
    ctx.stroke();
    // Ticks in the display unit (mm or inch); k = mm per unit, positions stay in mm
    const k = unitMm();
    const inch = displayUnit() === 'in';
    const steps = inch ? [0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 50] : [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000];
    const major = steps.find((s) => s * k * z >= 60) ?? steps[steps.length - 1];
    // Inch rulers below 2 in use binary fractions (1/8, 1/16) as minor ticks
    const binary: Record<number, number> = { 1: 0.125, 0.5: 0.125, 0.25: 0.0625 };
    const minor = (inch && binary[major]) || major / (String(major).startsWith('2') ? 4 : 5);
    ctx.fillStyle = T.rulerText;
    // Arbeitsflächen-Skalierung: Linealzahlen (Baseline: 10)
    ctx.font = `${10 * groupFactor(this.typo, 'workspace')}px system-ui, sans-serif`;
    ctx.textBaseline = 'top';
    ctx.beginPath();
    const x0 = this.toWorld(RULER, 0).x / k,
      x1 = this.toWorld(W, 0).x / k;
    for (let x = Math.floor(x0 / minor) * minor; x <= x1; x += minor) {
      const s = Math.round(x * k * z + this.view.ox) + 0.5;
      if (s < RULER) continue;
      const isMajor = Math.abs(x / major - Math.round(x / major)) < 1e-6;
      ctx.moveTo(s, RULER);
      ctx.lineTo(s, RULER - (isMajor ? 10 : 4));
      if (isMajor) ctx.fillText(fmt(x), s + 2, 2);
    }
    const bedH = this.doc.bed.h;
    const y0 = (bedH - this.toWorld(0, H).y) / k,
      y1 = (bedH - this.toWorld(0, RULER).y) / k;
    ctx.save();
    for (let y = Math.floor(y0 / minor) * minor; y <= y1; y += minor) {
      const s = Math.round((bedH - y * k) * z + this.view.oy) + 0.5;
      if (s < RULER) continue;
      const isMajor = Math.abs(y / major - Math.round(y / major)) < 1e-6;
      ctx.moveTo(RULER, s);
      ctx.lineTo(RULER - (isMajor ? 10 : 4), s);
      if (isMajor) {
        ctx.save();
        ctx.translate(2, s - 2);
        ctx.rotate(-Math.PI / 2);
        ctx.fillText(fmt(y), 0, 0);
        ctx.restore();
      }
    }
    ctx.restore();
    ctx.stroke();
    // Cursor-Markierung
    const c = this.toScreen(this.cursor);
    ctx.strokeStyle = '#e02020';
    ctx.beginPath();
    ctx.moveTo(c.x + 0.5, 0);
    ctx.lineTo(c.x + 0.5, RULER);
    ctx.moveTo(0, c.y + 0.5);
    ctx.lineTo(RULER, c.y + 0.5);
    ctx.stroke();
    ctx.fillStyle = T.rulerCorner;
    ctx.fillRect(0, 0, RULER, RULER);
  }
}
