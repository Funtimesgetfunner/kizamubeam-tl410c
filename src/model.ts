import { t } from './i18n';
import type { ImageCrop, ImageQuad } from './imageGeometry';
import type { ImageCut, ImageCutLink } from './imageCut';
import type { ProjectParam } from './params';
import type { SeriesTable, TemplateInfo } from './templates';
import { conditionHolds } from './params';
import { cleanLook, type MaterialLook } from './view3d/looks';
import { cleanJobGraph, type JobGraph } from './jobGraph';
// Datenmodell: Dokument, Objekte, Layer, Matrizen.
// Interne Koordinaten sind Millimeter mit y nach unten (wie SVG), Ursprung oben links am Bett.
// Angezeigt wird in Maschinenkoordinaten (Ursprung unten links, y nach oben).

export { about, apply, IDENT, inv, mul, rotate, scale, translate, type Mat } from './mat';
import { IDENT, mul, type Mat } from './mat';

export interface Pt {
  x: number;
  y: number;
}

export interface Node {
  x: number;
  y: number;
  /** Eingehender Bézier-Anfasser (absolut, lokal) */
  cin?: Pt;
  /** Ausgehender Bézier-Anfasser */
  cout?: Pt;
  /** Anfasser bleiben beim Ziehen gespiegelt */
  smooth?: boolean;
  /** Inserted by the start point tool on an edge; removed again when the start moves while still unchanged (#333) */
  split?: boolean;
}

export interface SubPath {
  nodes: Node[];
  closed: boolean;
  /** Vom Nutzer gesetzter Startpunkt (Set Start Point): Knoten 0 und die Knotenreihenfolge bestimmen Anfang und Richtung des Schnitts, die Optimierung ändert sie nicht */
  start?: boolean;
}

export type RectCorners = [number, number, number, number];

/** Eckenmodus des Runden/Fasen-Werkzeugs (auch interaktives Kanten-Werkzeug) */
export type CornerMode = 'round' | 'inverse' | 'chamfer';

/** Gerades Segment in lokalen Koordinaten (rekonstruierbar gespeichert, kein Klassenbezug) */
export interface CornerSeg {
  a: Pt;
  c1: Pt;
  c2: Pt;
  b: Pt;
  curve: boolean;
}

/**
 * Kantensatz des interaktiven Ecken-Werkzeugs: zwei Kanten, ein Modus, ein Wert.
 * Pfad: speichert die vollen Original-Segmente und die Bogen-Endpunkte (lokal), damit sich
 * der Satz einzeln löschen lässt, ohne andere Sets zu berühren. Rechteck: parametrisch
 * (rectCorner), kein Pfad-Umbau.
 */
export interface CornerSet {
  id: string;
  mode: CornerMode;
  /** mm in Welt */
  r: number;
  /** Obj.id des Ziels */
  obj: number;
  /** Unterpfad-Index (Pfad) */
  sub: number;
  /** Bogen-Endpunkte in lokalen Koordinaten (nach dem Anwenden) */
  p1: Pt;
  p2: Pt;
  /** Volle Original-Segmente in lokalen Koordinaten (zum Löschen) */
  origIn: CornerSeg;
  origOut: CornerSeg;
  /** Original-Eckpunkt in lokalen Koordinaten (bzw. Schnittpunkt bei extended) */
  vertex: Pt;
  /** Aus Verlängerungs-Schnittpunkt entstanden */
  extended?: boolean;
  /** Rechteck: parametrischer Satz an dieser Ecke (TL=0, TR=1, BR=2, BL=3) */
  rectCorner?: 0 | 1 | 2 | 3;
  /** Rechteck: vorheriger Einzelwert in lokalen mm (zum Löschen) */
  prev?: number;
  /** Rechteck: angewandter lokaler Wert (Welt-r geteilt durch Matrixmaßstab) */
  lr?: number;
}

/** Reihenfolge der Einzelradien: [oben-links, oben-rechts, unten-rechts, unten-links] in lokalen mm (y nach unten). */
export type RectShape = { kind: 'rect'; w: number; h: number; r: number; corners?: RectCorners; chamfer?: boolean; cornerSets?: CornerSet[] };

/** Effektive Einzelradien eines Rechtecks: corners oder viermal der gemeinsame Radius. */
export function rectCorners(s: Pick<RectShape, 'r' | 'corners'>): RectCorners {
  const c = s.corners;
  if (c && c.length === 4 && c.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0))
    return [c[0], c[1], c[2], c[3]];
  const r = typeof s.r === 'number' && Number.isFinite(s.r) && s.r > 0 ? s.r : 0;
  return [r, r, r, r];
}

/** True, wenn alle vier Ecken denselben Radius haben (gemeinsamer Radius, Checkbox an). */
export function isRectSynced(s: Pick<RectShape, 'r' | 'corners'>): boolean {
  const c = rectCorners(s);
  return c[0] === c[1] && c[0] === c[2] && c[0] === c[3];
}

/** Einzelradien auf 0..min(|w|,|h|)/2 klemmen; ungültige werden 0. */
export function clampRectCorners(corners: readonly number[], w: number, h: number): RectCorners {
  const limit = Math.min(Math.abs(w), Math.abs(h)) / 2;
  const lim = Number.isFinite(limit) && limit > 0 ? limit : 0;
  const cl = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(lim, Math.max(0, v)) : 0);
  return [cl(corners[0]), cl(corners[1]), cl(corners[2]), cl(corners[3])];
}

/** Rechteck normalisieren: r und corners endlich/clampen; einheitliche corners fallen weg (r trägt sie). chamfer nur als echtes true behalten. */
export function normalizeRect(s: RectShape): void {
  if (s.chamfer !== true) delete s.chamfer;
  const w = s.w, h = s.h;
  const r = typeof s.r === 'number' && Number.isFinite(s.r) && s.r >= 0 ? s.r : 0;
  if (s.corners !== undefined) {
    if (!Array.isArray(s.corners) || s.corners.length !== 4) {
      delete s.corners;
      s.r = clampRectCorners([r, r, r, r], w, h)[0];
      return;
    }
    const c = clampRectCorners(s.corners, w, h);
    if (c[0] === c[1] && c[0] === c[2] && c[0] === c[3]) {
      delete s.corners;
      s.r = c[0];
    } else {
      s.corners = c;
      // r bleibt für ältere Versionen lesbar (erste Ecke als Vertreter).
      s.r = c[0];
    }
  } else {
    s.r = clampRectCorners([r, r, r, r], w, h)[0];
  }
}

/** Alle Rechtecke eines Objektbaums normalisieren (Datei-Migration alter Dokumente mit nur r). */
export function normalizeRectsDeep(o: Obj): void {
  if (o.shape.kind === 'rect') normalizeRect(o.shape);
  else if (o.shape.kind === 'group') o.shape.children.forEach(normalizeRectsDeep);
}

export type Shape =
  | RectShape
  | { kind: 'ellipse'; rx: number; ry: number }
  | { kind: 'polygon'; sides: number; r: number; star: boolean; inner: number }
  /** mark: Gravur eines Generator-Teils („Baugruppe/Teil“), wird mit dem Teil neu berechnet */
  | { kind: 'path'; subs: SubPath[]; mark?: string; cornerSets?: CornerSet[] }
  | TextShape
  | ImageShape
  | BarcodeShape
  | GenShape
  | { kind: 'group'; children: Obj[] };

/**
 * Parametrisches Bauteil aus einem Generator (z. B. Zahnrad). Die Parameter bleiben erhalten, ein Doppelklick
 * öffnet den Generator wieder. subs ist die zuletzt berechnete Kontur: Sie wird gezeichnet, gelasert und
 * exportiert und bleibt auch dann nutzbar, wenn der Generator fehlt (z. B. in einer älteren Programmversion).
 */
export interface GenShape {
  kind: 'gen';
  /** ID des Generators (src/generators) */
  gen: string;
  /** Version des Generators, mit der die Parameter gespeichert wurden */
  v: number;
  params: Record<string, number | string | boolean>;
  /** Lokale Koordinaten in mm */
  subs: SubPath[];
  /** Baugruppen: Schlüssel des Teils (z. B. 'front') und Kennung der Baugruppe, zu der es gehört */
  part?: string;
  asm?: string;
  /** Felder, die aus Projekt-Parametern berechnet werden: Schlüssel → Formel (z. B. thickness: 'Dicke') */
  bind?: Record<string, string>;
  /** Name of the extension whose plugin made the part; shown when the extension is missing */
  ext?: string;
}

/** Bildanpassungen je Bild (wie „Adjust Image“ in LightBurn) */
export interface ImageAdjust {
  /** -100 … 100 */
  brightness: number;
  /** -100 … 100 */
  contrast: number;
  /** 0,1 … 5, 1 = unverändert */
  gamma: number;
  /** Schärfen (Unscharfmaskierung): Stärke 0 … 300 % */
  sharpen: number;
  /** Radius der Unscharfmaskierung in Bildpunkten der Ausgabe */
  sharpenRadius: number;
  /** Unterschiede unter diesem Wert (0 … 50) werden nicht geschärft */
  denoise: number;
}

export const DEFAULT_ADJUST: ImageAdjust = { brightness: 0, contrast: 0, gamma: 1, sharpen: 0, sharpenRadius: 1, denoise: 0 };

/** Reihenfolge von Zuschnitt und Perspektive je Bild: cropFirst (Standard, auch bei fehlendem Feld)
 *  wählt im Original aus, perspectiveFirst schneidet achsparallel auf dem entzerrten Ergebnis zu. */
export type ImageEditOrder = 'cropFirst' | 'perspectiveFirst';

/** Nondestructive geometry; neither field changes the original asset or dimensions. */
export interface ImageEdit {
  /** Normalized source axes (cropFirst) or result-frame axes (perspectiveFirst). */
  crop?: ImageCrop;
  /** Full original rectangle's TL/TR/BR/BL destinations in original image-local mm, before crop. */
  perspective?: ImageQuad;
  /** Application order; absent (including all legacy files) means cropFirst. */
  order?: ImageEditOrder;
  /** Tangent radii in final world mm, in visible contour order; unused entries are retained. */
  cornerRadii?: readonly number[];
}

/** Rasterbild. Originalfläche 0..w × 0..h in mm; die Bilddaten liegen im Asset-Speicher (images.ts). */
export interface ImageShape {
  kind: 'image';
  asset: string;
  w: number;
  h: number;
  /** Pixelmaße des Originals */
  pxW: number;
  pxH: number;
  name?: string;
  adjust: ImageAdjust;
  edit?: ImageEdit;
  /** Optionale Schnittkontur (Modus und ggf. verknüpfte Vektorkontur). */
  cut?: ImageCutLink;
}

export type DitherMode = 'threshold' | 'ordered' | 'atkinson' | 'floyd' | 'stucki' | 'jarvis' | 'newsprint' | 'halftone' | 'sketch' | 'grayscale';

export const DITHER_MODES: [DitherMode, string][] = [
  ['threshold', t('Schwellwert')],
  ['ordered', t('Geordnet')],
  ['atkinson', t('Atkinson')],
  ['floyd', t('Dither (Floyd-Steinberg)')],
  ['stucki', t('Stucki')],
  ['jarvis', t('Jarvis')],
  ['newsprint', t('Zeitungsdruck (Newsprint)')],
  ['halftone', t('Halbton')],
  ['sketch', t('Skizze (Sketch)')],
  ['grayscale', t('Graustufen')],
];

/**
 * Image settings of a layer (own "Image" row in the layer table): only what is specific to images.
 * Speed, power, min power, passes, line interval, bidirectional and overscan come from the layer itself
 * (see imageOutput); the optional fields below only exist in older files and material entries and are
 * moved into the layer when a document is loaded.
 */
export interface ImageLayer {
  /** @deprecated legacy, use the layer's speed */
  speed?: number;
  /** @deprecated legacy, use the layer's power */
  power?: number;
  /** @deprecated legacy, use the layer's minPower */
  minPower?: number;
  /** @deprecated legacy, use the layer's passes */
  passes?: number;
  /** @deprecated legacy, use the layer's interval */
  interval?: number;
  /** @deprecated legacy, use the layer's bidirectional */
  bidirectional?: boolean;
  /** @deprecated legacy, use the layer's overscan */
  overscan?: number;
  dither: DitherMode;
  negative: boolean;
  /** Halbton und Zeitungsdruck: Zellen pro Zoll und Rasterwinkel */
  cells: number;
  angle: number;
  /** Schwellwert-Verfahren: Grenze 0 … 255 */
  threshold: number;
  /** Eigene Schnittparameter je Bildlayer; ohne Feld bleibt der Schnitt aus. */
  cut?: ImageCut;
}

/** Verfahren mit veränderlicher Leistung (Min. bis Max.); alle anderen brennen mit Max. oder gar nicht */
export const isGrayMode = (d: DitherMode) => d === 'grayscale' || d === 'sketch';
/** Verfahren mit Rasterzellen (Zellen pro Zoll, Rasterwinkel) */
export const isCellMode = (d: DitherMode) => d === 'halftone' || d === 'newsprint';

export function defaultImageLayer(): ImageLayer {
  return {
    dither: 'jarvis', negative: false, cells: 50, angle: 45, threshold: 128,
  };
}

/** Layer settings that images use as well (in older files they were stored with the image settings) */
const IMG_OUTPUT_KEYS = ['speed', 'power', 'minPower', 'passes', 'interval', 'bidirectional', 'overscan'] as const;
type ImgOutputKey = (typeof IMG_OUTPUT_KEYS)[number];

/** Image settings plus the layer settings images use: what the laser and the preview work with */
export type ImageOutput = Omit<ImageLayer, ImgOutputKey> & Pick<CutSettings, ImgOutputKey>;

/** Output settings for the images of a layer: image settings with speed, power, passes, interval, bidirectional and overscan of the layer */
export function imageOutput(L: Pick<CutSettings, ImgOutputKey> & { img?: ImageLayer }, img = L.img): ImageOutput {
  const { dither, negative, cells, angle, threshold } = { ...defaultImageLayer(), ...img };
  return { dither, negative, cells, angle, threshold, speed: L.speed, power: L.power, minPower: L.minPower, passes: L.passes, interval: L.interval, bidirectional: L.bidirectional, overscan: L.overscan };
}

/** Layer values kept in older image settings (only the valid ones) */
export function legacyImageValues(img: ImageLayer): Partial<CutSettings> {
  const out: Record<string, unknown> = {};
  for (const key of IMG_OUTPUT_KEYS) {
    const v = img[key];
    if (key === 'bidirectional' ? typeof v === 'boolean' : typeof v === 'number' && isFinite(v)) out[key] = v;
  }
  return out as Partial<CutSettings>;
}

/** Image settings without the legacy layer fields (they belong to the layer) */
export function stripImageOutput(img: ImageLayer): ImageLayer {
  const out = { ...img };
  for (const k of IMG_OUTPUT_KEYS) delete out[k];
  return out;
}

/**
 * Older files kept speed, power, min power, passes, interval, bidirectional and overscan of images separately
 * from the layer. Move them into the layer when it holds only images; on layers that also hold vectors the
 * layer's values win.
 */
function migrateImageOutput(layers: Record<number, Layer>, pages: Page[]) {
  const vec = new Set<number>();
  for (const p of pages) for (const [o] of leaves(p.objs)) if (o.shape.kind !== 'image') vec.add(o.layer);
  for (const [k, L] of Object.entries(layers)) {
    const img = L?.img;
    if (!img || typeof img !== 'object') continue;
    if (!vec.has(Number(k))) Object.assign(L, legacyImageValues(img));
    L.img = stripImageOutput(img);
  }
}

export interface TextShape {
  kind: 'text';
  text: string;
  font: string;
  /** Schriftgröße in mm (Em-Höhe) */
  size: number;
  bold: boolean;
  italic: boolean;
  upper: boolean;
  align: 'left' | 'center' | 'right';
  /** zusätzlicher Zeichenabstand in mm */
  hSpace: number;
  /** zusätzlicher Zeilenabstand in mm */
  vSpace: number;
  /** Schreibrichtung rechts-nach-links (Hebräisch/Arabisch); Best-Effort ohne arabische Buchstaben-Verbindung */
  rtl?: boolean;
  /** Buchstaben schweißen: überlappende Glyphen zu einer Kontur verschmelzen */
  weld?: boolean;
  /** Text auf Pfad: die Grundlinie folgt dieser Kurve */
  path?: TextPath;
  /** Variabler Text: Platzhalter wie %# (Seriennummer), %Y (Jahr) oder %0 (CSV-Spalte) werden ersetzt */
  vt?: VarTextRef;
  /** Höchstbreite in mm: breitere Zeilen werden waagerecht gestaucht (0/fehlt = aus) */
  maxW?: number;
  /** Höchsthöhe in mm: ein höherer Textblock wird gleichmäßig verkleinert (0/fehlt = aus) */
  maxH?: number;
  /**
   * shrink: zu breiter Text wird gleichmäßig verkleinert statt gestaucht (Text in Rahmen einpassen).
   * wrap: Textrahmen mit fester Breite maxW; Zeilen brechen an Wortgrenzen um, die Höhe wächst mit.
   */
  fit?: 'shrink' | 'wrap';
  /**
   * Konturverstärkung pro Kante, zusätzlich zum Schriftschnitt. Fehlend oder 0 = aus.
   * `percent`: Anteil an der eingegebenen Schriftgröße; `mm`: Abstand in lokalen Koordinaten.
   */
  embolden?: { value: number; unit: 'percent' | 'mm' };
}

/** Variabler Text an einem Objekt (Text oder Barcode) */
export interface VarTextRef {
  /** Wird zur aktuellen Nummer addiert (z. B. für mehrere Schilder in einem Job) */
  offset: number;
}

/** Projektweite Einstellungen für variablen Text (wie das Fenster „Variable Text“ in LightBurn) */
export interface VarText {
  start: number;
  end: number;
  /** Aktuelle Nummer: Seriennummer und Zeile der CSV-Datei */
  current: number;
  /** Schrittweite beim Weiterzählen */
  advance: number;
  /** Nach jedem gestarteten Job und jeder gespeicherten G-Code-Datei weiterzählen */
  autoAdvance: boolean;
  /** Geladene CSV-Datei */
  csv?: { name: string; header: string[] | null; rows: string[][] };
}

export type QrLevel = 'L' | 'M' | 'Q' | 'H';

/** Strichcode-Arten (1D) */
export type LinearType = 'code128' | 'ean13' | 'ean8' | 'upca' | 'code39' | 'itf';

/**
 * QR-Code oder Strichcode (1D). QR: lokale Fläche 0..size × 0..size in mm (nur die Module; die Ruhezone liegt außen herum).
 * Strichcode: Striche in 0..size × 0..height, der Klartext darunter.
 */
export interface BarcodeShape {
  kind: 'barcode';
  type: 'qr' | LinearType;
  /** Inhalt (bei variablem Text mit Platzhaltern) */
  data: string;
  /** Fehlerkorrektur */
  ec: QrLevel;
  /** QR: Kantenlänge in mm. Strichcode: Breite der Striche (ohne Ruhezone) in mm */
  size: number;
  /** Negativ: Hintergrund samt Ruhezone wird gelasert, die Module bleiben stehen (z. B. für dunkle Materialien) */
  invert: boolean;
  /** Breite der Ruhezone in Modulen (nur bei Negativ gelasert) */
  quiet: number;
  /** Strichcode: Höhe der Striche in mm */
  height?: number;
  /** Strichcode: Klartext unter den Strichen */
  text?: boolean;
  /** Strichcode: Prüfziffer anhängen (Code 39, ITF; EAN/UPC immer) */
  check?: boolean;
  /** Strichcode: Strichbreitenkorrektur in mm; gelaserte Elemente werden um diesen Betrag schmaler (Strahlbreite) */
  bwr?: number;
  vt?: VarTextRef;
  /** Eingabefelder des Dialogs (Art des Inhalts, WLAN-Daten …), damit Bearbeiten sie wieder zeigt */
  form?: Record<string, string>;
}

/** Kurve für Text auf Pfad, in lokalen Koordinaten des Texts (Kopie der gewählten Form) */
export interface TextPath {
  sub: SubPath;
  /** Verschiebung entlang der Kurve in mm (vom Anfang, der Mitte oder dem Ende je nach Ausrichtung; bei geschlossenen Formen vom obersten Punkt) */
  offset: number;
  /** Abstand der Grundlinie von der Kurve in mm; positiv = nach oben vom Text aus gesehen */
  dist: number;
  /** Laufrichtung umkehren: Text auf der anderen Seite der Kurve */
  flip: boolean;
  /** ID der verknüpften Form: Ändert sie sich, folgt der Text (wie in LightBurn). Fehlt sie, bleibt die letzte Kurve. */
  link?: number;
  /** Zuletzt abgeglichene Weltmatrizen von Text und Form, um zu erkennen, was sich bewegt hat */
  textM?: Mat;
  linkM?: Mat;
}

export interface Obj {
  id: number;
  m: Mat;
  /** Layer-/Paletten-Index 0..31 */
  layer: number;
  shape: Shape;
  /** Eigener Name aus dem Objekte-Fenster (sonst wird er aus der Form abgeleitet) */
  name?: string;
  /** Ausgeblendet: nicht gezeichnet; nimmt am Laser-Job weiter teil, solange Ausgabe
   * eingeschaltet und kein noLaser/showIf-Stopp (mit Warnung, siehe Issue #217) */
  hidden?: boolean;
  /** Gesperrt: auf der Arbeitsfläche nicht auswählbar (nur oberste Ebene) */
  locked?: boolean;
  /** Not lasered (still drawn, faded): e.g. a part that is already cut or parked for later.
   * Schließt die Laser-Ausgabe immer aus, auch bei sichtbarem Objekt und eingeschalteter Ausgabe. */
  noLaser?: boolean;
  /** Rückverweis der Schnittkontur auf ihr Bild; prevNoLaser sichert den Zustand vor der Zuordnung. */
  cutLink?: { imageId: number; prevNoLaser: boolean };
  /** Mit dem Verbindungs-Werkzeug angelegte Verbindungen zu anderen Teilen (für die 3D-Ansicht) */
  mates?: Mate[];
  /** Formeln mit Projekt-Parametern für Lage, Größe, Drehung und Formmaße (nur oberste Ebene) */
  bind?: ObjBinds;
  /** Nur zeigen (und lasern), wenn diese Formel mit Projekt-Parametern wahr ist, z. B. „Deckel“.
   * Falsch heißt Modelllogik: weder gezeichnet noch gelasert (ausgenommen ist nur die Anzeige). */
  showIf?: string;
  /** Hinweis aus dem Import (übersprungene Elemente der Quelldatei), für „Konstruktion prüfen“ */
  importNote?: string;
  /** Passermarke Nummer 1, 2, … für Print and Cut (printcut.ts): wird gezeichnet, gedruckt und exportiert, aber nie gelasert */
  reg?: number;
}

/**
 * Formeln eines Objekts, in den Einheiten der Eingabefelder: x/y in Maschinenkoordinaten am Bezugspunkt anchor
 * (Anteile 0..1 des Rahmens), w/h Rahmenmaße (lock: Seitenverhältnis halten, wenn nur eines gebunden ist),
 * rot Drehung in Grad, r Eckenradius, sides Ecken, size Schriftgröße, maxW/maxH Höchstmaße des Texts.
 */
export interface ObjBinds {
  x?: string;
  y?: string;
  w?: string;
  h?: string;
  rot?: string;
  r?: string;
  sides?: string;
  size?: string;
  maxW?: string;
  maxH?: string;
  anchor?: [number, number];
  lock?: boolean;
}
export const OBJ_BIND_KEYS = ['x', 'y', 'w', 'h', 'rot', 'r', 'sides', 'size', 'maxW', 'maxH'] as const;
export type ObjBindKey = (typeof OBJ_BIND_KEYS)[number];

/** Ausgeblendet: von Hand oder weil seine Bedingung (showIf) gerade nicht gilt */
export const isOff = (o: Obj) => !!o.hidden || (!!o.showIf && !conditionHolds(o.showIf));

/** Eigenes Objekt (ohne Vorfahren) von der Laser-Ausgabe ausgeschlossen: noLaser oder
 * showIf derzeit falsch. Hidden zählt nicht (Issue #217: Sichtbarkeit steuert nur die Anzeige). */
export const selfOutputOff = (o: Obj) => !!o.noLaser || (!!o.showIf && !conditionHolds(o.showIf));

/**
 * Verbindung zwischen zwei Teilen, gespeichert beim Teil mit der ersten Kante. Alle Punkte in lokalen Koordinaten
 * des jeweiligen Objekts; der dritte Punkt liegt jeweils auf der Materialseite der Linie.
 */
export interface Mate {
  /** ID des Gegenstücks */
  to: number;
  /** Art der Verbindung (JointKind aus joints.ts) */
  kind: string;
  /** Materialdicke */
  th: number;
  /** Kante am eigenen Teil: Anfang, Ende, Punkt im Material */
  a: [Pt, Pt, Pt];
  /** Am Gegenstück: Kante (Zinken, Überblattung, Scharnier) bzw. Mittellinie der Schlitze (Zapfen-Familie) */
  b: [Pt, Pt, Pt];
  /** Fingerzinken stehen heraus (Teile im Innenmaß gezeichnet) */
  out?: boolean;
  /** Überblattung: Kreuzungspunkt auf beiden Kanten (Anteil vom Anfang) und Schlitztiefen */
  lap?: { ua: number; ub: number; da: number; db: number };
  /**
   * Kerf und Spiel, mit denen die Verbindung gezeichnet wurde (für „Konstruktion prüfen“; fehlt bei älteren). v: Version
   * der Verbindungsgeometrie (jointsGeom.ts); ab 2 ist c das Gesamtspiel, ohne v das Spiel je Seite bei Zinken (#402).
   */
  fit?: { k: number; c: number; v?: number };
  /**
   * Finger joint or tenon and slot between a curve and a straight edge (#513): the straight part is a strip bent round
   * the curve. on:
   * the curved side ('a' = this part, 'b' = the other one); path: where the middle of the strip stands, in local
   * coordinates of the curved part; x0: position along the strip (from the start of its edge line) at the first point
   * of path; z: height of the strip's line over the curved plate. The strip's line (a or b: its edge, or for slots in
   * the strip the middle line of the slots) gives its direction.
   */
  bend?: { on: 'a' | 'b'; path: Pt[]; x0: number; z: number };
}

export type LayerMode = 'line' | 'fill';

/**
 * Was ein Layer am Werkstück tut (#265): schneiden, gravieren oder markieren. Lesen nur die 3D-Ansicht, die Steckprüfung,
 * die Konstruktionsprüfung und das Verschachteln; der G-Code hängt nicht davon ab. Fehlt = wie bisher aus Modus und
 * Sub-Layern abgeleitet.
 */
export type LayerType = 'cut' | 'engrave' | 'mark';
export const LAYER_TYPES: LayerType[] = ['cut', 'engrave', 'mark'];
export const layerTypeName = (k: LayerType) => (k === 'mark' ? t('Markieren') : k === 'engrave' ? t('Gravieren') : t('Schneiden'));

/** Haltestege (Tabs/Brücken): kurze Stellen, an denen der Laser aus ist, damit Teile nicht herausfallen */
export interface TabSettings {
  enabled: boolean;
  /** Länge eines Stegs in mm */
  size: number;
  /** true: feste Anzahl je Form, false: Abstand in mm */
  useCount: boolean;
  count: number;
  spacing: number;
  /** Formen, die in anderen Formen liegen (Löcher), bekommen keine Stege */
  skipInner: boolean;
  /** Begrenzung der Stege je Form (0 = unbegrenzt) */
  maxTabs: number;
  /** Mindestzahl der Stege je Form (Passform-Regel gewinnt bei zu kleinen Formen) */
  minTabs: number;
  /** Leistung auf den Stegen in % (0 = Laser aus wie bisher, darüber reduzierter Schnitt) */
  tabPower: number;
}

/**
 * Bearbeitungseinstellungen eines Layers (wie im Cut Settings Editor von LightBurn).
 * Alles, was eine Material-Bibliothek speichern und wieder auf einen Layer anwenden kann.
 */
export interface CutSettings {
  mode: LayerMode;
  /** mm/min */
  speed: number;
  /** % */
  power: number;
  minPower: number;
  passes: number;
  /** Air Assist während dieses Layers einschalten (M8/M7, aus mit M9) */
  air: boolean;
  /** Kerf-Versatz in mm: positiv = Außenkonturen nach außen, Löcher nach innen. Vertrag (#220): nur geschlossene Konturen mit >= 3 Punkten; offen läuft ohne Kerf durch, degeneriert/vom Versatz aufgelöst entfällt, berührend wird per Union zusammengefasst. Reihenfolge Kerf → Tabs → Perforation; Fill kerft die Hülle vor der Schraffur, Bilder ignorieren Kerf. */
  kerf: number;
  /** Nur Linie: Haltestege */
  tabs: TabSettings;
  /** Füllen: 'scan' = Zeile für Zeile, 'offset' = Ringe, die der Kontur nach innen folgen */
  fillStyle: FillStyle;
  /** Zeilenfüllen: welche Bereiche gemeinsam in einem Durchgang gefüllt werden (nur 'scan'; 'offset' füllt immer Insel für Insel) */
  fillOrder: FillOrder;
  /** Zeilenfüllen: Flutfüllung — Pfadplanung über leere Bereiche hinweg statt Zeile für Zeile (nur 'scan', erzwingt Einzel-Reihenfolge) */
  floodFill: boolean;
  /** Füllen: Zeilenabstand in mm (bei 'offset' Abstand der Ringe) */
  interval: number;
  /** Konturfolgende Füllung: höchstens so viele Ringe je Insel (0 = unbegrenzt) */
  maxRings: number;
  /** Füllen: Scanwinkel in Grad (0 = waagerecht) */
  angle: number;
  /** Füllen: zweiter Durchgang um 90° gedreht */
  crossHatch: boolean;
  /** Füllen: in beide Richtungen lasern */
  bidirectional: boolean;
  /** Füllen: Überfahrweg in % der Geschwindigkeit */
  overscan: number;
  /** Zeilenfüllen: Überfahrweg eingeschaltet (aus = kein An-/Auslauf, Darstellung im Dialog mit mm-Wert) */
  overscanOn: boolean;
  /** Nur Linie: Perforation (gestrichelt schneiden) */
  perf: PerfSettings;
  /** Nur Linie, geschlossene Formen: Anschnitt (Lead-In), Auslauf (Lead-Out) und Überschnitt */
  lead: LeadSettings;
  /** Nur Linie: Leistung in Ecken auf Min. Leistung absenken */
  ramp: RampSettings;
  /** Nur Linie: Pausen am Anfang/Ende jedes Schnitts */
  dwell: DwellSettings;
  /** Nur Linie: doppelte/überlappende Schnittlinien beim Export nur einmal schneiden (opt-in pro Bearbeitung) */
  dedup: boolean;
  /** Nur Linie: Abstand in mm, unter dem Linien als deckungsgleich gelten (wie in der Konstruktionsprüfung) */
  dedupTol: number;
  /** Z-Versatz in mm beim ersten Durchgang, positiv = Fokus tiefer ins Material (braucht eine Z-Achse am Gerät) */
  zOffset: number;
  /** Je weiterem Durchgang um so viele mm tiefer fokussieren */
  zStep: number;
  /** Sub-Layer: weitere Bearbeitungen derselben Formen nach diesem Layer (z. B. erst füllen, dann ausschneiden) */
  sub?: SubLayer[];
  /** Aussehen des Materials in der 3D-Ansicht (Farbe, Textur, Gravurdarstellung); fehlt = automatisch */
  look?: MaterialLook;
  /** Was der Layer am Werkstück tut (gilt für seine Sub-Layer mit); fehlt = aus Modus und Sub-Layern abgeleitet */
  layerType?: LayerType;
}

export type FillStyle = 'scan' | 'offset';

/** Reihenfolge der Füllbereiche im Zeilenfüllen: alles zusammen, gruppenweise, einzeln */
export type FillOrder = 'all' | 'group' | 'shape';

export interface PerfSettings {
  enabled: boolean;
  /** Geschnittene Strecke in mm */
  on: number;
  /** Lücke in mm */
  off: number;
}

export interface LeadSettings {
  leadIn: boolean;
  leadOut: boolean;
  /** Länge von Anschnitt und Auslauf in mm */
  length: number;
  /** Gerade: Winkel zur Kontur in Grad (90 = senkrecht); Vorzeichen = Seite (+ Abfallseite, − Gegenseite); Bogen: Bogenwinkel */
  angle: number;
  /** Bogen statt Gerade */
  arc: boolean;
  /** Überschnitt: nach dem Schließen so viele mm weiter der Kontur folgen */
  overcut: number;
}

export interface RampSettings {
  enabled: boolean;
  /** Länge der Rampe vor und nach der Ecke in mm */
  length: number;
  /** Ecken ab diesem Richtungswechsel in Grad */
  angle: number;
  /** Auch am Anfang und Ende jedes Schnitts */
  ends: boolean;
  /** Auch im Zeilenfüllen anwenden (nur 'scan'; 'offset' bleibt ohne Rampe) */
  inFill: boolean;
  /** Rampe zusätzlich an den Außenkanten der Füllbereiche (sonst nur an Innenkanten/Löchern) */
  outerEdge: boolean;
}

/** Nur Linie: Pausen am Anfang/Ende jedes Schnitts (Beruhigung, Absaugung, Anstechen) */
export interface DwellSettings {
  /** Pause in ms vor dem Schnitt (Anfahrberuhigung, Absaugung anlaufen lassen) */
  start: number;
  /** Pause in ms nach dem Schnitt */
  end: number;
  /** Strahl während der Startpause an (Anstechen dicker Materialien) */
  cutThrough: boolean;
  /** Leistung in % während Cut-Through */
  power: number;
}

/** Sub-Layer: eigene Bearbeitung derselben Formen; Air Assist und Aussehen gelten vom Layer */
export type SubLayer = Omit<CutSettings, 'air' | 'look' | 'sub' | 'layerType'> & { output: boolean; name: string };

export const CUT_KEYS: (keyof CutSettings)[] = [
  'mode', 'speed', 'power', 'minPower', 'passes', 'air', 'kerf', 'tabs', 'fillStyle', 'fillOrder', 'floodFill', 'interval', 'maxRings', 'angle', 'crossHatch', 'bidirectional', 'overscan', 'overscanOn',
  'perf', 'lead', 'ramp', 'dwell', 'dedup', 'dedupTol', 'zOffset', 'zStep', 'sub', 'look', 'layerType',
];

/** Felder eines Sub-Layers (alles außer Air Assist, Aussehen, Layer-Art und weiteren Sub-Layern) */
const SUB_KEYS = CUT_KEYS.filter((k) => k !== 'air' && k !== 'look' && k !== 'sub' && k !== 'layerType') as (keyof SubLayer)[];

export const defaultPerf = (): PerfSettings => ({ enabled: false, on: 1, off: 1 });
export const defaultLead = (): LeadSettings => ({ leadIn: false, leadOut: false, length: 2, angle: 90, arc: false, overcut: 0 });
export const defaultRamp = (): RampSettings => ({ enabled: false, length: 1, angle: 45, ends: false, inFill: false, outerEdge: false });
export const defaultDwell = (): DwellSettings => ({ start: 0, end: 0, cutThrough: false, power: 0 });

export function defaultSubLayer(mode: LayerMode = 'line'): SubLayer {
  const d = defaultCutSettings(mode) as Partial<CutSettings>;
  delete d.air;
  return { ...(d as SubLayer), output: true, name: '' };
}

/** Fehlende Felder eines Sub-Layers auffüllen (ältere Dateien, Import) */
function normalizeSub(s: SubLayer): SubLayer {
  const d = defaultSubLayer(s.mode === 'fill' ? 'fill' : 'line');
  const hasOn = (s as unknown as Record<string, unknown>).overscanOn !== undefined;
  for (const k of SUB_KEYS) if (k !== 'overscanOn' && s[k] === undefined) (s as unknown as Record<string, unknown>)[k] = d[k];
  if (!hasOn) s.overscanOn = (s.overscan ?? 0) > 0;
  if ((s as unknown as Record<string, unknown>).fillOrder === undefined) s.fillOrder = 'all';
  if ((s as unknown as Record<string, unknown>).floodFill === undefined) s.floodFill = false;
  if (s.ramp && (s.ramp as Partial<RampSettings>).inFill === undefined) s.ramp.inFill = false;
  if (s.ramp && (s.ramp as Partial<RampSettings>).outerEdge === undefined) s.ramp.outerEdge = false;
  fillNested(s);
  if (s.output === undefined) s.output = true;
  if (s.name === undefined) s.name = '';
  return s;
}

function fillNested(s: Pick<CutSettings, 'tabs' | 'perf' | 'lead' | 'ramp' | 'dwell'>) {
  s.tabs = { ...defaultTabs(), ...s.tabs };
  s.perf = { ...defaultPerf(), ...s.perf };
  s.lead = { ...defaultLead(), ...s.lead };
  s.ramp = { ...defaultRamp(), ...s.ramp };
  s.dwell = { ...defaultDwell(), ...s.dwell };
}

export function defaultTabs(): TabSettings {
  return { enabled: false, size: 0.5, useCount: true, count: 4, spacing: 50, skipInner: true, maxTabs: 0, minTabs: 1, tabPower: 0 };
}

export function defaultCutSettings(mode: LayerMode = 'line'): CutSettings {
  return {
    mode,
    speed: mode === 'fill' ? 3000 : 600,
    power: mode === 'fill' ? 30 : 80,
    minPower: 0,
    passes: 1,
    air: false,
    kerf: 0,
    tabs: defaultTabs(),
    fillStyle: 'scan',
    fillOrder: 'all',
    floodFill: false,
    interval: 0.1,
    maxRings: 0,
    angle: 0,
    crossHatch: false,
    bidirectional: true,
    overscan: 2.5,
    overscanOn: true,
    perf: defaultPerf(),
    lead: defaultLead(),
    ramp: defaultRamp(),
    dwell: defaultDwell(),
    dedup: false,
    dedupTol: 0.05,
    zOffset: 0,
    zStep: 0,
  };
}

/** Bearbeitungseinstellungen eines Layers als eigenständige Kopie (z. B. für die Material-Bibliothek) */
export function cutSettings(L: CutSettings): CutSettings {
  const out = {} as Record<string, unknown>;
  for (const k of CUT_KEYS) out[k] = structuredClone(L[k]);
  return out as unknown as CutSettings;
}

export interface Layer extends CutSettings {
  index: number;
  name: string;
  output: boolean;
  show: boolean;
  /** Ausgabereihenfolge (kleiner = früher) */
  priority?: number;
  /** Einstellungen für die Bilder dieses Layers */
  img?: ImageLayer;
  /** ID des Eintrags der Material-Bibliothek, aus dem die Einstellungen stammen */
  material?: string;
  /** Objekte dieses Layers sind auf der Arbeitsfläche nicht auswählbar */
  locked?: boolean;
}

/** Schneidet der Layer Linien (selbst im Modus Linie oder über einen eingeschalteten Sub-Layer)? */
export const isCutLayer = (L: Layer) => L.mode === 'line' || !!L.sub?.some((s) => s.output && s.mode === 'line');

/** Gespeicherte Layer-Art prüfen; undefined, wenn sie fehlt oder unbekannt ist */
export const cleanLayerType = (v: unknown): LayerType | undefined => (LAYER_TYPES.includes(v as LayerType) ? (v as LayerType) : undefined);

/**
 * Schneidet der Layer durch das Material (3D-Ansicht, Steckprüfung, Konstruktionsprüfung, Verschachteln)? Wie isCutLayer, außer der Layer ist
 * ausdrücklich Gravur oder Markierung (#265): Seine Formen liegen dann auf der Oberfläche, auch geschlossene.
 */
export const cutsThrough = (L: Layer) => isCutLayer(L) && (cleanLayerType(L.layerType) ?? 'cut') === 'cut';

/**
 * cutsThrough für eine Form. Auch Generator-Objekte (Zahnrad, Musterfüllung) folgen der Layer-Art; nur Teile einer
 * Baugruppe nicht, die baut die 3D-Ansicht unabhängig vom Layer räumlich auf.
 */
export const shapeCutsThrough = (o: Obj, L: Layer) => (o.shape.kind === 'gen' && o.shape.asm ? isCutLayer(L) : cutsThrough(L));

/** Ältere Dateien kennen nicht alle Einstellungen: fehlende mit Standardwerten auffüllen */
export function normalizeLayer(L: Layer): Layer {
  if (L.tabs && L.fillStyle !== undefined && L.fillOrder !== undefined && L.floodFill !== undefined && L.overscanOn !== undefined && L.maxRings !== undefined && L.ramp && (L.ramp as Partial<RampSettings>).inFill !== undefined && (L.ramp as Partial<RampSettings>).outerEdge !== undefined && L.dwell && L.dedup !== undefined && L.dedupTol !== undefined && L.zStep !== undefined && (!L.sub || L.sub.every((s) => s.ramp && (s.ramp as Partial<RampSettings>).inFill !== undefined && (s.ramp as Partial<RampSettings>).outerEdge !== undefined && s.dwell && s.dedup !== undefined && s.dedupTol !== undefined && s.maxRings !== undefined && s.output !== undefined && s.name !== undefined))) return L;
  return normalizeCut(L);
}

/** Fehlende Bearbeitungseinstellungen mit Standardwerten auffüllen (ältere Dateien, Material-Bibliotheken, Import) */
export function normalizeCut<T extends CutSettings>(L: T): T {
  const d = defaultCutSettings(L.mode);
  // Überfahrweg-Schalter vorab sichern: alte Dateien kennen nur die Menge (an = Menge > 0).
  const hasOn = (L as unknown as Record<string, unknown>).overscanOn !== undefined;
  for (const k of CUT_KEYS) if (k !== 'overscanOn' && L[k] === undefined && k !== 'sub' && k !== 'look' && k !== 'layerType') (L as unknown as Record<string, unknown>)[k] = d[k];
  if (!hasOn) L.overscanOn = (L.overscan ?? 0) > 0;
  if ((L as unknown as Record<string, unknown>).fillOrder === undefined) L.fillOrder = 'all';
  if ((L as unknown as Record<string, unknown>).floodFill === undefined) L.floodFill = false;
  // Ältere Rampen kennen die Füllmodus-Schalter noch nicht (ganze Objekte aus alter Datei/Mediathek).
  if (L.ramp && (L.ramp as Partial<RampSettings>).inFill === undefined) L.ramp.inFill = false;
  if (L.ramp && (L.ramp as Partial<RampSettings>).outerEdge === undefined) L.ramp.outerEdge = false;
  fillNested(L);
  if (L.sub !== undefined) L.sub = Array.isArray(L.sub) && L.sub.length ? L.sub.map(normalizeSub) : undefined;
  return L;
}

/** Eine Seite des Projekts: eigene Objekte, Layer-Einstellungen gelten für das ganze Projekt */
export interface Page {
  name: string;
  objs: Obj[];
}

export interface Doc {
  version: 2;
  bed: { w: number; h: number };
  pages: Page[];
  /** Index der aktuellen Seite; gezeichnet, bearbeitet, gelasert und exportiert wird nur sie */
  page: number;
  /**
   * Objekte der aktuellen Seite. Zugriff auf pages[page].objs (nicht aufzählbar, landet also nicht in JSON);
   * Dokumente immer über newDoc() bzw. loadDoc() erzeugen.
   */
  objs: Obj[];
  layers: Record<number, Layer>;
  /** Variabler Text: Zähler und CSV-Daten des Projekts */
  vt?: VarText;
  /** Projekt-Parameter (Zahlen, Texte, Ja/Nein) für Platzhalter und Formeln; Grundlage für Vorlagen */
  params?: ProjectParam[];
  /** Vorlagen-Angaben: Titel, Beschreibung und die beim Ausfüllen gefragten Parameter */
  template?: TemplateInfo;
  /** Tabelle für Serien (Datei → Serie aus Tabelle): Kopfzeile und Zeilen */
  seriesTable?: SeriesTable;
  /** Projekt-Notizen (Fenster „Notizen“): Material, Aufbau und Bearbeitung als freier Text */
  notes?: ProjectNotes;
  /** Hilfslinien aus dem Lineal: eigene Ebene, keine Objekte, werden nie gelasert oder exportiert (alle Seiten) */
  guides?: Guide[];
  /** Ebene „Hilfslinien“ ausgeblendet bzw. gesperrt (nicht verschiebbar) */
  guidesHidden?: boolean;
  guidesLocked?: boolean;
  /** Nur in Projektdateien: Bilddaten (Asset-ID → data:-URL) */
  assets?: Record<string, string>;
  /** Nur in Projektdateien: 3D-Modelle der Generatoren (Kennung → Daten, siehe model3d/store.ts) */
  meshes?: Record<string, string>;
  /** Frei gestaltete, gestapelte Platten für die 3D-Ansicht. */
  multiLayerAssemblies?: MultiLayerAssembly[];
  /** Nur Auswahl lasern: Stand beim Speichern, wird beim Öffnen aufs Gerät übernommen */
  cutSelected?: boolean;
  /** Job-Ursprung 0 … 8: Stand beim Speichern, wird beim Öffnen aufs Gerät übernommen */
  jobOrigin?: number;
  /** Laser job graph (#551): own order, steps and G-code for the job; absent = normal layer order */
  jobGraph?: JobGraph;
}

/** Eine Platte referenziert ein oberstes Objekt; dessen Inhalt bleibt vollständig editierbar. */
export interface MultiLayerPlate {
  object: number;
  name: string;
  thickness: number;
  look: MaterialLook;
  /** Abbildung der Zeichenfläche in die Montage; spätere Nesting-Verschiebungen ändern die Montage nicht. */
  anchor: Mat;
}

export interface MultiLayerAssembly {
  id: string;
  plates: MultiLayerPlate[];
}

/** Hilfslinie über das ganze Bett: 'y' = waagrecht auf Höhe v, 'x' = senkrecht bei v (Weltkoordinaten in mm) */
export interface Guide {
  axis: 'x' | 'y';
  v: number;
}

/** Hilfslinien aus einer Datei prüfen; fehlerhafte Einträge fallen weg */
export function cleanGuides(raw: unknown): Guide[] {
  if (!Array.isArray(raw)) return [];
  const out: Guide[] = [];
  for (const g of raw) {
    const r = g as Record<string, unknown>;
    if (!r || (r.axis !== 'x' && r.axis !== 'y') || typeof r.v !== 'number' || !Number.isFinite(r.v)) continue;
    out.push({ axis: r.axis, v: r.v });
  }
  return out;
}

/**
 * Bis Version 2.0.0-rc.1 waren Hilfslinien gewöhnliche Linien auf dem Werkzeug-Layer T1 (über das ganze Bett,
 * nur verschoben, ohne Namen). Solche Linien werden zu echten Hilfslinien.
 */
export function legacyGuide(o: Obj, bed: { w: number; h: number }): Guide | null {
  const s = o.shape;
  if (o.layer !== 30 || o.name || o.hidden || o.locked || s.kind !== 'path' || s.subs.length !== 1) return null;
  const sp = s.subs[0];
  if (sp.closed || sp.nodes.length !== 2) return null;
  const [a, b] = sp.nodes;
  if (a.cin || a.cout || b.cin || b.cout || a.x !== 0 || a.y !== 0) return null;
  const m = o.m;
  if (m[0] !== 1 || m[1] !== 0 || m[2] !== 0 || m[3] !== 1) return null;
  if (b.y === 0 && b.x === bed.w && m[4] === 0) return { axis: 'y', v: m[5] };
  if (b.x === 0 && b.y === bed.h && m[5] === 0) return { axis: 'x', v: m[4] };
  return null;
}

/** Abschnitte der Projekt-Notizen; leere Abschnitte werden nicht gespeichert */
export const NOTE_KEYS = ['material', 'setup', 'process'] as const;
export type NoteKey = (typeof NOTE_KEYS)[number];
export type ProjectNotes = Partial<Record<NoteKey, string>>;

/** Nur nicht leere Text-Abschnitte behalten; nichts übrig = undefined */
export function cleanNotes(raw: unknown): ProjectNotes | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: ProjectNotes = {};
  for (const k of NOTE_KEYS) {
    const v = (raw as Record<string, unknown>)[k];
    if (typeof v === 'string' && v.trim()) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

export const pageName = (i: number) => t('Seite {n}', { n: i + 1 });

/**
 * Rohdaten (Datei, Autosave, Undo-Zwischenstand) zu einem Dokument machen.
 * Ältere einseitige Dateien (version 1, nur objs) werden zu einem Projekt mit einer Seite.
 */
export function loadDoc(raw: unknown): Doc {
  const d = raw as Record<string, unknown>;
  if (!d || typeof d !== 'object') throw new Error(t('Keine gültige Projektdatei'));
  let pages = d.pages as Page[] | undefined;
  if (!Array.isArray(pages)) {
    if (!Array.isArray(d.objs)) throw new Error(t('Keine gültige Projektdatei'));
    pages = [{ name: pageName(0), objs: d.objs as Obj[] }];
  }
  pages = pages.filter((p) => p && Array.isArray(p.objs));
  if (!pages.length) pages = [{ name: pageName(0), objs: [] }];
  pages.forEach((p, i) => (p.name = typeof p.name === 'string' && p.name ? p.name : pageName(i)));
  delete d.objs;
  d.version = 2;
  d.pages = pages;
  d.page = Math.min(Math.max(0, Math.floor(Number(d.page) || 0)), pages.length - 1);
  d.bed ??= { w: 400, h: 400 };
  d.layers ??= {};
  migrateImageOutput(d.layers as Record<number, Layer>, pages);
  for (const p of pages) for (const o of p.objs) normalizeRectsDeep(o);
  const mla = Array.isArray(d.multiLayerAssemblies) ? d.multiLayerAssemblies : [];
  const seen = new Set<number>();
  const cleanAssemblies: MultiLayerAssembly[] = [];
  for (const rawAsm of mla) {
    const a = rawAsm as Partial<MultiLayerAssembly>;
    if (typeof a.id !== 'string' || !a.id || !Array.isArray(a.plates)) continue;
    const plates: MultiLayerPlate[] = [];
    for (const rawPlate of a.plates) {
      const p = rawPlate as Partial<MultiLayerPlate>;
      if (!Number.isInteger(p.object) || p.object === undefined || seen.has(p.object) || typeof p.name !== 'string' || typeof p.thickness !== 'number' || !isFinite(p.thickness) || p.thickness <= 0 || p.thickness > 50) continue;
      const look = cleanLook(p.look);
      if (!look) continue;
      seen.add(p.object);
      const anchor = Array.isArray(p.anchor) && p.anchor.length === 6 && p.anchor.every((v) => typeof v === 'number' && isFinite(v)) ? p.anchor as Mat : IDENT;
      plates.push({ object: p.object, name: p.name, thickness: p.thickness, look, anchor });
    }
    if (plates.length) cleanAssemblies.push({ id: a.id, plates });
  }
  if (cleanAssemblies.length) d.multiLayerAssemblies = cleanAssemblies;
  else delete d.multiLayerAssemblies;
  const notes = cleanNotes(d.notes);
  if (notes) d.notes = notes;
  else delete d.notes;
  const graph = cleanJobGraph(d.jobGraph);
  if (graph) d.jobGraph = graph;
  else delete d.jobGraph;
  const guides = cleanGuides(d.guides);
  const bed = d.bed as { w: number; h: number };
  for (const p of pages) {
    const keep = p.objs.filter((o) => {
      const g = legacyGuide(o, bed);
      if (g && !guides.some((x) => x.axis === g.axis && x.v === g.v)) guides.push(g);
      return !g;
    });
    if (keep.length !== p.objs.length) p.objs = keep;
  }
  if (guides.length) d.guides = guides;
  else delete d.guides;
  if (d.guidesHidden !== true) delete d.guidesHidden;
  if (d.guidesLocked !== true) delete d.guidesLocked;
  Object.defineProperty(d, 'objs', {
    enumerable: false,
    configurable: true,
    get(this: Doc) {
      return this.pages[this.page].objs;
    },
    set(this: Doc, v: Obj[]) {
      this.pages[this.page].objs = v;
    },
  });
  return d as unknown as Doc;
}

/** Objekte aller Seiten (oberste Ebene) */
export const allObjs = (doc: Doc): Obj[] => doc.pages.flatMap((p) => p.objs);

// Farbpalette 00–29 plus T1/T2 (Werkzeug-Layer), angelehnt an die gewohnte Reihenfolge.
export const PALETTE: string[] = [
  '#000000', '#0000ff', '#ff0000', '#00c000', '#c0c000', '#ff8000', '#00c0c0', '#ff00ff',
  '#a0a0a0', '#0000a0', '#a00000', '#00a000', '#a0a000', '#c08000', '#00a0ff', '#a000a0',
  '#808080', '#7d87b9', '#bb7784', '#4a6fe3', '#d33f6a', '#8cd78c', '#f0b98d', '#f6c4e1',
  '#fa9ed4', '#500a78', '#b45a00', '#004754', '#86fa88', '#e0c040', '#f36926', '#0c96d9',
];

export const layerLabel = (i: number) => (i >= 30 ? `T${i - 29}` : String(i).padStart(2, '0'));

export function defaultLayer(index: number): Layer {
  return {
    ...defaultCutSettings(index === 0 ? 'fill' : 'line'),
    index,
    name: `C${layerLabel(index)}`,
    output: index < 30,
    show: true,
  };
}

let nextId = 1;
export const newId = () => nextId++;
export function bumpIds(objs: Obj[]) {
  const walk = (o: Obj) => {
    nextId = Math.max(nextId, o.id + 1);
    if (o.shape.kind === 'group') o.shape.children.forEach(walk);
  };
  objs.forEach(walk);
}

export function newDoc(): Doc {
  return loadDoc({ version: 2, bed: { w: 400, h: 400 }, pages: [{ name: pageName(0), objs: [] }], page: 0, layers: {} });
}

export function clone<T>(v: T): T {
  return structuredClone(v);
}

/** Kennung einer neuen Baugruppe (Teile eines Generators, die gemeinsam neu berechnet werden) */
export const newAsmId = () => Math.random().toString(36).slice(2, 10);

/** Tiefe Kopie mit neuen IDs. */
export function cloneObj(o: Obj): Obj {
  return cloneObjs([o])[0];
}

/**
 * Objekte gemeinsam kopieren (neue IDs). Text auf Pfad, dessen Form mitkopiert wird, folgt der Kopie der Form;
 * fehlt die Form, verliert die Kopie die Verknüpfung und behält nur die Kurve.
 */
export function cloneObjs(objs: Obj[]): Obj[] {
  const ids = new Map<number, number>();
  const asms = new Map<string, string>();
  const texts: TextShape[] = [];
  const mated: Obj[] = [];
  const cuts: ImageShape[] = [];
  const links: Obj[] = [];
  const re = (x: Obj) => {
    const id = newId();
    ids.set(x.id, id);
    x.id = id;
    if (x.shape.kind === 'group') x.shape.children.forEach(re);
    // Kopierte Teile einer Baugruppe bilden eine eigene Baugruppe
    if (x.shape.kind === 'gen' && x.shape.asm) {
      if (!asms.has(x.shape.asm)) asms.set(x.shape.asm, newAsmId());
      x.shape.asm = asms.get(x.shape.asm);
    }
    if (x.shape.kind === 'path' && x.shape.mark) {
      const [a, part] = x.shape.mark.split('/');
      if (!asms.has(a)) asms.set(a, newAsmId());
      x.shape.mark = `${asms.get(a)}/${part}`;
    }
    if (x.shape.kind === 'text' && x.shape.path?.link !== undefined) texts.push(x.shape);
    if (x.shape.kind === 'image' && x.shape.cut?.contourId !== undefined) cuts.push(x.shape);
    if (x.cutLink) links.push(x);
    if (x.mates) mated.push(x);
  };
  const out = objs.map((o) => {
    const c = clone(o);
    re(c);
    return c;
  });
  for (const s of texts) {
    const link = ids.get(s.path!.link!);
    if (link !== undefined) s.path!.link = link;
    else delete s.path!.link;
  }
  // Bildkonturen bleiben anders als Textlinks auch dann verknüpft, wenn die Kontur nicht
  // mitkopiert wurde: die hängende ID blockiert den aktivierten Schnitt (Review-Vorgabe).
  for (const s of cuts) {
    const target = ids.get(s.cut!.contourId!);
    if (target !== undefined) s.cut!.contourId = target;
  }
  for (const x of links) {
    const target = ids.get(x.cutLink!.imageId);
    if (target !== undefined) x.cutLink!.imageId = target;
  }
  // Verbindungen bleiben nur zwischen mitkopierten Teilen erhalten
  for (const x of mated) {
    x.mates = x.mates!.filter((m) => ids.has(m.to)).map((m) => ({ ...m, to: ids.get(m.to)! }));
    if (!x.mates.length) delete x.mates;
  }
  return out;
}

/** Alle Blatt-Objekte samt Welt-Matrix. */
export function* leaves(objs: Obj[], parent: Mat = IDENT): Generator<[Obj, Mat]> {
  for (const o of objs) {
    const m = mul(parent, o.m);
    if (o.shape.kind === 'group') yield* leaves(o.shape.children, m);
    else yield [o, m];
  }
}

/** Wie leaves(), aber ohne ausgeblendete Objekte (samt dem Inhalt ausgeblendeter Gruppen). */
export function* visibleLeaves(objs: Obj[], parent: Mat = IDENT): Generator<[Obj, Mat]> {
  for (const o of objs) {
    if (isOff(o)) continue;
    const m = mul(parent, o.m);
    if (o.shape.kind === 'group') yield* visibleLeaves(o.shape.children, m);
    else yield [o, m];
  }
}

/** Like visibleLeaves(), but also without objects excluded from output (noLaser, including group contents). */
export function* laserLeaves(objs: Obj[], parent: Mat = IDENT): Generator<[Obj, Mat]> {
  for (const o of objs) {
    if (isOff(o) || o.noLaser) continue;
    const m = mul(parent, o.m);
    if (o.shape.kind === 'group') yield* laserLeaves(o.shape.children, m);
    else yield [o, m];
  }
}

/**
 * Blätter für die Laser-Ausgabe (Issue #217): Sichtbarkeit (hidden, Layer-show)
 * entscheidet nur über die Anzeige im Editor, nicht über die Teilnahme am Job.
 * Ausgeschlossen sind nur noLaser (eigene Markierung oder Gruppe darüber) und
 * showIf mit derzeit falscher Bedingung (Modelllogik, vererbt wie noLaser).
 * Im Unterschied zu laserLeaves() sind hier versteckte Objekte enthalten.
 */
export function* outputLeaves(objs: Obj[], parent: Mat = IDENT, noLaserAbove = false, offAbove = false): Generator<[Obj, Mat]> {
  for (const o of objs) {
    const nl = noLaserAbove || !!o.noLaser;
    const off = offAbove || (!!o.showIf && !conditionHolds(o.showIf));
    // Ausgeschlossene Teilbäume ganz überspringen (Kinder wären ebenfalls ausgeschlossen)
    if (nl || off) continue;
    const m = mul(parent, o.m);
    if (o.shape.kind === 'group') yield* outputLeaves(o.shape.children, m, nl, off);
    else yield [o, m];
  }
}

/** Leaves that are not lasered because they or a group above them are marked noLaser */
export function noLaserLeaves(objs: Obj[], out = new Set<Obj>(), off = false): Set<Obj> {
  for (const o of objs) {
    const here = off || !!o.noLaser;
    if (o.shape.kind === 'group') noLaserLeaves(o.shape.children, out, here);
    else if (here) out.add(o);
  }
  return out;
}

/** Layer, unter dem ein Objekt im Objekte-Fenster steht: bei Gruppen der Layer des ersten Teils */
export function homeLayer(o: Obj): number {
  if (o.shape.kind !== 'group') return o.layer;
  for (const [l] of leaves([o])) return l.layer;
  return o.layer;
}

export function setLayerDeep(o: Obj, layer: number) {
  o.layer = layer;
  if (o.shape.kind === 'group') o.shape.children.forEach((c) => setLayerDeep(c, layer));
}

/**
 * Moving a group to another layer (#255): 'all' puts every object in it on the new layer (setLayerDeep),
 * 'preserve' only those on the group's layer (homeLayer) and keeps the other layers, e.g. an engraving.
 */
export type ChildLayers = 'preserve' | 'all';

/** Group whose objects (hidden ones included) are on more than one layer */
export function mixedLayers(o: Obj): boolean {
  if (o.shape.kind !== 'group') return false;
  const layers = new Set<number>();
  for (const [l] of leaves([o])) layers.add(l.layer);
  return layers.size > 1;
}

/** Each group (nested ones too) gets the layer of its first object, like homeLayer; innermost groups first */
export function syncGroupLayers(o: Obj) {
  if (o.shape.kind !== 'group') return;
  o.shape.children.forEach(syncGroupLayers);
  o.layer = homeLayer(o);
}

/** Move the objects on the group's layer (homeLayer) to the new layer, keep the others, then sync the group layers */
export function setLayerPreserving(o: Obj, layer: number) {
  if (o.shape.kind !== 'group') {
    o.layer = layer;
    return;
  }
  const from = homeLayer(o);
  for (const [l] of leaves([o])) if (l.layer === from) l.layer = layer;
  syncGroupLayers(o);
}

/** Move an object to a layer, keeping or not the other layers inside groups */
export const setLayerOf = (o: Obj, layer: number, childLayers: ChildLayers) =>
  childLayers === 'all' ? setLayerDeep(o, layer) : setLayerPreserving(o, layer);

/** Manual assignment per layer inside groups: old layer → new layer; layers not in the map stay */
export type LayerMap = Map<number, number>;
/** What to do with groups on several layers: keep, move all, or a manual map */
export type LayerChoice = ChildLayers | LayerMap;

/** Every object in the group whose layer is in the map goes to the mapped layer, then sync the group layers */
export function setLayerMapped(o: Obj, map: LayerMap) {
  for (const [l] of leaves([o])) {
    const to = map.get(l.layer);
    if (to !== undefined) l.layer = to;
  }
  syncGroupLayers(o);
}
