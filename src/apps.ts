// Werkzeugkasten: welche Generatoren und Werkzeuge als Kacheln erscheinen, in welcher Gruppe, mit welchem
// kurzen Namen, Erklärsatz und welchen Suchwörtern. Was eine Kachel tut (Symbol, Aufruf, ob sie gerade
// möglich ist), kommt von der gleichnamigen Aktion der Funktionsleisten (ui.ts, buildBars).
// Neues Werkzeug: Aktion in buildBars anlegen und hier eintragen; npm run test:apps prüft beides.
// Generators bring their own tile (Generator.tile) and are merged in by rows(); do not list them here.
// Ohne DOM, damit die Tests in Node laufen.
import en from './locales/en.json';
import { t } from './i18n';
import { GENERATORS } from './generators/index';
import { isValidPluginCategory, PLUGIN_CATEGORY_RE, RESERVED_PLUGIN_CATEGORIES } from './plugins/manifest';
export { isValidPluginCategory, PLUGIN_CATEGORY_RE, RESERVED_PLUGIN_CATEGORIES };

export type AppGroup = 'mech' | 'box' | 'model3d' | 'join' | 'arrange' | 'text' | 'image' | 'laser' | 'cad';
/** Additional built-in toolbox categories primarily used by plugins (hidden when empty) */
export type PluginCategory = 'decor' | 'games' | 'signs' | 'measure';
export type BuiltinGroup = AppGroup | PluginCategory;

export interface AppGroupInfo<Id extends string = AppGroup> {
  id: Id;
  /** Überschrift der Gruppe */
  label: string;
  /** Kurzname für den Filterknopf */
  chip: string;
  /** Symbol vor der Überschrift (icons.ts) */
  icon: string;
}

export type ToolboxGroupInfo = AppGroupInfo<string>;

export interface AppInfo {
  /** Kennung der Aktion in den Funktionsleisten */
  id: string;
  group: AppGroup;
  /** Name unter der Kachel */
  name: string;
  /** Ein Satz Erklärung (Tooltip) */
  desc: string;
  /** Weitere Suchwörter, durch Leerzeichen getrennt */
  keys: string;
  /** Version, mit der das Werkzeug dazukam (für die Markierung „NEU“); fehlt = schon lange da */
  since?: string;
}

/** Gruppen in der Reihenfolge im Fenster */
export const appGroups = (): AppGroupInfo[] => [
  { id: 'mech', label: t('Mechanik'), chip: t('Mechanik'), icon: 'gear' },
  { id: 'box', label: t('Boxen und Möbel'), chip: t('Boxen'), icon: 'box' },
  { id: 'model3d', label: t('3D-Steckmodelle'), chip: t('3D'), icon: 'discsphere' },
  { id: 'cad', label: t('Skizzen mit Beziehungen'), chip: t('Skizze'), icon: 'sketch' },
  { id: 'join', label: t('Verbindungen und Biegen'), chip: t('Verbindungen'), icon: 'joint' },
  { id: 'arrange', label: t('Vervielfältigen und Anordnen'), chip: t('Anordnen'), icon: 'gridArray' },
  { id: 'text', label: t('Text und Daten'), chip: t('Text'), icon: 'qr' },
  { id: 'image', label: t('Bild|Werkzeugkasten'), chip: t('Bild|Werkzeugkasten'), icon: 'image' },
  { id: 'laser', label: t('Laser und Kalibrieren'), chip: t('Laser'), icon: 'mattest' },
];

/** Zusätzliche feste Standard-Kategorien für Plugins (erscheinen nur, wenn belegt) */
export const pluginCategoryGroups = (): AppGroupInfo<PluginCategory>[] => [
  { id: 'decor', label: t('Deko und Kunst'), chip: t('Deko|Werkzeugkasten'), icon: 'decor' },
  { id: 'games', label: t('Spiele und Puzzles'), chip: t('Spiele|Werkzeugkasten'), icon: 'games' },
  { id: 'signs', label: t('Schilder und Karten'), chip: t('Schilder|Werkzeugkasten'), icon: 'signs' },
  { id: 'measure', label: t('Messen und Werkzeuge'), chip: t('Messen|Werkzeugkasten'), icon: 'measure' },
];

/** Alle in KizamuBeam fest bekannten Kategorien (Kern + Plugin-Standardkategorien) */
export const builtinToolboxGroups = (): AppGroupInfo<BuiltinGroup>[] => [...appGroups(), ...pluginCategoryGroups()];

export function formatCustomCategoryId(id: string): string {
  return id
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

export interface PluginCategoryMeta {
  category?: string;
  categoryLabel?: string;
  categoryChip?: string;
  categoryIcon?: string;
}

/** Resolve one plugin's category to its toolbox group info, or null when uncategorized (falls back to 'pack'). */
export function resolvePluginCategory(
  meta: PluginCategoryMeta,
  knownIcons?: Record<string, string>,
): ToolboxGroupInfo | null {
  const id = meta.category;
  if (!isValidPluginCategory(id)) return null;
  const builtin = builtinToolboxGroups().find((g) => g.id === id);
  if (builtin) return builtin;
  const label = meta.categoryLabel?.trim() || formatCustomCategoryId(id);
  const chip = meta.categoryChip?.trim() || label;
  const icon = meta.categoryIcon && (!knownIcons || knownIcons[meta.categoryIcon]) ? meta.categoryIcon : 'packs';
  return { id, label, chip, icon };
}

/**
 * Build the complete ordered list of toolbox groups for the current set of installed plugins:
 * 1. Core 9 groups (always present)
 * 2. Built-in plugin standard categories (only those referenced by at least one plugin)
 * 3. Custom plugin categories (deduplicated by ID, sorted alphabetically by label)
 * 4. 'pack' („Aus Erweiterungen“) at the end
 */
export function buildToolboxGroups(
  plugins: readonly PluginCategoryMeta[],
  knownIcons?: Record<string, string>,
): ToolboxGroupInfo[] {
  const core = appGroups();
  const coreIds = new Set<string>(core.map((g) => g.id));
  const extraBuiltin = pluginCategoryGroups();
  const extraIds = new Set<string>(extraBuiltin.map((g) => g.id));
  const usedExtra = new Set<string>();
  const custom = new Map<string, ToolboxGroupInfo>();

  for (const p of plugins) {
    const g = resolvePluginCategory(p, knownIcons);
    if (!g || coreIds.has(g.id)) continue;
    if (extraIds.has(g.id)) {
      usedExtra.add(g.id);
      continue;
    }
    const existing = custom.get(g.id);
    if (!existing) {
      custom.set(g.id, g);
    } else {
      // Upgrade fallback label/icon if a later plugin in the same custom category provides explicit metadata
      const fallback = formatCustomCategoryId(g.id);
      if (existing.label === fallback && g.label !== fallback) existing.label = g.label;
      if (existing.chip === fallback && g.chip !== fallback) existing.chip = g.chip;
      if (existing.icon === 'packs' && g.icon !== 'packs') existing.icon = g.icon;
    }
  }

  const customSorted = [...custom.values()].sort((a, b) => a.label.localeCompare(b.label));
  return [
    ...core,
    ...extraBuiltin.filter((g) => usedExtra.has(g.id)),
    ...customSorted,
    { id: 'pack', label: t('Aus Erweiterungen'), chip: t('Erweiterungen'), icon: 'packs' },
  ];
}

/**
 * Alle Kacheln. Der Parameter heißt absichtlich t: mit der echten Übersetzung ergibt das die Kacheln in der
 * Sprache der Oberfläche, mit der Identität die deutschen Quelltexte (für die Suche in beiden Sprachen);
 * npm run i18n:check findet die Texte so wie sonst auch.
 */
const coreRows = (t: (s: string) => string): AppInfo[] => [
  { id: 'lidhinge', group: 'box', name: t('Deckelscharnier'), desc: t('Scharnier zwischen Rückwand und Deckel einer Box: Knöchel, Schlitze und Stiftlöcher.'), keys: t('Scharnier Deckel Klappe Box Gelenk|Suchwörter') },
  { id: 'multilayer', group: 'model3d', name: t('Mehrlagenarbeit'), desc: t('Aus ausgewählten Formen oder Gruppen eine frei gestaltete, in der 3D-Ansicht gestapelte Arbeit machen.'), keys: t('Schichten Platten Stapeln Holz Relief Shadowbox 3D mehrlagig|Suchwörter'), since: '2.6.0' },
  { id: 'sketch', group: 'cad', name: t('Neue Skizze'), desc: t('Linien, Kreise und Bögen mit Beziehungen und Bemaßungen zeichnen; Maße bleiben änderbar, auch über Projekt-Parameter.'), keys: t('Skizze CAD Bemaßung Beziehung Constraint parametrisch tangential parallel senkrecht Maß Solver|Suchwörter'), since: '2.1.0' },
  { id: 'sketchconv', group: 'cad', name: t('In Skizze umwandeln'), desc: t('Gewählte Formen in eine Skizze umwandeln, damit Beziehungen und Maße darauf gesetzt werden können.'), keys: t('Skizze umwandeln CAD Bemaßung Beziehung parametrisch|Suchwörter'), since: '2.1.0' },
  { id: 'tool:joint', group: 'join', name: t('Verbindungen'), desc: t('Fingerzinken, Zapfen, Überblattung, Schnapp-, Haken-, Keil- oder T-Slot-Verbindung auf Kanten, Fingerzinken und Zapfen auch an Kurven.'), keys: t('Zinken Zapfen Schlitz Überblattung T-Slot Keil Holzverbindung|Suchwörter') },
  { id: 'tool:shaper', group: 'cad', name: t('Shaper'), desc: t('Freihand-Geste: Grundform erkennen, Formen umfahren zum Vereinen, kreuzende Linie zum Abziehen.'), keys: t('Shaper Geste Grundform erkennen Vereinen Abziehen Freihand|Suchwörter'), since: '2.9.0' },
  { id: 'hinge', group: 'join', name: t('Biegeschnitte'), desc: t('Schnittmuster, mit dem sich eine Platte biegen lässt (Living Hinge).'), keys: t('Living Hinge Biegen flexibel Muster Gelenk|Suchwörter') },
  { id: 'slots', group: 'join', name: t('Schlitze anpassen'), desc: t('Schlitze und Aussparungen auf die tatsächliche Materialdicke bringen, auch in importierten Dateien.'), keys: t('Schlitze Materialdicke Passung Nut Aussparung|Suchwörter'), since: '1.5.0' },
  { id: 'patternfill', group: 'arrange', name: t('Muster füllen'), desc: t('Gewählte Form mit einem nahtlosen Muster aus eigenen Vektoren oder aus der Bibliothek füllen, zum Verzieren von Flächen.'), keys: t('Muster Füllmuster nahtlos Kachel Rapport Ornament verzieren Hintergrund Textur Waben Pattern Seamless|Suchwörter'), since: '2.9.0' },
  { id: 'gridarray', group: 'arrange', name: t('Rasterarray'), desc: t('Auswahl in Spalten und Zeilen kopieren.'), keys: t('Raster Kopien vervielfältigen Reihe Matrix Array|Suchwörter') },
  { id: 'circarray', group: 'arrange', name: t('Kreisarray'), desc: t('Auswahl im Kreis um einen Mittelpunkt kopieren.'), keys: t('Kreis rund Kopien vervielfältigen Array polar|Suchwörter') },
  { id: 'nest', group: 'arrange', name: t('Verschachteln'), desc: t('Teile mit ihren echten Konturen platzsparend auf Bett, Material oder Reststück legen.'), keys: t('Nesting Verschachteln Platz sparen anordnen Reststück|Suchwörter') },
  { id: 'workpiece', group: 'arrange', name: t('Auf Werkstücke übertragen'), desc: t('Gleiche Werkstücke im Kamerabild finden und das Design passend auf jedes legen.'), keys: t('Kamera Werkstück Serie erkennen ausrichten|Suchwörter'), since: '1.5.0' },
  { id: 'warp', group: 'arrange', name: t('Verformen'), desc: t('Formen, Text und Bilder biegen, wölben oder perspektivisch verzerren.'), keys: t('Verzerren biegen Bogen Perspektive Wölbung|Suchwörter'), since: '1.5.0' },
  { id: 'qr', group: 'text', name: t('QR-Code'), desc: t('QR-Code, WLAN-Zugang oder Visitenkarte als Vektor.'), keys: t('QR Code 2D WLAN vCard Visitenkarte Link|Suchwörter') },
  { id: 'barcode', group: 'text', name: t('Strichcode'), desc: t('1D-Barcode als Vektor: Code 128, EAN-13, EAN-8, UPC-A, Code 39 oder ITF, auch mit Seriennummer.'), keys: t('Barcode Strichcode EAN UPC Code 128 Code 39 ITF Artikelnummer Seriennummer|Suchwörter'), since: '1.10.0' },
  { id: 'fonts', group: 'text', name: t('Schriften'), desc: t('Schriften von Google Fonts mit Vorschau suchen und laden, eigene TTF/OTF-Dateien und Favoriten verwalten.'), keys: t('Schrift Font Google Fonts Schriftart installieren TTF OTF Favoriten|Suchwörter'), since: '1.13.0' },
  { id: 'vartext', group: 'text', name: t('Variabler Text'), desc: t('Seriennummern, Datum oder Spalten aus einer CSV-Datei in Text einsetzen.'), keys: t('Seriennummer Zähler Datum CSV Platzhalter|Suchwörter') },
  { id: 'series', group: 'text', name: t('Serie aus Tabelle'), desc: t('Aus einer Tabelle viele Varianten eines Projekts erzeugen, z. B. Namensschilder.'), keys: t('Serie Tabelle CSV Namensschilder Stapel|Suchwörter') },
  { id: 'newtemplate', group: 'text', name: t('Neu aus Vorlage'), desc: t('Projekt aus einer eigenen, mitgelieferten oder Erweiterungs-Vorlage anlegen.'), keys: t('Vorlage Template Muster neu|Suchwörter') },
  { id: 'filltemplate', group: 'text', name: t('Vorlage ausfüllen'), desc: t('Die Parameter des aktuellen Projekts mit Vorschau ändern.'), keys: t('Vorlage Parameter ausfüllen Formular|Suchwörter') },
  { id: 'trace', group: 'image', name: t('Nachzeichnen'), desc: t('Bild in Vektoren umwandeln, als Umrisse oder Mittellinien.'), keys: t('Vektorisieren Trace Umriss Mittellinie Bild|Suchwörter') },
  { id: 'bgremove', group: 'image', name: t('Hintergrund entfernen'), desc: t('Hintergrund eines Bildes transparent machen, ohne Cloud-Dienst.'), keys: t('Freistellen Hintergrund transparent ausschneiden|Suchwörter'), since: '1.5.0' },
  { id: 'adjust', group: 'image', name: t('Bild anpassen'), desc: t('Helligkeit, Kontrast, Gamma und Rasterung eines Bildes einstellen.'), keys: t('Helligkeit Kontrast Gamma Graustufen Dithering|Suchwörter') },
  { id: 'materialtest', group: 'laser', name: t('Materialtest'), desc: t('Testraster mit gestuften Werten für Leistung und Geschwindigkeit lasern.'), keys: t('Test Leistung Geschwindigkeit Raster Material|Suchwörter') },
  { id: 'testphoto', group: 'laser', name: t('Materialtest auswerten'), desc: t('Foto des gelaserten Tests laden, beste Zelle anklicken, Werte übernehmen.'), keys: t('Foto Kamera Auswertung Material Test|Suchwörter'), since: '1.5.0' },
  { id: 'focustest', group: 'laser', name: t('Fokustest'), desc: t('Rampe auf schrägem Material oder Linienreihe mit Z-Versatz lasern und die schärfste Stelle anklicken.'), keys: t('Fokus Brennpunkt Brennweite Abstand Höhe Schärfe Rampe Z-Achse einstellen|Suchwörter'), since: '1.12.0' },
  { id: 'jigfill', group: 'arrange', name: t('Auf Jig-Fächer legen'), desc: t('Design in jedes Fach eines Jigs kopieren, auf Wunsch mit Seriennummer oder CSV-Zeile je Fach.'), keys: t('Jig Fächer verteilen Serie Seriennummer Namen CSV Schlüsselanhänger kopieren|Suchwörter'), since: '1.17.0' },
  { id: 'printcut', group: 'laser', name: t('Print and Cut'), desc: t('Gedrucktes Blatt an Passermarken mit Laserpunkt oder Kamera einmessen und passgenau ausschneiden.'), keys: t('Print Cut Drucken Ausschneiden Passermarken Registrierung Aufkleber Sticker Etikett ausrichten|Suchwörter'), since: '1.17.0' },
  { id: 'calibrate', group: 'laser', name: t('Passung kalibrieren'), desc: t('Testteile lasern, nachmessen und Schnittfuge und Steckspiel übernehmen.'), keys: t('Kerf Fuge Schnittbreite Passung Spiel kalibrieren|Suchwörter') },
  { id: 'axiscal', group: 'laser', name: t('Achsen kalibrieren'), desc: t('Messmuster lasern, Abstände nachmessen und Schritte je mm korrigieren; die Diagonalen zeigen, ob X und Y rechtwinklig sind.'), keys: t('Achse Schritte steps mm Maßgenauigkeit Maßhaltigkeit kalibrieren Rechtwinkligkeit Diagonale Portal Riemen|Suchwörter'), since: '2.9.26' },
  { id: 'check', group: 'laser', name: t('Konstruktion prüfen'), desc: t('Doppelte Linien, offene Umrisse, schmale Stege, Passungen, Steckbarkeit und Arbeitsbereich prüfen.'), keys: t('Prüfen Fehler doppelt offen Steg Kontrolle|Suchwörter') },
  { id: 'setup', group: 'laser', name: t('Laser einrichten'), desc: t('Schritt für Schritt von der Verbindung bis zum ersten Testauftrag.'), keys: t('Einrichten Assistent Verbinden erste Schritte Gerät|Suchwörter') },
  { id: 'rotary', group: 'laser', name: t('Drehachse'), desc: t('Rotary einstellen: Walzen oder Futter, Anschluss, Durchmesser, Testdrehung.'), keys: t('Rotary Drehachse Walze Futter Becher Glas zylindrisch|Suchwörter') },
];

/** Core tiles plus the tiles of all registered generators (Generator.tile), each placed in its group */
function rows(t: (s: string) => string): AppInfo[] {
  const out = coreRows(t);
  for (const g of GENERATORS) {
    if (!g.tile) continue;
    const { name, desc, keys } = g.tile.text(t);
    const row: AppInfo = { id: g.id, group: g.tile.group as AppGroup, name, desc, keys, ...(g.tile.since ? { since: g.tile.since } : {}) };
    let at = g.tile.before ? out.findIndex((a) => a.id === g.tile!.before) : -1;
    if (at < 0) {
      // End of its group; a group without core tiles goes ahead of the first tile of a later group
      const last = out.map((a) => a.group).lastIndexOf(row.group);
      const order = appGroups().map((x) => x.id);
      const later = out.findIndex((a) => order.indexOf(a.group) > order.indexOf(row.group));
      at = last >= 0 ? last + 1 : later >= 0 ? later : out.length;
    }
    out.splice(at, 0, row);
  }
  return out;
}

/** Alle Kacheln in der Sprache der Oberfläche */
export const appList = (): AppInfo[] => rows(t);

/** Deutsche Quelltexte (mit Kontext nach „|“) */
const source = rows((s) => s);

/** Deutscher Quelltext ohne Kontext; dazu die englische Fassung, damit beide Sprachen gefunden werden */
const both = (s: string) => {
  const de = s.split('|')[0];
  const tr = (en as Record<string, string>)[s];
  return tr ? `${de} ${tr}` : de;
};

/** Kleinbuchstaben ohne Akzente: „Schlüssel“ → „schlussel“, „ß“ → „ss“ */
export const fold = (s: string) =>
  s
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');

const haystacks = new Map<string, string>();
function haystack(id: string): string {
  let s = haystacks.get(id);
  if (s === undefined) {
    const src = source.find((x) => x.id === id);
    s = src ? fold([both(src.name), both(src.desc), both(src.keys)].join(' ')) : '';
    haystacks.set(id, s);
  }
  return s;
}

/** Kacheln, die zur Suche passen: jedes Wort muss in Name, Erklärung oder Suchwörtern (Deutsch oder Englisch) vorkommen.
 *  Treffer im Namen zuerst. */
export function searchApps(list: AppInfo[], query: string): AppInfo[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return list;
  const hits = list.filter((a) => words.every((w) => haystack(a.id).includes(w)));
  const inName = (a: AppInfo) => words.some((w) => fold(a.name).includes(w));
  return [...hits.filter(inName), ...hits.filter((a) => !inName(a))];
}

/** Haupt- und Nebenversion als vergleichbare Zahl: „1.7.0-beta“ → 1007 */
function minorOf(v: string): number | null {
  const m = /^(\d+)\.(\d+)/.exec(v);
  return m ? Number(m[1]) * 1000 + Number(m[2]) : null;
}

/** Wie viele Nebenversionen ein Werkzeug als „NEU“ gilt (die aktuelle und die zwei davor) */
export const NEW_FOR = 3;

/** Ist ein Werkzeug mit dieser Einführungsversion in der laufenden Version noch neu? */
export function isNewIn(since: string | undefined, appVersion: string): boolean {
  if (!since) return false;
  const s = minorOf(since);
  const a = minorOf(appVersion);
  if (s === null || a === null || s > a) return false;
  return Math.floor(s / 1000) === Math.floor(a / 1000) && a - s < NEW_FOR;
}

/** Zuletzt benutzt: Kennung nach vorne, ohne Doppelte, höchstens max Einträge */
export function pushRecent(list: string[], id: string, max = 6): string[] {
  return [id, ...list.filter((x) => x !== id)].slice(0, max);
}
