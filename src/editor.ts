import { installPinchGestures } from './canvasZoom';
// Editor: Zustand, Ansicht, Auswahl und Werkzeugwahl. Die übrigen Bereiche liegen in src/editor/
// und werden unten in die Klasse eingehängt.
import { CornerMode, Doc, Mat, apply, newDoc, Obj, Pt, Shape, SubPath, TextShape, visibleLeaves, VarText } from './model';
import { defaultVarText, setVarTextSource } from './vartext';
import { setParamSource } from './params';
import type { Issue } from './generators';
import type { CheckIssue } from './check';
import type { LeadMark } from './gcode';
import { onImageReady } from './images';
import { scheduleStartPoints } from './startPoints';
import { BoolBase } from './ops';
import { onFontLoaded } from './fonts';
import { commitPendingInput } from './dom';
import { onDisplayUnit } from './units';
import { EdgePick } from './joints';
import { Box, boundsOf, hitLeaf } from './geom';
import { AlignGuide, SNAP_TARGET_ORDER, SnapHit, SnapKind, SnapSet, TrackDwell } from './snap';
import { History } from './history';
import { Tool, RULER, CANVAS_THEMES, HANDLE_OFF, Drag, NodeHover, SegHover, TOOL_HINTS } from './editor/shared';
import { EditorCommands } from './editor/commands';
import { EditorDocument, restartAutosaveTimer } from './editor/document';
import { EditorHinges } from './editor/hinges';
import { EditorPattern } from './editor/pattern';
import { EditorImages, loadDxfFallbackUnit, loadImportAutoGroup, loadImportAutoSelect, loadImportCenterInBed, loadImportCloseTolerance, loadImportHiddenLayers, loadImportSkippedNote, loadSvgDpi, type SvgDpi } from './editor/imageops';
import { EditorImageHandles } from './editor/imageHandles';
import { EditorJoints } from './editor/joints';
import { EditorFillet, type FilletTarget } from './editor/fillet';
import { EditorKeyboard, loadNudgeSteps, type NudgeSteps } from './editor/keyboard';
import { EditorNodes } from './editor/nodes';
import { EditorObjects } from './editor/objects';
import { EditorPaths } from './editor/paths';
import { EditorExtend } from './editor/extend';
import { EditorPointer, loadRightPan, loadZoomInverted } from './editor/pointer';
import { EditorRender, loadBedCenterCross, loadCanvasDark, loadCanvasFilled, loadHandleSize, loadImageSmoothing, loadShowCrosshair, loadShowStartPoints, loadStartPointColor } from './editor/render';
import { EditorShapeOps } from './editor/shapeops';
import { EditorSnapping, loadSnapTolerance, type SnapTolerance } from './editor/snapping';
import { EditorToolOptions, loadRememberToolOptions, loadSelectAfterDraw } from './editor/toolOptions';
import { EditorGuides } from './editor/guides';
import { DEFAULT_TEXT_DEFAULTS, EditorText } from './editor/text';
import { EditorGenerators } from './editor/generators';
import { EditorParams } from './editor/params';
import { EditorNest } from './editor/nest';
import { EditorSeries } from './editor/series';
import { EditorCheck } from './editor/check';
import { EditorLibrary } from './editor/library';
import { EditorWarp } from './editor/warp';
import { EditorNotes } from './editor/notes';
import { EditorTabs, ProjectTab } from './editor/tabs';
import { EditorRelations, RelPick } from './editor/relations';
import { EditorSketch, SketchSession } from './editor/sketch';
import type { RelMode } from './relations';
import { t } from './i18n';
import { installOverlapPicker, loadClickTolerance, saveClickTolerance, DEFAULT_CLICK_TOLERANCE_PX } from './overlapPicker';
import { EditorFreehand } from './editor/freehand';
import type { FreehandMode } from './freehandEdit';
import { EditorSelection } from './editor/selection';
import { DEFAULT_GRID, GridSettings } from './grid';
import { EditorIsolation, IsolationState } from './editor/isolation';
import { EditorVector, VectorPlan } from './editor/vector';
import type { ArcDraft, ArcMode } from './editor/arc';

import { EditorOutline, type OutlinePreview } from './editor/outline';
import { EditorShaper, type ShaperSession } from './editor/shaper';
import { SHAPER_CLOSE_GAP } from './shaper';
import { EditorInteraction, BuilderSession } from './editor/interaction';
import { EditorContourOffset } from './editor/contourOffset';
import {
  baselineTypography,
  getTypography,
  onTypographyChange,
  resolveTypography,
  type ResolvedTypography,
} from './uiTypography';

export type { Tool } from './editor/shared';
export { RULER, TOOL_HINTS } from './editor/shared';

export class Editor {
  overlapHover: Obj | null = null;
  /**
   * Überlappungsauswahl-Sperre: nach einer Wahl aus dem Überlappungsmenü (langer Rechtsklick)
   * behält ein kurzer Rechtsklick auf dieses Objekt die Auswahl, statt das oberste Objekt
   * neu zu wählen. Wird bei Rechtsklick anderswo und sobald das Objekt nicht mehr gewählt ist aufgehoben.
   */
  overlapLock: Obj | null = null;
  freehandMode:FreehandMode='continue';
  freehandTolerance=0.2;
  handleSets=new Map<Obj,Set<string>>();
  nodeLasso=false;
  doc: Doc = newDoc();
  sel: Obj[] = [];
  tool: Tool = 'select';
  rotateMode = false;
  /** Frei gesetzter Drehpunkt im Drehmodus */
  pivot: Pt | null = null;
  view = { zoom: 2, ox: 60, oy: 40 };
  filled = loadCanvasFilled();
  /** Kantenglättung beim Bild-Zoomen (abschaltbar, Default an = heutiges Verhalten) */
  imageSmoothing = loadImageSmoothing();
  /** Dunkles Design der Arbeitsfläche */
  dark = false;
  /** Aufgelöste Schriftfaktoren je Gruppe (Arbeitsfläche); live über Typografie-Änderungen aktualisiert */
  typo: ResolvedTypography = baselineTypography();
  snapGrid = false;
  gridStep = 1;
  /** Hintergrundgitter (Ansicht → Gitter), je Nutzer gespeichert */
  grid: GridSettings = { ...DEFAULT_GRID };
  /** An Objekten fangen (Knoten, Mittelpunkte, Zentren, Schnittpunkte, Linien) */
  snapObjects = true;
  /** Aktive Objektfang-Ziele; Default alle Arten (SNAP_TARGET_ORDER) */
  snapTargets: SnapKind[] = [...SNAP_TARGET_ORDER];
  /** Aktueller Fangpunkt zur Anzeige */
  snapHit: SnapHit | null = null;
  /** Ausrichtungshilfen (Alt) zur Anzeige */
  alignGuides: AlignGuide[] = [];
  /** Gemerkte Tracking-Punkte (Hover-Dwell, Weltkoordinaten, max. 7); Esc/Werkzeugwechsel löscht */
  trackPts: Pt[] = [];
  /** Laufende Hover-Dwell-Beobachtung für trackPts */
  trackDwell: TrackDwell | null = null;
  /** Stillhalte-Timer für Dwell ohne Mausbewegung */
  trackTimer: ReturnType<typeof setTimeout> | null = null;
  /** Mittelpunktkreuze: aus, bei Auswahl/unter dem Mauszeiger, immer */
  centerMarks: 'off' | 'auto' | 'all' = 'auto';
  /** Objekt unter dem Mauszeiger, dessen Mittelpunkte gezeigt werden */
  centerHover: Obj | null = null;

  // Beziehungen (einmal angewendet) und Messen
  relMode: RelMode = 'concentric';
  relPicks: RelPick[] = [];
  relHover: RelPick | null = null;
  /** Abstand für die Beziehung „Abstand“ erfragen (ui.ts); null = abgebrochen */
  onRelDistance: ((current: number) => Promise<number | null>) | null = null;
  /** Messung: Anfang und (wenn fertig) Ende in Welt-mm */
  measure: { a: Pt; b: Pt | null } | null = null;
  /** Kreis unter dem Mauszeiger im Werkzeug „Messen“ */
  measureCircle: { c: Pt; r: number } | null = null;

  // Skizzenmodus (Skizzen mit Beziehungen und Bemaßungen)
  sketchEdit: SketchSession | null = null;
  /** Wert einer Bemaßung erfragen (ui.ts): Zahl oder Formel; null = abgebrochen; place = Ablage (Bildschirm-px) */
  onSketchValue: ((title: string, current: number, unit: string, expr?: string, options?: import('./sketchDimensionInput').DimensionInputOptions) => Promise<import('./sketchDimensionInput').DimensionValue | null>) | null = null;
  onSketchTrimLosses?: (losses: readonly import('./sketch/model').SkCon[], deleting?: boolean) => Promise<boolean>;
  onSketchSplitInset?: (plan: NonNullable<ReturnType<typeof import('./sketch/splitInset').planSplitInset>>) => Promise<boolean>;
  snapCache: { ver: number; set: SnapSet } | null = null;
  snapVer = 0;
  /** Counts document changes only ('doc' events); caches that hover hints must not invalidate key on it */
  docVer = 0;
  /** Lead-ins/outs shown by the start point tool, rebuilt when the document changes */
  leadCache: { ver: number; marks: LeadMark[] } | null = null;
  currentLayer = 0;
  activeLayer: number | null = null;
  polySides = 6;
  polyStar = false;
  rectRadius = 0;
  /** Rechteck-Ecken als Fase statt Rundung anlegen/umschalten */
  rectChamfer = false;
  textDefaults: Omit<TextShape, 'kind' | 'text'> = { ...DEFAULT_TEXT_DEFAULTS };
  cursor: Pt = { x: 0, y: 0 };
  /** Linienwerkzeug: Pfad im Entstehen (Weltkoordinaten) */
  draft: SubPath | null = null;
  /** Fortgesetztes Original zu `draft` (bleibt bis zum Commit im Dokument, Esc-sicher) */
  continuedFrom: Obj | null = null;
  nodeHover: NodeHover | null = null;
  segHover: SegHover | null = null;
  /** S6-Follow-up: Hilfslinie aus dem Objekte-Panel hervorheben (Hover flüchtig, Pin per Klick); Index in doc.guides, nicht persistent */
  guideHover: number | null = null;
  guidePin: number | null = null;
  /** Ausgewählte Knoten des Knotenziels als "Unterpfad:Index" */
  nodeSel = new Set<string>();
  nodeSelObj: Obj | null = null;
  isolation: IsolationState | null = null;
  nodeSets = new Map<Obj, Set<string>>();
  segmentSets = new Map<Obj, Set<string>>();
  nodeEditObj: Obj | null = null;
  vectorPreview: VectorPlan[] | null = null;
  pencilTolerance = 0.2;
  pencilClosed = false;
  /** Bogenwerkzeug: Konstruktionsart und Schnittrichtung (CCW = gegen den Uhrzeigersinn) */
  arcMode: ArcMode = 'center';
  arcCw = false;
  /** Laufender Bogen über mehrere Klicks hinweg */
  arcDraft: ArcDraft | null = null;
  /** Shaper: Grundform-Erkennung an/aus; Schließabstand, Glättung und Schnittbreite liegen in eigenen Feldern. */
  shaperRecognize = true;
  /** Schnittbreite in mm (gesamt, nicht Radius). */
  shaperTolerance = 1;
  /** Endpunktabstand in mm, ab dem eine Geste als geschlossen gilt. */
  shaperCloseGap = SHAPER_CLOSE_GAP;
  /** Glättung der Geste in mm (0 = aus). */
  shaperSmoothing = 0.8;
  /** Nachjustierbare letzte Shaper-Operation. */
  shaperEdit: ShaperSession | null = null;
  /** Zuletzt angezeigter Schließzustand während des Ziehens (für den Hinweis). */
  shaperCloseHint: boolean | null = null;
  builderSession: BuilderSession | null = null;
  suppressContextMenu = false;
  /** Drag with the right mouse button pans the view (opt-in, Edit → Settings → Mouse and keyboard) */
  rightPan = loadRightPan();
  /** Eigenes Dunkel für die Arbeitsfläche, unabhängig vom UI-Design (opt-in, Default: Design folgen) */
  canvasDark = loadCanvasDark();
  /** Vom UI-Design vorgegebener Dunkel-Wert; wirksam ist canvasDark || themeDark */
  themeDark = false;
  /** Griff- und Knotengröße in px (Default 8 = heutiges Aussehen) */
  handleSize = loadHandleSize();
  /** Vollbild-Fadenkreuz an der Zeigerposition (opt-in) */
  showCrosshair = loadShowCrosshair();
  /** Geplante Laserstartpunkte als Overlay (opt-in, Standard aus; Arbeitsfläche + Jobvorschau) */
  showStartPoints = loadShowStartPoints();
  /** Eigene Markerfarbe der Laserstartpunkte ('' = Design-Vorgabe) */
  startPointColor = loadStartPointColor();
  /** Cache geplanter Laserstartpunkte in Editor-Weltkoordinaten (null = verborgen: aus, veraltet oder Planung läuft) */
  startPointsCache: Array<{ x: number; y: number }> | null = null;
  startPointsTimer: ReturnType<typeof setTimeout> | null = null;
  /** Generierungszähler: Ergebnisse überholter Planungsläufe werden verworfen */
  startPointsGen = 0;
  /** Kreuz in der Bettmitte (opt-in) */
  bedCenterCross = loadBedCenterCross();
  /** Zeiger auf der Fläche (für das Fadenkreuz; pointerleave setzt zurück) */
  cursorOnCanvas = false;
  /** Inverted mouse-wheel zoom direction (opt-in, Edit → Settings → Mouse and keyboard) */
  zoomInverted = loadZoomInverted();
  /** Werkzeugschalter über Neustarts merken (Opt-in, Edit → Settings → Maus und Tastatur) */
  rememberToolOptions = loadRememberToolOptions();
  /** Nach dem Zeichnen zur Auswahl wechseln (Edit → Settings → Maus und Tastatur) */
  selectAfterDraw = loadSelectAfterDraw();
  /** Schrittweiten der Pfeiltasten in mm (Edit → Settings → Maus und Tastatur) */
  nudgeSteps: NudgeSteps = loadNudgeSteps();
  /** Klick-Auswahltoleranz in px (Edit → Settings → Maus und Tastatur) */
  clickTolerance = loadClickTolerance();
  /** Fangdistanzen in px, normal und mit Alt (Edit → Settings → Arbeitsfläche und Fangen) */
  snapTolerance: SnapTolerance = loadSnapTolerance();
  /** Importiertes nach dem Import auswählen (Opt-out, an) */
  importAutoSelect = loadImportAutoSelect();
  /** Import in Bettmitte legen (Opt-in, aus) */
  importCenterInBed = loadImportCenterInBed();
  /** Hinweise zu übersprungenen Inhalten anzeigen (Opt-out, an) */
  importSkippedNote = loadImportSkippedNote();
  /** Importiertes automatisch gruppieren (Opt-out, an) */
  importAutoGroup = loadImportAutoGroup();
  /** SVG-Auflösung für einheitenlose/px-Maße (Opt-out, 96 DPI) */
  svgDpi: SvgDpi = loadSvgDpi();
  /** DXF-Einheit als Fallback in mm (Opt-out, 1 = mm) */
  dxfFallbackUnitMm = loadDxfFallbackUnit();
  /** Auto-Close-Toleranz in mm beim Import (Opt-out, 0.005; 0 = nur exakt schließen) */
  importCloseToleranceMm = loadImportCloseTolerance();
  /** Versteckte Ebenen/Formen importieren (Opt-out, an = heutiges Verhalten) */
  importHiddenLayers = loadImportHiddenLayers();
  /** Klick-Toleranz ändern und merken */
  setClickTolerance(v: number) {
    if (!saveClickTolerance(v)) throw new Error(t('Einstellung konnte nicht gespeichert werden.'));
    this.clickTolerance = v;
  }
  onCanvasContext: ((event: MouseEvent) => void) | null = null;
  hint = '';

  /** Rückgängig-Verlauf mit benannten Schritten (Verlaufsfenster, höchstens 200) */
  history = new History();

  // Mehrere Projekte als Tabs (src/editor/tabs.ts); der aktive Tab liegt in doc, history und view
  tabs: ProjectTab[] = [];
  tabIndex = 0;
  /** Tabs haben sich geändert (Liste, aktiver Tab, Name, ungespeichert); von der Oberfläche gesetzt */
  onTabsChange: (() => void) | null = null;
  get tab(): ProjectTab {
    return this.tabs[this.tabIndex];
  }
  clipboard: Obj[] = [];
  drag: Drag | null = null;
  space = false;
  dirty = true;
  ctx: CanvasRenderingContext2D;
  dpr = 1;
  private listeners = new Set<(what: 'doc' | 'sel' | 'view' | 'tool') => void>();
  saveTimer = 0;
  /** Intervall-Timer für Auto-save (0 = aus); Neustart über setAutosaveInterval */
  autoSaveTimer = 0;
  textEditor: ((o: Obj, isNew: boolean) => void) | null = null;
  /** Einfügen aus der System-Zwischenablage (Bilder, SVG); true = verarbeitet */
  externalPaste: ((data: DataTransfer) => Promise<boolean>) | null = null;
  pasteTimer = 0;
  /** Hintergrund auf dem Bett unter dem Raster (Kamerabild), in Weltkoordinaten gezeichnet */
  background: ((ctx: CanvasRenderingContext2D) => void) | null = null;

  // Dokument, Rückgängig/Wiederholen, Autosave und Seiten
  /** Während batch(): alle Änderungen zählen als ein Undo-Schritt */
  batching = false;

  // Fangen an Raster, Objekten und Hilfslinien
  /** Ist der Werkzeug-Modus einer, bei dem der Mauszeiger schon ohne Ziehen fängt? */
  get drawTool() {
    return this.tool === 'pencil' || this.tool === 'shaper' || this.tool === 'line' || this.tool === 'curvature' || this.tool === 'arc' || this.tool === 'rect' || this.tool === 'ellipse' || this.tool === 'polygon' || this.tool === 'text' || this.tool === 'measure';
  }

  finishDraft() {
    if (this.tool === 'curvature') this.finishCurvature();
    else this.finishLine();
    if (this.tool !== 'sketch') this.clearTrack();
  }

  // Pfad-Werkzeuge: Schließen, Verbinden, Zerlegen, Startpunkt, Trimmen
  // Startpunkt setzen
  /** Node under the pointer in the start point tool; on an edge of a closed contour: u = path parameter, pt = world point */
  startHover: { obj: Obj; m: Mat; sub: number; idx: number; u?: number; pt?: Pt } | null = null;
  // Trimmen
  /** Abschnitt unter dem Mauszeiger im Trimm-Werkzeug (Welt) */
  trimHover: { obj: Obj; sub: number; span: [number, number] | null; piece: SubPath } | null = null;
  trimCache: { ver: number; world: Map<Obj, SubPath[]>; cuts: Map<string, number[]> } | null = null;
  // Verlängern (Gegenstück zu Trimmen)
  /** Offenes Ende unter dem Mauszeiger im Verlängern-Werkzeug (Welt) */
  extendHover: {
    obj: Obj; m: Mat; sub: number; atStart: boolean; end: Pt; dir: Pt;
    path: Pt[]; cands: { pt: Pt; dist: number; virtual: boolean }[]; cand: number; mode: 'tangent' | 'arc';
  } | null = null;
  /** Verlängern-Modus: tangentialer Strahl oder echte Bogenfortsetzung */
  extendMode: 'tangent' | 'arc' = 'tangent';

  // Verbindungen (Fingerzinken, Schlitz und Zapfen)
  /** Gewählte Kanten für eine Verbindung (höchstens zwei) und Kante unter dem Mauszeiger */
  jointPicks: EdgePick[] = [];
  jointHover: EdgePick | null = null;
  /** Öffnet den Verbindungs-Dialog (ui.ts) */
  onJointDialog: (() => void) | null = null;
  /** Vorschau der Verbindung: neue Konturen der betroffenen Objekte (Welt) */
  jointPreview: SubPath[] | null = null;
  /** Werkzeug „Verbindung“ wurde als Scharnier-Generator gestartet (Dialog öffnet mit „Scharnier für Deckel“) */
  jointHingeMode = false;

  // Interaktives Kanten-Werkzeug (Runden/Innenrunden/Fasen an zwei Kanten)
  /** Gewählte Kanten (höchstens zwei) und Kante unter dem Mauszeiger */
  filletPicks: EdgePick[] = [];
  filletHover: EdgePick | null = null;
  /** Vorschau des Kantensatzes (Welt, ohne das Dokument zu ändern) */
  filletPreview: SubPath[] | null = null;
  /** Modus und Wert des Kanten-Werkzeugs */
  filletMode: CornerMode = 'round';
  filletR = 3;
  /** Destruktiv anwenden: Geometrie einbrennen, keinen änderbaren Satz speichern */
  filletDestructive = false;
  /** Angebot bei nicht benachbarten Kanten: Schnittpunkt der Verlängerungen (lokal) + beteiligte Stücke */
  filletOffer: { obj: Obj; m: Mat; sub: number; segA: number; segB: number; x: Pt } | null = null;
  /** Satz, der gerade geändert wird (null = neuer Satz) */
  filletEditId: string | null = null;
  /** Ausstehendes Kantenziel (Eckpunkt, Rechteck-Ecke oder Verlängerung) */
  filletTarget: FilletTarget | null = null;
  /** Objekt, dessen Sätze das Panel zeigt (null = alle) */
  filletListObj: Obj | null = null;
  /** Re-Bake nach Verformung ist fehlgeschlagen (Hinweis am Drag-Ende) */
  filletRebakeFailed = false;
  /** Panel-Callback (filletPanel.ts, gesetzt von ui.ts) */
  onFilletPanel: (() => void) | null = null;

  // Biegeschnitte (Living Hinges)
  /** Vorschau der Biegeschnitte (Welt) */
  hingePreview: SubPath[] | null = null;
  /** Preview of the pattern fill (world) */
  patternPreview: SubPath[] | null = null;

  // In Pfad umwandeln, Boolesche Operationen, Offset und Arrays
  /** Basis bei Booleschen Operationen: zuerst gewähltes, hinterstes oder vorderstes Objekt */
  boolBase: BoolBase = 'selection';
  /** Originalobjekte nach Booleschen Operationen behalten */
  boolKeep = false;
  /** Vorschau für den Offset-Dialog (ohne das Dokument zu ändern) */
  offsetPreview: SubPath[] | null = null;
  outlinePreview: OutlinePreview | null = null;
  /** Vorschau für die Array-Dialoge: Weltmatrix je Kopie (die erste ist das Original) */
  arrayPreview: Mat[] | null = null;
  /** Mittelpunkt des Kreisarrays (Welt), wird als Kreuz gezeigt */
  arrayCenter: Pt | null = null;
  /** Position des Laserkopfs (Werkstückkoordinaten, y nach oben), solange verbunden */
  laserPos: Pt | null = null;
  /** Punkt auf der Arbeitsfläche abfragen (z. B. „Laser zur Klickposition“): Linksklick ruft ihn mit Weltpunkt auf */
  pickHandler: ((p: Pt) => void) | null = null;
  /** Wird beim Beenden der Abfrage aufgerufen (Esc, Werkzeugwechsel, endPick) */
  pickEnd: (() => void) | null = null;

  // Knotenbearbeitung
  /** Anzahl ausgewählter Knoten für die Oberfläche */
  get nodeSelCount() {
    return this.tool === 'node' ? this.selectedNodes().length : 0;
  }

  // Befehle: Löschen, Kopieren, Einfügen, Transformieren, Formparameter
  /** Rasterarray-Dialog öffnen (Ctrl+Shift+A, von der Oberfläche gesetzt) */
  onGridArray: (() => void) | null = null;
  /** Datei > Importieren (von der Oberfläche gesetzt) */
  onImport: (() => void) | null = null;
  /** Tastenkürzel ausführen (von der Oberfläche gesetzt, #453); true = Taste verarbeitet */
  onCommandKey: ((e: KeyboardEvent) => boolean) | null = null;

  // QR-Codes, variabler Text, Text und Text auf Pfad
  /** Doppelklick auf einen QR-Code: Dialog zum Bearbeiten öffnen */
  onBarcodeEdit: ((o: Obj) => void) | null = null;
  /** Projektweite Einstellungen (werden beim ersten Zugriff angelegt) */
  get varText(): VarText {
    return (this.doc.vt ??= defaultVarText());
  }
  shownVt = new WeakMap<Shape, string>();

  // Parametrische Bauteile (Generatoren)
  /** Doppelklick auf ein Bauteil: Generator-Dialog mit seinen Parametern öffnen */
  onGenEdit: ((o: Obj) => void) | null = null;
  /** Rückfrage, bevor eine Aktion Bauteile in Pfade umwandelt (von der Oberfläche gesetzt) */
  onGenGuard: ((objs: Obj[], action: string) => Promise<'convert' | 'edit' | 'cancel'>) | null = null;
  /** Läuft gerade ein Aufruf eines KI-Agenten? Dann gibt es keine Rückfragen, sondern Fehlermeldungen. */
  agentCall = false;

  // Projekt-Parameter
  /** Formeln, die sich bei der letzten Neuberechnung nicht auswerten ließen (für das Parameter-Fenster) */
  paramProblems: { obj: Obj; issues: Issue[] }[] = [];

  // Konstruktion prüfen
  /** Befunde der letzten Prüfung (aktuelle Seite) */
  checkIssues: CheckIssue[] = [];
  /** Angeklickter Befund (stärker hervorgehoben) */
  checkActive: CheckIssue | null = null;
  /** Befunde auf der Arbeitsfläche markieren (solange das Fenster Prüfung zu sehen ist) */
  checkMarks = false;
  /** In dieser Sitzung ausgeblendete Befunde */
  checkIgnored = new Set<string>();
  /** Lage auf dem Bett prüfen? (von laser.ts gesetzt: nicht bei Start ab Benutzer-Ursprung/Position oder mit Drehachse) */
  checkBedApplies: () => boolean = () => true;
  /** Manuelle Schnittreihenfolge laut Geräte-Schaltern? (von laser.ts gesetzt: alle drei Optimierungen aus) */
  manualOrder: () => boolean = () => false;

  // Zeichnen der Arbeitsfläche
  get colors() {
    return this.dark ? CANVAS_THEMES.dark : CANVAS_THEMES.light;
  }

  constructor(public canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
    this.restore();
    setVarTextSource(() => this.doc.vt);
    setParamSource(() => this.doc.params);
    // Datum und Uhrzeit in variablem Text aktuell halten
    window.setInterval(() => this.refreshVarText(), 15000);
    this.loadSnapSettings();
    this.loadGridSettings();
    this.loadBoolSettings();
    this.loadToolOptions();
    this.loadTextDefaults();
    restartAutosaveTimer(this);
    // Texte werden mit den Schriftkonturen gezeichnet; nach dem Laden einer Schrift neu zeichnen.
    // Eine neue Kontur ändert die Geometrie: mit Overlay auch die Startpunkte neu planen (gilt auch
    // bei „Nur Auswahl aus“, wo reine Auswahl-Änderungen gerade nicht neu planen).
    onFontLoaded(() => {
      this.emit('sel');
      scheduleStartPoints(this);
    });
    onImageReady(() => {
      this.redraw();
      // Nachgeladenes Bild: nur neu planen, wenn das Overlay an ist und nichts angezeigt wird
      // (früherer Lauf ist dann an fehlenden Bilddaten gescheitert); sonst reicht Nachzeichnen.
      if (this.showStartPoints && !this.startPointsCache) scheduleStartPoints(this);
    });
    // Display unit (mm/inch) changed: refresh numeric fields, status bar, rulers and canvas labels
    onDisplayUnit(() => this.emit('sel'));
    // Schriftgrößen der Arbeitsfläche live nachführen (Baseline bis Speicher gelesen ist)
    this.typo = resolveTypography(getTypography());
    onTypographyChange(() => {
      this.typo = resolveTypography(getTypography());
      this.redraw();
    });
    new ResizeObserver(([entry]) => this.resize(entry.contentRect)).observe(canvas);
    canvas.addEventListener('pointerdown', (e) => this.onDown(e));
    // Prevent native middle-button paste/autoscroll without interrupting pointer-based panning.
    canvas.addEventListener('mousedown', (e) => e.button === 1 && e.preventDefault());
    canvas.addEventListener('auxclick', (e) => e.button === 1 && e.preventDefault());
    installOverlapPicker(this);
    canvas.addEventListener('pointermove', (e) => this.onMove(e));
    canvas.addEventListener('pointerup', (e) => this.onUp(e));
    const cancelPointer = (e: PointerEvent) => {
      this.outlinePreview?.areaInput?.stop(e.pointerId);
      if (this.sketchEdit?.dimPress?.pointerId === e.pointerId) this.sketchEdit.dimPress = undefined;
      this.cancelPointerDrag(e);
    };
    canvas.addEventListener('pointercancel', cancelPointer);
    canvas.addEventListener('lostpointercapture', cancelPointer);
    canvas.addEventListener('pointerleave', () => {
      if (this.sketchEdit?.trimPreview) {
        this.sketchEdit.trimPreview = undefined;
        this.redraw();
      }
      const hideCrosshair = this.cursorOnCanvas && this.showCrosshair;
      this.cursorOnCanvas = false;
      if (this.drag || (!this.nodeHover && !this.segHover && !this.snapHit && !this.alignGuides.length)) {
        if (hideCrosshair) this.redraw();
        return;
      }
      this.nodeHover = this.segHover = null;
      this.clearSnap();
      this.redraw();
    });
    canvas.addEventListener('dblclick', (e) => this.onDouble(e));
    canvas.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    installPinchGestures(canvas, (factor, x, y) => this.zoomAt(factor, x, y));
    canvas.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      // Right button still held with right-drag panning: click or drag is decided on release
      if (this.drag?.type === 'right') { this.drag.context = true; return; }
      if (this.suppressContextMenu) { this.suppressContextMenu = false; return; }
      this.onCanvasContext?.(e);
    });
    window.addEventListener('keydown', (e) => this.onKey(e));
    window.addEventListener('paste', (e) => this.onPaste(e));
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') this.space = false;
      if (this.tool === 'extend' && e.target === canvas && this.extendHover && (e.key === 'Control' || e.key === 'Meta')) {
        const { x, y } = this.toScreen(this.cursor);
        this.updateExtendHover(x, y, e.ctrlKey || e.metaKey);
      }
    });
    const loop = () => {
      // Ein Fehler in einem Frame darf die nächsten Bedienaktionen nicht vom Zeichnen abschneiden.
      requestAnimationFrame(loop);
      if (this.dirty) {
        this.dirty = false;
        this.syncTextLinks();
        this.render();
      }
    };
    requestAnimationFrame(loop);
  }

  on(fn: (what: 'doc' | 'sel' | 'view' | 'tool') => void) {
    this.listeners.add(fn);
  }
  off(fn: (what: 'doc' | 'sel' | 'view' | 'tool') => void) {
    this.listeners.delete(fn);
  }
  emit(what: 'doc' | 'sel' | 'view' | 'tool') {
    this.updateIsolation(what);
    this.updateInteraction(what);
    this.dirty = true;
    if (what !== 'view') this.snapVer++;
    if (what === 'doc') this.docVer++;
    if (what === 'doc') this.syncTextLinks();
    this.listeners.forEach((f) => f(what));
    if (what === 'doc') this.scheduleSave();
  }
  redraw() {
    this.dirty = true;
  }

  // ---------- Ansicht ----------

  private resize(r: Pick<DOMRectReadOnly, 'width' | 'height'>) {
    const oldW = this.w,
      oldH = this.h;
    // Zeigte die Ansicht gerade den ganzen Arbeitsbereich (Start oder „Seite einpassen“), wird neu eingepasst,
    // sonst bleibt die Mitte der Ansicht in der Mitte (z. B. beim Maximieren des Fensters)
    const wasFitted = this.sized && this.fitView !== null && this.sameView(this.fitView);
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(r.width * this.dpr);
    this.canvas.height = Math.round(r.height * this.dpr);
    if (!this.sized) {
      if (r.width < 1 || r.height < 1) return;
      this.sized = true;
      this.zoomPage();
    } else if (wasFitted) {
      this.zoomPage();
    } else if (oldW > 0 && oldH > 0) {
      this.view.ox += (this.w - oldW) / 2;
      this.view.oy += (this.h - oldH) / 2;
      this.emit('view');
    }
    this.dirty = true;
  }
  private sized = false;
  /** Ansicht nach dem letzten Einpassen des Arbeitsbereichs (null = seitdem gezoomt oder verschoben) */
  private fitView: { zoom: number; ox: number; oy: number } | null = null;
  private sameView(v: { zoom: number; ox: number; oy: number }) {
    return Math.abs(v.zoom - this.view.zoom) < 1e-9 && Math.abs(v.ox - this.view.ox) < 1e-6 && Math.abs(v.oy - this.view.oy) < 1e-6;
  }
  get w() {
    return this.canvas.width / this.dpr;
  }
  get h() {
    return this.canvas.height / this.dpr;
  }
  /** Punktabfrage starten; jeder Linksklick ruft onPick, bis endPick() (oder Esc) sie beendet */
  startPick(onPick: (p: Pt) => void, onEnd?: () => void, hint?: string) {
    this.endPick();
    this.pickHandler = onPick;
    this.pickEnd = onEnd ?? null;
    if (hint) this.hint = hint;
    this.canvas.style.cursor = 'crosshair';
    this.emit('tool');
  }

  endPick() {
    if (!this.pickHandler) return;
    const end = this.pickEnd;
    this.pickHandler = this.pickEnd = null;
    this.hint = TOOL_HINTS[this.tool];
    this.canvas.style.cursor = this.tool === 'select' ? 'default' : this.tool === 'text' ? 'text' : 'crosshair';
    this.emit('tool');
    end?.();
  }

  toWorld(sx: number, sy: number): Pt {
    return { x: (sx - this.view.ox) / this.view.zoom, y: (sy - this.view.oy) / this.view.zoom };
  }
  toScreen(p: Pt): Pt {
    return { x: p.x * this.view.zoom + this.view.ox, y: p.y * this.view.zoom + this.view.oy };
  }
  zoomBox(b: Box, pad = 30) {
    const W = this.w - RULER - pad * 2,
      H = this.h - RULER - pad * 2;
    if (W <= 0 || H <= 0) return;
    const z = Math.min(W / Math.max(b.w, 1), H / Math.max(b.h, 1));
    this.view.zoom = Math.min(200, z);
    this.view.ox = RULER + pad + (W - b.w * this.view.zoom) / 2 - b.x * this.view.zoom;
    this.view.oy = RULER + pad + (H - b.h * this.view.zoom) / 2 - b.y * this.view.zoom;
    this.emit('view');
  }
  zoomPage() {
    this.zoomBox({ x: 0, y: 0, w: this.doc.bed.w, h: this.doc.bed.h });
    this.fitView = { ...this.view };
  }
  zoomSelection() {
    const b = this.selBounds();
    if (b) this.zoomBox(b, 60);
  }
  zoomAt(f: number, sx = this.w / 2, sy = this.h / 2) {
    const z = Math.max(0.05, Math.min(500, this.view.zoom * f));
    const wpt = this.toWorld(sx, sy);
    this.view.zoom = z;
    this.view.ox = sx - wpt.x * z;
    this.view.oy = sy - wpt.y * z;
    this.emit('view');
  }
  /** Maschinenkoordinaten (Ursprung unten links) */
  toMachine(p: Pt): Pt {
    return { x: p.x, y: this.doc.bed.h - p.y };
  }

  // ---------- Auswahl ----------

  selBounds(): Box | null {
    return boundsOf(this.sel);
  }
  setSel(objs: Obj[]) {
    // A pending toolbar edit belongs to the previous selection: flush it first so a
    // canvas click on another text does not apply the old input to the new selection.
    commitPendingInput();
    if (this.isolation) objs = objs.filter((o) => this.isolation!.ids.has(o.id) || !this.isolation!.known.has(o.id));
    for (const o of this.nodeSets.keys()) if (!objs.includes(o)) this.nodeSets.delete(o);
    for (const o of this.segmentSets.keys()) if (!objs.includes(o)) this.segmentSets.delete(o);
    for (const o of this.handleSets.keys()) if (!objs.includes(o)) this.handleSets.delete(o);
    if (objs.length !== this.sel.length || objs.some((o, i) => o !== this.sel[i])) {
      this.pivot = null;
      this.rotateMode = false;
    }
    this.sel = objs;
    if (!objs.length) this.rotateMode = false;
    this.emit('sel');
  }
  /** Oberstes Objekt der Ebene 0 unter dem Weltpunkt. */
  hitTest(p: Pt): Obj | null {
    const tol = (this.clickTolerance ?? DEFAULT_CLICK_TOLERANCE_PX) / this.view.zoom;
    for (let i = this.doc.objs.length - 1; i >= 0; i--) {
      const top = this.doc.objs[i];
      if (!this.selectable(top)) continue;
      for (const [leaf, m] of visibleLeaves([top])) {
        const ly = this.layer(leaf.layer);
        if (!ly.show) continue;
        if (hitLeaf(leaf, m, p, tol, this.filled && ly.mode === 'fill')) return top;
      }
    }
    return null;
  }

  handlePoints(b: Box): Pt[] {
    const a = this.toScreen({ x: b.x, y: b.y }),
      c = this.toScreen({ x: b.x + b.w, y: b.y + b.h });
    const x0 = a.x - HANDLE_OFF,
      y0 = a.y - HANDLE_OFF,
      x1 = c.x + HANDLE_OFF,
      y1 = c.y + HANDLE_OFF,
      xm = (x0 + x1) / 2,
      ym = (y0 + y1) / 2;
    return [
      { x: x0, y: y0 }, { x: xm, y: y0 }, { x: x1, y: y0 }, { x: x1, y: ym },
      { x: x1, y: y1 }, { x: xm, y: y1 }, { x: x0, y: y1 }, { x: x0, y: ym },
    ];
  }
  hitHandle(sx: number, sy: number): number {
    const b = this.selBounds();
    if (!b) return -1;
    const hs = this.handlePoints(b);
    const tol = Math.max(5, this.handleSize / 2 + 1);
    for (let i = 0; i < 8; i++) {
      if (this.rotateMode && i % 2 === 1) continue;
      if (Math.abs(hs[i].x - sx) <= tol && Math.abs(hs[i].y - sy) <= tol) return i;
    }
    return -1;
  }
  /** Genau ein wählbares Rechteck: Ziel des Eckenradius-Griffs (Zahlenfeld bleibt Quelle der Wahrheit). */
  rectRadiusTarget(): Obj | null {
    if (this.sel.length !== 1 || this.rotateMode || this.tool !== 'select') return null;
    const o = this.sel[0];
    if (o.shape.kind !== 'rect' || !this.selectable(o)) return null;
    return o;
  }
  /** Griffposition in Bildschirmpixeln: auf der Diagonalen im Abstand des Radius von der Ecke. */
  rectRadiusScreen(): Pt | null {
    const o = this.rectRadiusTarget();
    if (!o || o.shape.kind !== 'rect') return null;
    const s = o.shape;
    const limit = Math.min(Math.abs(s.w), Math.abs(s.h)) / 2;
    const corners = s.corners ?? [s.r, s.r, s.r, s.r];
    const r = Math.max(0, Math.min(Math.max(...corners), Number.isFinite(limit) ? limit : 0));
    return this.toScreen(apply(o.m, r, r));
  }
  /** 24px-Trefferfläche für den Eckenradius-Griff. */
  hitRectRadius(sx: number, sy: number): boolean {
    const p = this.rectRadiusScreen();
    if (!p) return false;
    const tol = Math.max(12, this.handleSize / 2 + 1);
    return Math.abs(p.x - sx) <= tol && Math.abs(p.y - sy) <= tol;
  }
  /** Bereich knapp außerhalb der Eckgriffe: dort dreht Ziehen die Auswahl auch im Skaliermodus. */
  hitRotateZone(sx: number, sy: number): boolean {
    const b = this.selBounds();
    if (!b) return false;
    const hs = this.handlePoints(b);
    const inside = sx > hs[0].x && sx < hs[4].x && sy > hs[0].y && sy < hs[4].y;
    if (inside) return false;
    return [0, 2, 4, 6].some((i) => {
      const d = Math.hypot(hs[i].x - sx, hs[i].y - sy);
      return d > 6 && d < 24;
    });
  }
  /** Drehpunkt: frei gesetzter Punkt oder Mitte der Auswahl */
  rotationCenter(): Pt | null {
    const b = this.selBounds();
    if (!b) return null;
    return this.pivot ?? { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  }
  hitPivot(sx: number, sy: number): boolean {
    if (!this.rotateMode) return false;
    const c = this.rotationCenter();
    if (!c) return false;
    const q = this.toScreen(c);
    return Math.hypot(q.x - sx, q.y - sy) < 8;
  }
  startRotate(wp: Pt) {
    this.snapshot(t('Drehen'));
    const c = this.rotationCenter()!;
    this.drag = { type: 'rotate', center: c, a0: Math.atan2(wp.y - c.y, wp.x - c.x), orig: this.sel.map((o) => o.m), angle: 0 };
  }

  // ---------- Werkzeuge ----------

  setTool(t: Tool) {
    // Re-selecting Shaper must not discard its active editing session.
    if (t === 'shaper' && this.tool === 'shaper' && this.shaperEdit) return;
    if (t !== 'builder') this.builderSession = null;
    if (this.drag) this.cancelDrag();
    // Erst das Verlassen des Werkzeugs beendet die Shaper-Nachbearbeitung.
    this.shaperEdit = null;
    this.shaperCloseHint = null;
    if (this.draft) this.finishDraft();
    // Werkzeugwechsel verwirft einen laufenden Bogen (Esc bleibt die bewusste Abbruchtaste).
    this.arcDraft = null;
    // Tracking points only live for one tool session; Esc (tool:select) clears them too.
    this.clearTrack();
    this.tool = t;
    this.nodeHover = this.segHover = null;
    this.jointPicks = [];
    this.endPick();
    this.jointHover = null;
    this.jointHingeMode = false;
    this.filletPicks = [];
    this.filletHover = null;
    this.filletPreview = null;
    this.filletTarget = null;
    this.filletOffer = null;
    this.filletEditId = null;
    this.trimHover = null;
    this.extendHover = null;
    this.startHover = null;
    this.relPicks = [];
    this.relHover = null;
    this.measure = null;
    this.measureCircle = null;
    if (t !== 'sketch') {
      this.sketchEdit?.valueEdit?.controller.abort();
      this.sketchEdit = null;
    }
    this.clearSnap();
    this.hint = TOOL_HINTS[t];
    this.canvas.style.cursor = t === 'select' ? 'default' : t === 'text' ? 'text' : 'crosshair';
    if (t === 'extend') this.canvas.focus();
    this.emit('tool');
  }
}

// Die Teile in src/editor/ sind Klassen ohne eigene Felder; ihre Methoden haben `this: Editor` und werden hier
// in Editor.prototype kopiert. Neue Methoden kommen in den passenden Teil, neue Felder in die Klasse Editor oben.
export interface Editor
  extends EditorFreehand, EditorSelection, EditorDocument,
    EditorPointer,
    EditorKeyboard,
    EditorSnapping,
    EditorGuides,
    EditorNodes,
    EditorPaths,
    EditorExtend,
    EditorShapeOps,
    EditorJoints,
    EditorFillet,
    EditorFillet,
    EditorHinges,
    EditorPattern,
    EditorCommands,
    EditorObjects,
    EditorText,
    EditorToolOptions,
    EditorGenerators,
    EditorParams,
    EditorNest,
    EditorSeries,
    EditorCheck,
    EditorLibrary,
    EditorWarp,
    EditorNotes,
    EditorImages,
    EditorImageHandles,
    EditorTabs,
    EditorRelations,
    EditorSketch,
    EditorIsolation,
    EditorVector,
    EditorShaper,
    EditorOutline,
    EditorInteraction,
    EditorContourOffset,
    EditorRender {}

const PARTS = [
  EditorFreehand,
  EditorSelection,
  EditorDocument,
  EditorPointer,
  EditorKeyboard,
  EditorSnapping,
  EditorGuides,
  EditorNodes,
  EditorPaths,
  EditorExtend,
  EditorShapeOps,
  EditorJoints,
  EditorFillet,
  EditorHinges,
  EditorPattern,
  EditorCommands,
  EditorObjects,
  EditorText,
  EditorToolOptions,
  EditorGenerators,
  EditorParams,
  EditorNest,
  EditorSeries,
  EditorCheck,
  EditorLibrary,
  EditorWarp,
  EditorNotes,
  EditorImages,
  EditorImageHandles,
  EditorTabs,
  EditorRelations,
  EditorSketch,
  EditorIsolation,
  EditorVector,
  EditorShaper,
  EditorOutline,
  EditorInteraction,
  EditorContourOffset,
  EditorRender,
];
for (const part of PARTS) {
  for (const [key, desc] of Object.entries(Object.getOwnPropertyDescriptors(part.prototype))) {
    if (key !== 'constructor') Object.defineProperty(Editor.prototype, key, desc);
  }
}
