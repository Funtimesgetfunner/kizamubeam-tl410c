// Dateien öffnen/speichern: in Tauri über native Dialoge, im Browser per Download/Dateiauswahl.
import type { Editor } from './editor';
import { parseMeshFile } from './model3d/mesh';
import { addMesh } from './model3d/store';
import { askModelKind, openGenDialog } from './generators/dialog';
import { getGenerator } from './generators/index';
import { cutsThrough, IDENT, Layer, Mat, mul, Obj, pageName, TextShape, visibleLeaves, PALETTE, type ImageShape } from './model';
import { boundsOf, subsToD, shapeSubs, textLayout, textOutline } from './geom';
import { assetImage, assetRgba, assetUrl, flipImageV, hashId, maskImageData, imageRasterGeometry, outputGrid, processedPng, processImage, processImageAsync, readDpi, registerAsset } from './images';
import { DEFAULT_IMAGE_MAX_PIXELS, rasterizeImage, resolveImageRasterGeometry } from './imageRaster';
import { convertLbrn, cutOrderGroupOverride, finishLbrnTexts, isLbrn, LbrnResult, loadCutOrderApply, TextMeasure } from './lbrn';
import { emboldenOffset, loadedFont, loadFont, textGlyphRuns, textToSubs } from './fonts';
import { importDxf, importSvg, ImportResult, ImportParseOptions, PathBuilder, transformSubs } from './importers';
import { buildDxf, dpiScale, ExportItem, ExportOp, LayerInfo, limitImageDpi } from './vecexport';
import { FallbackResolver, importPdfPages, isPdf } from './pdfimport';
import { importRuida, isRuidaFile } from './ruida';
import { importTopWisdomOut, isTopWisdomOut } from './topwisdomOut';
import { importRld, isRld } from './rld';
import { applyDocJobSettings, device } from './laser';
import { dirOf, resolveStartDir } from './fileDirs';
import { t, tn } from './i18n';
import { keepProjectPath, tabNameFromPath, type ProjectTab } from './editor/tabs';
import { installNativeFileDrop, installDomFileDrop, dispatchNativeFiles } from './nativeFileDrop';

const isTauri = () => '__TAURI_INTERNALS__' in window;

/** Textdatei speichern; false, wenn der Dialog abgebrochen wurde */
export async function saveText(name: string, filterName: string, ext: string, mime: string, contents: string): Promise<boolean> {
  return (await saveTextAs(name, filterName, ext, mime, contents)) !== null;
}

/** Textdatei speichern; liefert den gewählten Pfad (im Browser den Dateinamen) oder null bei Abbruch */
async function saveTextAs(name: string, filterName: string, ext: string, mime: string, contents: string, directory?: string | null): Promise<string | null> {
  if (isTauri()) {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<string | null>('save_text_file', { defaultName: name, filterName, extensions: [ext], contents, directory: directory ?? null });
  }
  const url = URL.createObjectURL(new Blob([contents], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return name;
}

/** Textdatei wählen und lesen; liefert [Dateiname, Inhalt] oder null */
export async function openText(filterName: string, extensions: string[]): Promise<[string, string] | null> {
  if (isTauri()) {
    const { invoke } = await import('@tauri-apps/api/core');
    const res = await invoke<[string, string] | null>('open_text_file', { filterName, extensions, directory: null });
    return res ? [res[0].split(/[\\/]/).pop() ?? res[0], res[1]] : null;
  }
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = extensions.map((e) => '.' + e).join(',');
    input.onchange = async () => {
      const f = input.files?.[0];
      resolve(f ? [f.name, await f.text()] : null);
    };
    input.click();
  });
}

/** Projekt des aktiven Tabs speichern; stille Wiederholung ohne Dialog, wenn der Pfad bekannt ist (nur Desktop-App) */
/** Liefert true, wenn gespeichert wurde (false: Speichern-Dialog abgebrochen). */
export async function saveProject(ed: Editor, saveAs = false): Promise<boolean> {
  const tab = ed.tab;
  const contents = ed.serialize({ cutSelected: device.cutSelected, jobOrigin: device.jobOrigin });
  const saved = ed.tabKey();
  if (isTauri() && tab.path && !saveAs) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('write_text_file', { path: tab.path, contents });
    } catch {
      // Still fehlgeschlagen (z. B. Datei gelöscht): normal weiter mit Dialog
      return saveProjectDialog(ed, tab, contents, saved);
    }
    // Während des Schreibens kann ein anderer Tab aktiv geworden sein
    tab.saved = saved;
    if (tab === ed.tab) ed.updateChanged();
    else tab.changed = false;
    ed.hint = t('Gespeichert: {name}', { name: tab.name ?? t('projekt') });
    ed.emit('tool');
    ed.onTabsChange?.();
    ed.scheduleSave();
    return true;
  }
  return saveProjectDialog(ed, tab, contents, saved);
}

/** Projekt über den Speichern-Dialog (bzw. Download) sichern; der Tab übernimmt Dateiname und Pfad */
async function saveProjectDialog(ed: Editor, tab: ProjectTab, contents: string, saved: string): Promise<boolean> {
  const startDir = resolveStartDir(loadAlwaysDefaultDirs(), loadDefaultSaveDir(), sessionSaveDir);
  const path = await saveTextAs(`${tab.name ?? t('projekt')}.kzb`, t('KizamuBeam-Projekt'), 'kzb', 'application/json', contents, startDir);
  if (path === null) return false;
  tab.name = tabNameFromPath(path);
  // Im Browser ist der „Pfad“ nur der Download-Name: kein stilles Speichern möglich
  tab.path = '__TAURI_INTERNALS__' in window ? path : null;
  if (tab.path) sessionSaveDir = dirOf(path) || null;
  tab.saved = saved;
  if (tab === ed.tab) ed.updateChanged();
  else tab.changed = false;
  ed.onTabsChange?.();
  ed.scheduleSave();
  return true;
}

/** Text mit der echten Schrift messen (für bearbeitbaren Text aus LightBurn-Projekten) */
async function measureText(t: TextShape): Promise<TextMeasure> {
  const lf = await loadFont(t.font, t.bold, t.italic);
  const f = lf.font;
  const hhea = (f.tables as { hhea?: { ascender: number; descender: number; lineGap: number } }).hhea;
  const units = hhea ? hhea.ascender - hhea.descender + hhea.lineGap : f.ascender - f.descender;
  return { subs: textToSubs(t, f), lineHeight: (units / f.unitsPerEm) * t.size, fallback: lf.fallback };
}

/** Aus LightBurn-Projekt (.lbrn2) ein KizamuBeam-Projekt (JSON) machen; Hinweise für die Statusleiste */
async function lbrnProjectJson(ed: Editor, text: string): Promise<{ json: string; notes: string[]; cutOrder: LbrnResult['cutOrder'] }> {
  const bed = { ...ed.doc.bed };
  const r = await convertLbrn(text, { bedH: bed.h, assetId: hashId, flipImage: flipImageV, maskImage: maskImageData });
  await finishLbrnTexts(r, measureText);
  if (r.notes.length) for (const o of r.objs) o.importNote = r.notes.join(' ');
  const doc: Record<string, unknown> = { version: 2, bed, pages: [{ name: pageName(0), objs: r.objs }], page: 0, layers: r.layers, assets: r.assets };
  if (r.projectNotes) doc.notes = { process: r.projectNotes };
  if (r.vt) doc.vt = r.vt;
  return { json: JSON.stringify(doc), notes: r.notes, cutOrder: r.cutOrder };
}

/** Projekt-Endungen beider Öffnen-Dialoge (nativ und intern), ohne Punkt, kleingeschrieben verglichen */
export const PROJECT_EXTENSIONS = ['kzb', 'kzt', 'lwk', 'json', 'lbrn2', 'lbrn'];
const isLbrnName = (name: string) => /\.lbrn2?$/i.test(name);

/** Prüfen, ob ein Dateiname als Projektdatei in Frage kommt (Endung, ohne Beachtung der Großschreibung) */
export const isProjectName = (name: string): boolean => {
  const i = name.lastIndexOf('.');
  if (i < 0) return false;
  return PROJECT_EXTENSIONS.includes(name.slice(i + 1).toLowerCase());
};

/** Sitzungs-Gedächtnis (flüchtig, pro Fenster): gewinnt gegen die Einstellungs-Defaults, bis der Opt-in greift */
let sessionOpenDir: string | null = null;
let sessionSaveDir: string | null = null;

const DEF_OPEN_KEY = 'kizamubeam.defaultOpenDir';
const DEF_SAVE_KEY = 'kizamubeam.defaultSaveDir';
const ALWAYS_KEY = 'kizamubeam.alwaysDefaultDirs';
const getSetting = (key: string): string => {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
};
const setSetting = (key: string, value: string) => {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* Speicher voll oder privat: Einstellung gilt nur für diese Sitzung */
  }
};
/** Persistente Standardordner aus den Einstellungen ('' = keiner) */
export const loadDefaultOpenDir = (): string => getSetting(DEF_OPEN_KEY);
export const saveDefaultOpenDir = (v: string) => setSetting(DEF_OPEN_KEY, v);
export const loadDefaultSaveDir = (): string => getSetting(DEF_SAVE_KEY);
export const saveDefaultSaveDir = (v: string) => setSetting(DEF_SAVE_KEY, v);
export const loadAlwaysDefaultDirs = (): boolean => {
  try {
    return localStorage.getItem(ALWAYS_KEY) === '1';
  } catch {
    return false;
  }
};
export const saveAlwaysDefaultDirs = (v: boolean) => setSetting(ALWAYS_KEY, v ? '1' : '');

/** Aktueller Startordner für beide Öffnen-Dialoge (Sitzung schlägt Default, Opt-in erzwingt Default) */
export const openStartDir = (): string | null =>
  resolveStartDir(loadAlwaysDefaultDirs(), loadDefaultOpenDir(), sessionOpenDir);

/** Sitzungsordner nach erfolgreichem Öffnen merken (nur vom bestätigten Öffnen aufrufen) */
export const noteOpenedDir = (fullPath: string) => {
  sessionOpenDir = dirOf(fullPath) || null;
};

/**
 * Projekttext ins Editor-Modell übernehmen: leerer Tab oder neuer Tab, LightBurn wird
 * übersetzt. Wirft bei ungültigen Daten (der Aufrufer entscheidet, wie der Fehler gezeigt wird).
 */
export async function applyProjectText(ed: Editor, text: string, name: string, fullPath: string | null = null): Promise<void> {
  if (isLbrnName(name) || isLbrn(text)) {
    const { json, notes, cutOrder } = await lbrnProjectJson(ed, text);
    ed.openInTab(json, tabNameFromPath(name), null);
    // Erst als KizamuBeam-Projekt gespeichert gilt die Datei als gesichert
    ed.tab.saved = '';
    ed.updateChanged();
    // CutOrder (#153-Nr.3): Datei-Vorgabe als Job-Override übernehmen (Opt-out), Hinweis mit Rückgängig-Weg
    const extra: string[] = [];
    if (cutOrder && loadCutOrderApply()) {
      const g = cutOrderGroupOverride(cutOrder);
      // Nur mit Gruppen-Info anfassen — sonst bliebe ein manueller Override auf der Strecke
      if (g !== null) void import('./laser').then((m) => m.applyImportedCutOrder(cutOrder));
      extra.push(
        g === null
          ? t('CutOrder aus der Datei gelesen — Ebenen-Reihenfolge gilt ohnehin.')
          : g
            ? t('CutOrder übernommen: „Gruppen zusammenhalten“ an — gilt nur für diesen Job („Zurück zum Preset“ im Laser-Panel macht es rückgängig).')
            : t('CutOrder übernommen: „Gruppen zusammenhalten“ aus — gilt nur für diesen Job („Zurück zum Preset“ im Laser-Panel macht es rückgängig).'),
      );
    }
    ed.hint = [t('LightBurn-Projekt geöffnet.'), ...notes, ...extra].join(' ');
    ed.emit('tool');
    return;
  }
  ed.openInTab(text, tabNameFromPath(name), keepProjectPath(name, fullPath));
  // Dateiwerte für Nur-Auswahl/Ursprung aufs Gerät (fehlen sie, bleibt das Gerät)
  applyDocJobSettings(ed);
  // Fehlende Schriften von Google Fonts nachladen (mit Rückfrage)
  void import('./fontManager').then((m) => m.checkProjectFonts(ed));
}

/** Projektdatei in einem neuen Tab öffnen (oder im aktiven, wenn er leer ist); LightBurn-Projekte werden übersetzt */
export async function openProject(ed: Editor) {
  if (isTauri()) {
    const { invoke } = await import('@tauri-apps/api/core');
    const startDir = openStartDir();
    const res = await invoke<[string, string] | null>('open_text_file', { filterName: t('KizamuBeam- und LightBurn-Projekte'), extensions: PROJECT_EXTENSIONS, directory: startDir });
    if (res) {
      noteOpenedDir(res[0]);
      try {
        await applyProjectText(ed, res[1], res[0], res[0]);
      } catch (e) {
        alert(t('Datei konnte nicht geöffnet werden: {message}', { message: (e as Error).message }));
      }
    }
    return;
  }
  const input = document.getElementById('fileinput') as HTMLInputElement;
  input.onchange = async () => {
    const f = input.files?.[0];
    input.value = '';
    if (!f) return;
    try {
      await applyProjectText(ed, await f.text(), f.name);
    } catch (e) {
      alert(t('Datei konnte nicht geöffnet werden: {message}', { message: (e as Error).message }));
    }
  };
  input.click();
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---------- Nondestructive edits in visual exports (SVG, PDF, AI) ----------

/** True only when a stored edit changes the visible pixels; no-op edits keep the legacy path. */
export function imageEditAffectsAppearance(s: Readonly<ImageShape>): boolean {
  const e = s.edit;
  if (!e) return false;
  if (e.cornerRadii?.some((r) => r > 0)) return true;
  const c = e.crop;
  if (c && (![c.left, c.top, c.right, c.bottom].every(Number.isFinite)
    || Math.abs(c.left) > 1e-9 || Math.abs(c.top) > 1e-9
    || Math.abs(c.right - 1) > 1e-9 || Math.abs(c.bottom - 1) > 1e-9)) return true;
  const p = e.perspective;
  if (!p) return false;
  const original = [{ x: 0, y: 0 }, { x: s.w, y: 0 }, { x: s.w, y: s.h }, { x: 0, y: s.h }];
  return p.length !== original.length || p.some((q, i) => !Number.isFinite(q.x) || !Number.isFinite(q.y)
    || Math.abs(q.x - original[i].x) > 1e-9 || Math.abs(q.y - original[i].y) > 1e-9);
}

export interface ExportBakeSource {
  readonly rgba: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
}

export interface BakedExportImage {
  readonly rgba: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly bounds: { x: number; y: number; width: number; height: number };
  /** image pixel space -> world, so Obj.m still applies */
  readonly im: Mat;
  readonly capped: boolean;
}

/** Output grid at (roughly) source pixel density over the visible local-mm bounds. */
export function exportBakeGrid(sw: number, sh: number, s: Readonly<ImageShape>,
  bounds: { width: number; height: number }, maxPixels = DEFAULT_IMAGE_MAX_PIXELS) {
  let width = Math.max(1, Math.round(sw * bounds.width / s.w));
  let height = Math.max(1, Math.round(sh * bounds.height / s.h));
  const capped = width * height > maxPixels;
  if (capped) {
    const f = Math.sqrt(maxPixels / (width * height));
    width = Math.max(1, Math.floor(width * f));
    height = Math.max(1, Math.floor(height * f));
  }
  return { width, height, capped };
}

/** Composite sampled pixels over white: polygon exterior becomes white, transparent interior too. */
function composeExportWhite(rgba: Uint8ClampedArray, coverage: Uint8Array, width: number, height: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    if (!coverage[i]) {
      out[p] = 255; out[p + 1] = 255; out[p + 2] = 255; out[p + 3] = 255;
      continue;
    }
    const a = rgba[p + 3] / 255;
    out[p] = rgba[p] * a + 255 * (1 - a);
    out[p + 1] = rgba[p + 1] * a + 255 * (1 - a);
    out[p + 2] = rgba[p + 2] * a + 255 * (1 - a);
    out[p + 3] = 255;
  }
  return out;
}

/** Bake crop/perspective/rounding into an opaque local-mm raster; null when source or geometry is unavailable. */
export function bakeEditedImage(source: ExportBakeSource, s: Readonly<ImageShape>, m: Mat,
  maxPixels = DEFAULT_IMAGE_MAX_PIXELS): BakedExportImage | null {
  if (!imageEditAffectsAppearance(s)) return null;
  const geom = resolveImageRasterGeometry(s);
  if (!geom.ok) return null;
  const { width, height, capped } = exportBakeGrid(source.width, source.height, s, geom.bounds, maxPixels);
  const sampled = rasterizeImage(source, s, { width, height, maxPixels, world: m });
  if (!sampled.ok) return null;
  const im: Mat = mul(m, [sampled.bounds.width / width, 0, 0, sampled.bounds.height / height, sampled.bounds.x, sampled.bounds.y]);
  return {
    rgba: composeExportWhite(sampled.rgba, sampled.coverage, width, height),
    width, height, bounds: sampled.bounds, im, capped,
  };
}

/** PNG data URL for an opaque baked raster; an affine <image> cannot express perspective or rounding. */
function bakedPngUrl(baked: BakedExportImage): string | null {
  const c = document.createElement('canvas');
  c.width = baked.width;
  c.height = baked.height;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const img = ctx.createImageData(baked.width, baked.height);
  img.data.set(baked.rgba);
  ctx.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
}

function addRasterNotes(notes: Set<string>, capped: boolean) {
  if (capped) notes.add(t('Ein bearbeitetes Bild war für den Export zu groß und wurde mit reduzierter Auflösung gerastert.'));
  notes.add(t('Bearbeitete Bilder werden für den Export gerastert und sind im Export nicht mehr bearbeitbar.'));
}

/**
 * SVG der aktuellen Seite. preview: kleine Vorschau (z. B. für Vorlagen) nur um die Objekte herum, Linien
 * unabhängig von der Größe sichtbar, große Bilder als graue Fläche.
 */
export function buildSvg(ed: Editor, opts: { preview?: boolean; notes?: Set<string> } = {}): string {
  const style = svgStyle(ed);
  if (opts.preview) return objsPreviewSvg(ed.doc.objs, style);
  return svgDoc(ed.doc, style, opts.notes);
}

function svgDoc(input: { objs: Obj[]; bed: { w: number; h: number } }, style: LayerStyle, notes?: Set<string>): string {
  const { w, h } = input.bed;
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">\n` +
    objsSvgParts(input.objs, style, false, {}, notes).parts.join('\n') +
    `\n</svg>\n`
  );
}

type LayerStyle = (layer: number) => { show: boolean; fill: boolean };

function svgStyle(ed: Editor): LayerStyle {
  return (i: number) => {
    const L = ed.layer(i);
    return { show: L.show, fill: L.mode === 'fill' };
  };
}

/**
 * Kleine SVG-Vorschau nur um die Objekte herum (Vorlagen, Bibliothek). thumbs: verkleinerte Bilder nach
 * Asset-ID; große Bilder ohne verkleinerte Fassung erscheinen als graue Fläche.
 */
export function objsPreviewSvg(objs: Obj[], style: LayerStyle, thumbs: Record<string, string> = {}): string {
  const { parts, box } = objsSvgParts(objs, style, true, thumbs);
  if (!isFinite(box.x0)) return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>';
  const pad = Math.max(box.x1 - box.x0, box.y1 - box.y0) * 0.04 + 0.5;
  const vb = [box.x0 - pad, box.y0 - pad, box.x1 - box.x0 + 2 * pad, box.y1 - box.y0 + 2 * pad].map((v) => +v.toFixed(2));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb.join(' ')}">${parts.join('')}</svg>`;
}

function objsSvgParts(objs: Obj[], style: LayerStyle, preview: boolean, thumbs: Record<string, string> = {}, notes?: Set<string>) {
  const parts: string[] = [];
  const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  const sw = preview ? 'stroke-width="1" vector-effect="non-scaling-stroke"' : 'stroke-width="0.1"';
  for (const [o, m] of visibleLeaves(objs)) {
    const L = style(o.layer);
    if (!L.show) continue;
    if (preview) {
      // m enthält schon die Lage des Objekts
      const b = boundsOf([{ ...o, m: IDENT }], m);
      if (b) {
        box.x0 = Math.min(box.x0, b.x);
        box.y0 = Math.min(box.y0, b.y);
        box.x1 = Math.max(box.x1, b.x + b.w);
        box.y1 = Math.max(box.y1, b.y + b.h);
      }
    }
    const color = PALETTE[o.layer];
    const fill = L.fill ? color : 'none';
    if (o.shape.kind === 'image') {
      const s = o.shape;
      if (!preview && imageEditAffectsAppearance(s)) {
        const source = assetRgba(s.asset);
        const baked = source ? bakeEditedImage(source, s, m) : null;
        if (baked) {
          const url = bakedPngUrl(baked);
          if (url) {
            if (notes) addRasterNotes(notes, baked.capped);
            parts.push(`<image transform="matrix(${baked.im.join(' ')})" width="${baked.width}" height="${baked.height}" preserveAspectRatio="none" href="${url}"/>`);
            continue;
          }
        }
        if (notes) notes.add(t('Ein Bild ließ sich nicht einbetten.'));
      }
      const url = thumbs[s.asset] ?? assetUrl(s.asset);
      const tf = `transform="matrix(${m.join(' ')})" width="${s.w}" height="${s.h}"`;
      if (url && preview && url.length > 150_000) parts.push(`<rect ${tf} fill="#bbb"/>`);
      else if (url) parts.push(`<image ${tf} preserveAspectRatio="none" href="${url}"/>`);
      continue;
    }
    if (o.shape.kind === 'text') {
      const t = o.shape;
      const ol = textOutline(t);
      if (ol) {
        parts.push(`<path d="${subsToD(ol.subs, m)}" fill="${fill}" fill-rule="evenodd" stroke="${color}" ${sw}/>`);
        continue;
      }
      const lay = textLayout(t);
      const anchor = t.align === 'left' ? 'start' : t.align === 'center' ? 'middle' : 'end';
      const lines = lay.lines
        .map((ln) => `<tspan x="0" y="${(ln.y * lay.k).toFixed(3)}">${esc(ln.text)}</tspan>`)
        .join('');
      parts.push(
        `<text transform="matrix(${m.join(' ')})" font-family="${esc(t.font)}" font-size="${t.size}" ` +
          `font-weight="${t.bold ? 'bold' : 'normal'}" font-style="${t.italic ? 'italic' : 'normal'}" ` +
          `letter-spacing="${t.hSpace}" text-anchor="${anchor}" fill="${fill === 'none' ? 'none' : color}" ` +
          `stroke="${fill === 'none' ? color : 'none'}" ${sw}>${lines}</text>`,
      );
      continue;
    }
    parts.push(`<path d="${subsToD(shapeSubs(o.shape), m)}" fill="${fill}" fill-rule="evenodd" stroke="${color}" ${sw}/>`);
  }
  return { parts, box };
}

export async function buildSvgForExport(ed: Editor, notes?: Set<string>): Promise<string> {
  // Font preload and serialization bind to the same export input: snapshot the page first so a
  // page switch during the pending font load cannot export the other page as thin <text>.
  const input = { objs: ed.doc.objs, bed: { ...ed.doc.bed } };
  const fonts = [];
  for (const [o] of visibleLeaves(input.objs)) {
    const s = o.shape;
    if (s.kind === 'text' && ed.layer(o.layer).show && emboldenOffset(s.embolden, s.size)) {
      fonts.push(loadFont(s.font, s.bold, s.italic));
    }
  }
  await Promise.all(fonts);
  return svgDoc(input, svgStyle(ed), notes);
}

export async function exportSvg(ed: Editor) {
  const notes = new Set<string>();
  const svg = await buildSvgForExport(ed, notes);
  if (await saveText('export.svg', 'SVG', 'svg', 'image/svg+xml', svg) && notes.size) exportHint(ed, 'SVG', [...notes]);
}

// ---------- DXF, PDF, Illustrator ----------

/** Anzahl Farbkanäle einer JPEG-Datei (aus dem SOF-Block), 0 wenn unklar */
function jpegComponents(b: Uint8Array): number {
  let p = 2;
  while (p + 9 < b.length && b[p] === 0xff) {
    const mk = b[p + 1];
    const len = (b[p + 2] << 8) | b[p + 3];
    if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) return b[p + 9];
    p += 2 + len;
  }
  return 0;
}

const dataUrlBytes = (url: string) => {
  const bin = atob(url.slice(url.indexOf(',') + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

/** How exportItems collects the objects (PDF export options; DXF and the defaults keep the previous behaviour) */
export interface ExportItemOptions {
  /** embed = pixels, omit = left out, frame = outline of the image, none = placeholder without pixels (DXF counts them) */
  images: 'embed' | 'omit' | 'frame' | 'none';
  imageDpi: number;
  imageSource: 'original' | 'laser';
  realText: boolean;
  fills: 'layer' | 'outline';
  hiddenLayers: boolean;
  nonOutput: 'on' | 'off' | 'omit';
}
const ITEM_DEFAULTS: ExportItemOptions = { images: 'embed', imageDpi: 0, imageSource: 'original', realText: false, fills: 'layer', hiddenLayers: false, nonOutput: 'on' };

/** Operation of a layer for the colour option "by operation" and CutContour */
const layerOp = (L: Layer): ExportOp => (L.mode === 'line' ? (cutsThrough(L) ? 'cut' : 'score') : 'engrave');

/** Pixels of a canvas-drawable image, reduced to maxDpi on the area im */
function canvasPixels(img: CanvasImageSource, pxW: number, pxH: number, maxDpi: number, im: Mat) {
  const f = dpiScale(im, pxW, pxH, maxDpi);
  const W = Math.max(1, Math.round(pxW * f)),
    H = Math.max(1, Math.round(pxH * f));
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, W, H);
  const px = ctx.getImageData(0, 0, W, H).data;
  const rgb = new Uint8Array(W * H * 3),
    alpha = new Uint8Array(W * H);
  for (let i = 0, j = 0; i < W * H; i++, j += 4) {
    rgb[i * 3] = px[j];
    rgb[i * 3 + 1] = px[j + 1];
    rgb[i * 3 + 2] = px[j + 2];
    alpha[i] = px[j + 3];
  }
  return { pxW: W, pxH: H, rgb, alpha };
}

/** The image as the laser burns it (dithered at the layer's line interval), as grey pixels 0 = burn … 255 = off */
async function laserImage(ed: Editor, s: ImageShape, m: Mat, layer: number): Promise<{ m: Mat; pxW: number; pxH: number; gray: Uint8Array } | null> {
  const L = ed.imgOutput(layer);
  const { cols, rows } = outputGrid(s, m, L.interval);
  if (s.edit !== undefined) {
    const v = processImage(s, L, cols, rows, m);
    const b = imageRasterGeometry(s).bounds;
    return v && { m: mul(m, [b.width, 0, 0, b.height, b.x, b.y]), pxW: cols, pxH: rows, gray: new Uint8Array(v) };
  }
  const v = await processImageAsync(s, L, cols, rows, m);
  return v && { m: mul(m, [s.w, 0, 0, s.h, 0, 0]), pxW: cols, pxH: rows, gray: new Uint8Array(v) };
}

/**
 * Sichtbare Objekte als Exportdaten: Konturen in Weltkoordinaten, Texte als Umrisse (auf Wunsch zusätzlich als
 * Glyphen für echten Text), Bilder mit Bildpunkten. notes sammelt, was nicht mitkommt.
 */
export async function exportItems(ed: Editor, objs: Obj[], withImages: boolean, notes: Set<string>, opts: Partial<ExportItemOptions> = {}): Promise<ExportItem[]> {
  const op: ExportItemOptions = { ...ITEM_DEFAULTS, ...opts };
  if (!withImages) op.images = 'none';
  const items: ExportItem[] = [];
  for (const [o, m] of visibleLeaves(objs)) {
    const L = ed.layer(o.layer);
    if (!L.show && !op.hiddenLayers) continue;
    if (!L.output && op.nonOutput === 'omit') continue;
    const fill = L.mode === 'fill' && op.fills === 'layer';
    const base = { layer: o.layer, op: layerOp(L) };
    if (o.shape.kind === 'image') {
      const s = o.shape;
      const im: Mat = mul(m, [s.w, 0, 0, s.h, 0, 0]);
      if (op.images === 'omit') continue;
      if (op.images === 'none') {
        items.push({ kind: 'image', m, ...base, pxW: 0, pxH: 0 });
        continue;
      }
      if (op.images === 'frame') {
        const q = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => ({ x: im[0] * u + im[2] * v + im[4], y: im[1] * u + im[3] * v + im[5] }));
        items.push({ kind: 'path', subs: [{ closed: true, nodes: q }], ...base, fill: false });
        continue;
      }
      if (op.imageSource === 'laser') {
        try {
          const r = await laserImage(ed, s, m, o.layer);
          if (r) {
            items.push(limitImageDpi({ kind: 'image', ...base, ...r }, op.imageDpi));
            continue;
          }
        } catch {
          /* unten vermerkt */
        }
        notes.add(t('Ein Bild ließ sich nicht einbetten.'));
        continue;
      }
      if (imageEditAffectsAppearance(s)) {
        const source = assetRgba(s.asset);
        const baked = source ? bakeEditedImage(source, s, m) : null;
        if (!baked) {
          notes.add(t('Ein Bild ließ sich nicht einbetten.'));
          continue;
        }
        addRasterNotes(notes, baked.capped);
        const rgb = new Uint8Array(baked.width * baked.height * 3);
        for (let i = 0, j = 0; i < rgb.length / 3; i++, j += 4) {
          rgb[i * 3] = baked.rgba[j];
          rgb[i * 3 + 1] = baked.rgba[j + 1];
          rgb[i * 3 + 2] = baked.rgba[j + 2];
        }
        items.push(limitImageDpi({ kind: 'image', m: baked.im, ...base, pxW: baked.width, pxH: baked.height, rgb }, op.imageDpi));
        continue;
      }
      const img = assetImage(s.asset);
      const url = assetUrl(s.asset);
      if (!img || !url) {
        notes.add(t('Ein Bild ließ sich nicht einbetten.'));
        continue;
      }
      const pxW = img.naturalWidth || img.width,
        pxH = img.naturalHeight || img.height;
      if (url.startsWith('data:image/jpeg')) {
        const jpeg = dataUrlBytes(url);
        if (jpegComponents(jpeg) === 3 && dpiScale(im, pxW, pxH, op.imageDpi) >= 1) {
          items.push({ kind: 'image', m: im, ...base, pxW, pxH, jpeg });
          continue;
        }
      }
      const px = canvasPixels(img, pxW, pxH, op.imageDpi, im);
      if (!px) continue;
      items.push({ kind: 'image', m: im, ...base, ...px });
      continue;
    }
    if (o.shape.kind === 'text') {
      const ts = o.shape;
      let ol = textOutline(ts);
      if (!ol || op.realText) {
        try {
          await loadFont(ts.font, ts.bold, ts.italic);
        } catch {
          /* unten vermerkt */
        }
        ol = textOutline(ts);
      }
      if (!ol) {
        notes.add(t('Ein Text konnte nicht in Umrisse umgewandelt werden (Schrift fehlt).'));
        continue;
      }
      const outline = transformSubs(ol.subs, m);
      const lf = op.realText ? loadedFont(ts.font, ts.bold, ts.italic) : null;
      if (lf) {
        const runs = lf.bytes && !lf.fallback ? textGlyphRuns(ts, lf.font) : null;
        if (runs) {
          const key = `${ts.font}|${ts.bold}|${ts.italic}`;
          const name = [ts.font, ts.bold ? 'Bold' : '', ts.italic ? 'Italic' : ''].filter(Boolean).join(' ');
          items.push({ kind: 'text', ...base, fill, font: { key, name, bytes: lf.bytes! }, runs: runs.map((r) => ({ ...r, m: mul(m, r.m) })), outline });
          continue;
        }
        if (ts.weld) notes.add(t('Geschweißter Text wurde als Umriss exportiert.'));
        else if (emboldenOffset(ts.embolden, ts.size)) notes.add(t('Text mit Konturverstärkung wurde als Umriss exportiert.'));
        else if (lf.fallback) notes.add(t('Text mit fehlender Schrift „{font}“ wurde als Umriss exportiert (Ersatzschrift).', { font: ts.font }));
        else notes.add(t('Text in „{font}“ wurde als Umriss exportiert (Schriftdatei nicht lesbar).', { font: ts.font }));
      }
      items.push({ kind: 'path', subs: outline, ...base, fill });
      continue;
    }
    items.push({ kind: 'path', subs: transformSubs(shapeSubs(o.shape), m), ...base, fill });
  }
  return items;
}

export const layerInfos = (ed: Editor): LayerInfo[] => Array.from({ length: PALETTE.length }, (_, i) => ({ index: i, name: ed.layer(i).name }));

export const exportName = (ed: Editor, ext: string) => {
  return `${ed.tab?.name || 'export'}.${ext}`;
};

/** DXF der aktuellen Seite (mm, Kurven als Splines); Bilder kann DXF nicht aufnehmen */
export async function buildDxfText(ed: Editor): Promise<{ text: string; notes: string[] }> {
  const notes = new Set<string>();
  const items = await exportItems(ed, ed.doc.objs, false, notes);
  const r = buildDxf(items, layerInfos(ed), ed.doc.bed.h);
  if (r.skippedImages) notes.add(tn('{n} Bild wurde nicht übernommen (DXF kann keine Bilder enthalten).', '{n} Bilder wurden nicht übernommen (DXF kann keine Bilder enthalten).', r.skippedImages));
  return { text: r.text, notes: [...notes] };
}

export async function exportDxf(ed: Editor) {
  const { text, notes } = await buildDxfText(ed);
  if (await saveText(exportName(ed, 'dxf'), 'DXF', 'dxf', 'image/vnd.dxf', text)) exportHint(ed, 'DXF', notes);
}

export function exportHint(ed: Editor, what: string, notes: string[]) {
  ed.hint = [t('{what} exportiert.', { what }), ...notes].join(' ');
  ed.emit('tool');
}

export function bytesToBase64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return btoa(s);
}

// ---------- Import ----------

const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'webp', 'tif', 'tiff'];
/** Was Importieren annimmt; .kza = Eintrag der Bibliothek */
export const MODEL_EXT = ['stl', 'obj'];
export const STEP_EXT = ['step', 'stp'];
export const IMPORT_EXT = ['svg', 'dxf', 'pdf', 'ai', 'lbrn2', 'lbrn', 'rd', 'rld', 'out', ...IMAGE_EXT, ...MODEL_EXT, ...STEP_EXT, 'kza'];
const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', bmp: 'image/bmp', gif: 'image/gif', webp: 'image/webp',
};

function bytesToDataUrl(bytes: Uint8Array, mime: string): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result as string);
    r.onerror = () => rej(r.error);
    r.readAsDataURL(new Blob([bytes as BlobPart], { type: mime }));
  });
}

type ParsedFile = { kind: 'vectors'; res: ImportResult } | { kind: 'pdf'; pages: ImportResult[] } | { kind: 'image'; dataUrl: string; dpi: number | null } | { kind: 'lbrn'; res: LbrnResult };

/**
 * Ersatz für Schriften, die eine PDF-Datei nicht eingebettet hat: erst die Familie selbst (Systemschrift oder
 * im Font-Manager geladen), sonst die Ersatzschrift der App.
 */
const pdfFontFallback: FallbackResolver = async (families, bold, italic) => {
  let lf: Awaited<ReturnType<typeof loadFont>> | null = null,
    name = families[0] ?? '';
  for (const f of families) {
    const r = await loadFont(f, bold, italic);
    if (!r.fallback) {
      lf = r;
      name = f;
      break;
    }
    lf ??= r;
  }
  if (!lf) return null;
  const font = lf.font;
  const upm = font.unitsPerEm || 1000;
  return {
    unitsPerEm: upm,
    name: lf.fallback ? (font.names.fontFamily?.en ?? 'Roboto') : name,
    substituted: lf.fallback,
    glyph(ch: string) {
      const g = font.charToGlyph(ch);
      if (!g || !g.index) return null;
      // getPath liefert y nach unten; zurück in Schrifteinheiten mit y nach oben
      const pb = new PathBuilder();
      for (const c of g.getPath(0, 0, upm).commands) {
        if (c.type === 'M') pb.moveTo({ x: c.x, y: -c.y });
        else if (c.type === 'L') pb.lineTo({ x: c.x, y: -c.y });
        else if (c.type === 'C') pb.curveTo({ x: c.x1, y: -c.y1 }, { x: c.x2, y: -c.y2 }, { x: c.x, y: -c.y });
        else if (c.type === 'Q') {
          const p0 = pb.pos;
          pb.curveTo({ x: p0.x + (2 / 3) * (c.x1 - p0.x), y: p0.y + (2 / 3) * (-c.y1 - p0.y) }, { x: c.x + (2 / 3) * (c.x1 - c.x), y: -c.y + (2 / 3) * (-c.y1 + c.y) }, { x: c.x, y: -c.y });
        } else if (c.type === 'Z') pb.close();
      }
      return { subs: pb.subs.filter((sp) => sp.nodes.length > 1), advance: g.advanceWidth ?? upm / 2 };
    },
  };
};

/** Dateiinhalt anhand von Endung bzw. Dateikopf lesen; Fehler werden geworfen */
async function parseFile(name: string, bytes: Uint8Array, bedH: () => number, bedW: () => number = () => device.bedW, reportSkipped = true, opts: ImportParseOptions = {}): Promise<ParsedFile> {
  const ext = (/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? '').toLowerCase();
  if (ext === 'rld' || isRld(bytes)) return { kind: 'lbrn', res: await importRld(bytes, { assetId: hashId }) };
  if (ext === 'rd' || (!ext && isRuidaFile(bytes))) {
    return { kind: 'lbrn', res: importRuida(bytes, bedW(), bedH(), device.ruidaOrigin ?? 'top-right') };
  }
  if (ext === 'out' || (!ext && isTopWisdomOut(bytes))) {
    return { kind: 'lbrn', res: importTopWisdomOut(bytes, bedW(), bedH()) };
  }
  const head = new TextDecoder().decode(bytes.slice(0, 512)).trimStart();
  if (ext === 'lbrn2' || ext === 'lbrn' || isLbrn(head)) {
    const res = await convertLbrn(new TextDecoder().decode(bytes), { bedH: bedH(), assetId: hashId, flipImage: flipImageV, maskImage: maskImageData });
    await finishLbrnTexts(res, measureText);
    return { kind: 'lbrn', res };
  }
  if (ext === 'pdf' || ext === 'ai' || isPdf(bytes)) {
    if (!isPdf(bytes))
      throw new Error(
        ext === 'ai'
          ? t('Diese Illustrator-Datei enthält keine PDF-Fassung (altes Format). Bitte in Illustrator mit „PDF-kompatible Datei erstellen“ speichern oder als PDF/SVG exportieren.')
          : t('Keine gültige PDF-Datei'),
      );
    return { kind: 'pdf', pages: await importPdfPages(bytes, { fallback: pdfFontFallback }) };
  }
  if (ext === 'svg' || head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg')))
    return { kind: 'vectors', res: importSvg(new TextDecoder().decode(bytes), { reportSkipped, svgDpi: opts.svgDpi }) };
  if (ext === 'dxf' || /^\s*0\s*\r?\n\s*SECTION/.test(head)) return { kind: 'vectors', res: importDxf(new TextDecoder().decode(bytes), { reportSkipped, dxfFallbackUnit: opts.dxfFallbackUnit }) };
  if (ext === 'tif' || ext === 'tiff' || isTiff(bytes)) return { kind: 'image', ...(await decodeTiff(bytes)) };
  const mime = MIME[ext] ?? sniffImage(bytes);
  if (!mime) throw new Error(t('Dateiformat wird nicht unterstützt (SVG, DXF, PDF, AI, RD, OUT, PNG, JPG, BMP, GIF, WebP, TIFF).'));
  return { kind: 'image', dataUrl: await bytesToDataUrl(bytes, mime), dpi: readDpi(bytes) };
}

/** Dateiinhalt anhand von Endung bzw. Dateikopf importieren; Fehler werden geworfen */
export async function importBytesOrThrow(ed: Editor, name: string, bytes: Uint8Array) {
  if (/\.(step|stp)$/i.test(name)) {
    const { importStepDialog } = await import('./import3d/dialog');
    await importStepDialog(ed, name, bytes);
    return;
  }
  if (/\.(stl|obj)$/i.test(name)) {
    await openModel(ed, name, bytes);
    return;
  }
  if (/\.kza$/i.test(name)) {
    const { insertAssetFile } = await import('./libraryPanel');
    await insertAssetFile(ed, new TextDecoder().decode(bytes));
    return;
  }
  const parseOpts: ImportParseOptions = { svgDpi: ed.svgDpi, dxfFallbackUnit: ed.dxfFallbackUnitMm, closeTolerance: ed.importCloseToleranceMm, importHiddenLayers: ed.importHiddenLayers };
  const f = await parseFile(name, bytes, () => ed.doc.bed.h, () => ed.doc.bed.w, ed.importSkippedNote ?? true, parseOpts);
  if (f.kind === 'vectors') await ed.importVectors(f.res, name);
  else if (f.kind === 'pdf') await ed.importPdfPages(f.pages, name);
  else if (f.kind === 'lbrn') ed.importLbrn(f.res, name);
  else await ed.importImage(f.dataUrl, f.dpi, name);
}

/** Datei zu Objekten machen, ohne sie einzufügen (für die Bibliothek); notes: Hinweise des Imports */
export async function fileObjs(ed: Editor, name: string, bytes: Uint8Array): Promise<{ objs: Obj[]; notes: string[] }> {
  const f = await parseFile(name, bytes, () => ed.doc.bed.h, () => ed.doc.bed.w, ed.importSkippedNote ?? true, { svgDpi: ed.svgDpi, dxfFallbackUnit: ed.dxfFallbackUnitMm, closeTolerance: ed.importCloseToleranceMm, importHiddenLayers: ed.importHiddenLayers });
  if (f.kind === 'image') return { objs: [await ed.imageObj(f.dataUrl, f.dpi, name)], notes: [] };
  if (f.kind === 'lbrn') {
    for (const [id, url] of Object.entries(f.res.assets)) registerAsset(id, url);
    return { objs: f.res.objs, notes: f.res.notes };
  }
  if (f.kind === 'pdf') {
    // Bibliothek: nur die erste Seite
    const res = f.pages[0];
    if (f.pages.length > 1) res.notes.push(t('Die Datei hat {n} Seiten; übernommen wurde Seite {page}.', { n: f.pages.length, page: 1 }));
    return { objs: await ed.vectorObjs(res, name), notes: res.notes };
  }
  return { objs: await ed.vectorObjs(f.res, name), notes: f.res.notes };
}

/** Dateiinhalt importieren, Fehler als Meldung */
export async function importBytes(ed: Editor, name: string, bytes: Uint8Array) {
  try {
    await importBytesOrThrow(ed, name, bytes);
  } catch (e) {
    alert(t('{name} konnte nicht importiert werden: {message}', { name, message: (e as Error).message }));
  }
}

const isTiff = (b: Uint8Array) => (b[0] === 0x49 && b[1] === 0x49 && b[2] === 42 && b[3] === 0) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 42);

/**
 * TIFF lesen (die Webansicht kann es meist nicht) und als PNG weitergeben, damit Projektdatei, Browser und
 * Desktop-App dasselbe Bild sehen. Bei mehrseitigen Dateien zählt die erste Seite. Auflösung aus XResolution.
 */
async function decodeTiff(bytes: Uint8Array): Promise<{ dataUrl: string; dpi: number | null }> {
  const UTIF = (await import('utif')).default;
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  let ifd;
  try {
    ifd = UTIF.decode(buf).find((d) => typeof d.t256 !== 'undefined');
    if (ifd) UTIF.decodeImage(buf, ifd);
  } catch {
    ifd = undefined;
  }
  if (!ifd || !ifd.width || !ifd.height) throw new Error(t('TIFF-Datei konnte nicht gelesen werden.'));
  const rgba = UTIF.toRGBA8(ifd);
  const c = document.createElement('canvas');
  c.width = ifd.width;
  c.height = ifd.height;
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(ifd.width, ifd.height);
  img.data.set(rgba.subarray(0, img.data.length));
  ctx.putImageData(img, 0, 0);
  // XResolution (282) je ResolutionUnit (296): 2 = Zoll (Standard), 3 = Zentimeter, 1 = ohne Einheit
  const first = (v: unknown) => (Array.isArray(v) ? Number(v[0]) : NaN);
  const res = first(ifd.t282);
  const unit = first(ifd.t296);
  const dpi = res > 0 && unit !== 1 ? (unit === 3 ? res * 2.54 : res) : null;
  return { dataUrl: c.toDataURL('image/png'), dpi };
}

function sniffImage(b: Uint8Array): string | null {
  if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  if (b[0] === 0x47 && b[1] === 0x49) return 'image/gif';
  if (b[8] === 0x57 && b[9] === 0x45) return 'image/webp';
  return null;
}

/** Bilddatei auswählen und als Data-URL lesen (TIFF wird zu PNG); null bei Abbruch, Fehler werden geworfen */
export async function pickImage(): Promise<{ name: string; dataUrl: string } | null> {
  const read = async (name: string, bytes: Uint8Array) => {
    const ext = (/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? '').toLowerCase();
    if (ext === 'tif' || ext === 'tiff' || isTiff(bytes)) return { name, dataUrl: (await decodeTiff(bytes)).dataUrl };
    const mime = MIME[ext] ?? sniffImage(bytes);
    if (!mime) throw new Error(t('Dateiformat wird nicht unterstützt (PNG, JPG, BMP, GIF, WebP, TIFF).'));
    return { name, dataUrl: await bytesToDataUrl(bytes, mime) };
  };
  if (isTauri()) {
    const { invoke } = await import('@tauri-apps/api/core');
    const path = await invoke<string | null>('pick_file', { filters: [[t('Bilder'), IMAGE_EXT]] });
    if (!path) return null;
    const buf = await invoke<ArrayBuffer>('read_file', { path });
    return read(path.split(/[\\/]/).pop() ?? path, new Uint8Array(buf));
  }
  return new Promise((res, rej) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = IMAGE_EXT.map((e) => '.' + e).join(',');
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return res(null);
      read(f.name, new Uint8Array(await f.arrayBuffer())).then(res, rej);
    };
    input.click();
  });
}

/** Datei > Importieren (Ctrl+I) */
export async function importFile(ed: Editor) {
  if (isTauri()) {
    const { invoke } = await import('@tauri-apps/api/core');
    const path = await invoke<string | null>('pick_file', {
      filters: [
        [t('Alle unterstützten Dateien'), IMPORT_EXT],
        [t('Bilder'), IMAGE_EXT],
        [t('Vektoren (SVG, DXF, PDF, AI)'), ['svg', 'dxf', 'pdf', 'ai']],
        [t('LightBurn-Projekte'), ['lbrn2', 'lbrn']],
        [t('Ruida-Aufträge (.rd)'), ['rd']],
        [t('TopWisdom-Aufträge (.out)'), ['out']],
        [t('RDWorks-Projekte (.rld)'), ['rld']],
        [t('3D-Modelle (STEP, STL, OBJ)'), [...STEP_EXT, ...MODEL_EXT]],
        [t('Bibliotheks-Einträge'), ['kza']],
      ],
    });
    if (!path) return;
    const buf = await invoke<ArrayBuffer>('read_file', { path });
    await importBytes(ed, path.split(/[\\/]/).pop() ?? path, new Uint8Array(buf));
    return;
  }
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = IMPORT_EXT.map((e) => '.' + e).join(',');
  input.onchange = async () => {
    const f = input.files?.[0];
    if (f) await importBytes(ed, f.name, new Uint8Array(await f.arrayBuffer()));
  };
  input.click();
}

/**
 * 3D-Modell einlesen und den Dialog des Schichtmodells, Rippenmodells oder der Flachteil-Draufsicht öffnen (ohne Vorgabe wird gefragt).
 * Das Netz kommt in den Modell-Speicher; die Teile tragen nur seine Kennung. Fehler werden geworfen.
 */
export async function openModel(ed: Editor, name: string, bytes: Uint8Array, gen?: string) {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const mesh = parseMeshFile(name, buf);
  const picked = gen ?? (await askModelKind(/\.stl$/i.test(name)));
  if (!picked) return;
  if (picked === 'flat-part') {
    const { importStlFlatDialog } = await import('./import3d/dialog');
    importStlFlatDialog(ed, name, mesh);
    return;
  }
  const g = getGenerator(picked);
  if (!g) return;
  const id = addMesh(mesh);
  openGenDialog(ed, g.id, undefined, await g.fromInputs?.({ model: { id, name: name.replace(/\.[^.]*$/, '') } }));
}

/** Ask the user for a 3D model file (STL, OBJ), parse and store it in the model store; null on cancel or error */
export async function pickModelFile(): Promise<{ id: string; name: string } | null> {
  const load = (name: string, bytes: Uint8Array): { id: string; name: string } | null => {
    try {
      const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      const mesh = parseMeshFile(name, buf);
      return { id: addMesh(mesh), name: name.replace(/\.[^.]*$/, '') };
    } catch (e) {
      alert(t('{name} konnte nicht importiert werden: {message}', { name, message: (e as Error).message }));
      return null;
    }
  };
  if (isTauri()) {
    const { invoke } = await import('@tauri-apps/api/core');
    const path = await invoke<string | null>('pick_file', { filters: [[t('3D-Modelle (STL, OBJ)'), MODEL_EXT]] });
    if (!path) return null;
    const buf = await invoke<ArrayBuffer>('read_file', { path });
    return load(path.split(/[\\/]/).pop() ?? path, new Uint8Array(buf));
  }
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = MODEL_EXT.map((e) => '.' + e).join(',');
    let done = false;
    const finish = (v: { id: string; name: string } | null) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    input.addEventListener('cancel', () => finish(null));
    input.onchange = async () => {
      const f = input.files?.[0];
      finish(f ? load(f.name, new Uint8Array(await f.arrayBuffer())) : null);
    };
    input.click();
  });
}

/** Pick a file and read it as bytes; null on cancel */
export async function pickBinaryFile(filterName: string, extensions: string[]): Promise<{ name: string; bytes: Uint8Array } | null> {
  if (isTauri()) {
    const { invoke } = await import('@tauri-apps/api/core');
    const path = await invoke<string | null>('pick_file', { filters: [[filterName, extensions]] });
    if (!path) return null;
    const buf = await invoke<ArrayBuffer>('read_file', { path });
    return { name: path.split(/[\\/]/).pop() ?? path, bytes: new Uint8Array(buf) };
  }
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = extensions.map((e) => '.' + e).join(',');
    let done = false;
    const finish = (v: { name: string; bytes: Uint8Array } | null) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    input.addEventListener('cancel', () => finish(null));
    input.onchange = async () => {
      const f = input.files?.[0];
      finish(f ? { name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) } : null);
    };
    input.click();
  });
}

const MAX_PLUGIN_TEXT_BYTES = 2 * 1024 * 1024;

/** Ask the user for a UTF-8 text file for a plugin action (Dialog v8); null on cancel or error */
export async function pickPluginTextFile(accept?: string[]): Promise<{ name: string; ext: string; text: string } | null> {
  const exts = accept?.length ? accept : ['json', 'svg', 'txt'];
  const label = exts.map((e) => e.toUpperCase()).join(', ');
  const parse = (rawName: string, text: string): { name: string; ext: string; text: string } | null => {
    if (text.length > MAX_PLUGIN_TEXT_BYTES) {
      alert(t('{name} ist zu groß (höchstens {mb} MB).', { name: rawName, mb: MAX_PLUGIN_TEXT_BYTES / 1024 / 1024 }));
      return null;
    }
    const dot = rawName.lastIndexOf('.');
    const ext = dot > 0 ? rawName.slice(dot + 1).toLowerCase() : '';
    const name = dot > 0 ? rawName.slice(0, dot) : rawName;
    return { name, ext, text };
  };
  if (isTauri()) {
    const res = await openText(t('Dateien ({list})', { list: label }), exts);
    return res ? parse(res[0], res[1]) : null;
  }
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = exts.map((e) => '.' + e).join(',');
    let done = false;
    const finish = (v: { name: string; ext: string; text: string } | null) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    input.addEventListener('cancel', () => finish(null));
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return finish(null);
      if (f.size > MAX_PLUGIN_TEXT_BYTES) {
        alert(t('{name} ist zu groß (höchstens {mb} MB).', { name: f.name, mb: MAX_PLUGIN_TEXT_BYTES / 1024 / 1024 }));
        return finish(null);
      }
      finish(parse(f.name, await f.text()));
    };
    input.click();
  });
}

/** Offer to save a UTF-8 text file produced by a plugin action (Dialog v8) */
export async function savePluginTextFile(file: { name: string; ext?: string; text: string }): Promise<boolean> {
  const ext = (file.ext ?? 'json').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'txt';
  const safeBase = file.name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'export';
  const fileName = safeBase.toLowerCase().endsWith('.' + ext) ? safeBase : `${safeBase}.${ext}`;
  const mime = ext === 'json' ? 'application/json' : ext === 'svg' ? 'image/svg+xml' : 'text/plain;charset=utf-8';
  return (await saveTextAs(fileName, ext.toUpperCase(), ext, mime, file.text)) !== null;
}

/** Tile of a generator with a 3D model input: offer only STL and OBJ */
export async function importModel(ed: Editor, gen: string) {
  const run = async (name: string, bytes: Uint8Array) => {
    try {
      await openModel(ed, name, bytes, gen);
    } catch (e) {
      alert(t('{name} konnte nicht importiert werden: {message}', { name, message: (e as Error).message }));
    }
  };
  if (isTauri()) {
    const { invoke } = await import('@tauri-apps/api/core');
    const path = await invoke<string | null>('pick_file', { filters: [[t('3D-Modelle (STL, OBJ)'), MODEL_EXT]] });
    if (!path) return;
    const buf = await invoke<ArrayBuffer>('read_file', { path });
    await run(path.split(/[\\/]/).pop() ?? path, new Uint8Array(buf));
    return;
  }
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = MODEL_EXT.map((e) => '.' + e).join(',');
  input.onchange = async () => {
    const f = input.files?.[0];
    if (f) await run(f.name, new Uint8Array(await f.arrayBuffer()));
  };
  input.click();
}

/** Dateien aus dem Dateimanager auf die Arbeitsfläche ziehen; Bilder/SVG aus der Zwischenablage einfügen */
export function installDropAndPaste(ed: Editor, stage: HTMLElement) {
  // Forward native OS drops (macOS, Linux) as in-memory File objects so canvas and library keep one
  // import path. On Windows native drag and drop is off (tauri.windows.conf.json, #258) because it blocks
  // HTML5 drag and drop inside the page; dropped files arrive through installDomFileDrop below.
  if (isTauri()) {
    installNativeFileDrop({
      subscribe: async receive => {
        const { getCurrentWebview } = await import('@tauri-apps/api/webview');
        return getCurrentWebview().onDragDropEvent(event => receive(event.payload));
      },
      read: async path => { const { invoke } = await import('@tauri-apps/api/core'); return invoke<ArrayBuffer>('read_file', { path }); },
      scaleFactor: async () => { const { getCurrentWindow } = await import('@tauri-apps/api/window'); return getCurrentWindow().scaleFactor(); },
      captureContext: () => { const doc = ed.doc, page = ed.doc.pages[ed.doc.page]; return () => ed.doc === doc && ed.doc.pages[ed.doc.page] === page; },
      deliver: (files, x, y) => {
        if (document.querySelector('dialog[open]')) {
          ed.hint = t('Laufende Bearbeitung beenden, bevor Dateien abgelegt werden.'); ed.emit('view'); return;
        }
        dispatchNativeFiles(files, x, y);
      },
      error: error => { ed.hint = t('Dateien konnten nicht abgelegt werden: {message}', { message: error instanceof Error ? error.message : String(error) }); ed.emit('tool'); },
    });
  }
  // Prevent a file dropped outside a supported panel from replacing the app page.
  for (const event of ['dragover', 'drop']) window.addEventListener(event, e => {
    if ((e as DragEvent).dataTransfer?.types.includes('Files')) e.preventDefault();
  });
  installDomFileDrop(stage, async files => {
    if (document.querySelector('dialog[open]') || ed.drag || ed.draft || ed.sketchEdit || ed.pickHandler) {
      ed.hint = t('Laufende Bearbeitung beenden, bevor Dateien abgelegt werden.'); ed.emit('view'); return;
    }
    for (const f of files) {
      if (/\.kzt$/i.test(f.name)) {
        const { useTemplateFile } = await import('./templateDialogs');
        await useTemplateFile(ed, f.name, await f.text());
      } else if (/\.kzp$/i.test(f.name)) {
        const { installPackFile } = await import('./packsDialog');
        await installPackFile(f.name, await f.text());
      } else await importBytes(ed, f.name, new Uint8Array(await f.arrayBuffer()));
    }
  }, error => { ed.hint = t('Dateien konnten nicht abgelegt werden: {message}', { message: error instanceof Error ? error.message : String(error) }); ed.emit('tool'); });
  ed.externalPaste = async (data) => {
    const file = [...data.files].find((f) => f.type.startsWith('image/'));
    if (file) {
      await importBytes(ed, file.name || t('Zwischenablage.png'), new Uint8Array(await file.arrayBuffer()));
      return true;
    }
    const text = data.getData('image/svg+xml') || data.getData('text/plain');
    if (/^\s*(<\?xml[^>]*>\s*)?(<!--(?:[^-]|-(?!->))*-->\s*)*(<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(text)) {
      await importBytes(ed, t('Zwischenablage.svg'), new TextEncoder().encode(text));
      return true;
    }
    return false;
  };
}

// ---------- Bearbeitetes Bild speichern ----------

/** Binärdatei (als Data-URL) speichern; false, wenn der Dialog abgebrochen wurde */
export async function saveDataUrl(name: string, filterName: string, ext: string, dataUrl: string): Promise<boolean> {
  if (isTauri()) {
    const { invoke } = await import('@tauri-apps/api/core');
    const path = await invoke<string | null>('save_binary_file', { defaultName: name, filterName, extensions: [ext], base64: dataUrl.slice(dataUrl.indexOf(',') + 1) });
    return path !== null;
  }
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = name;
  a.click();
  return true;
}

/** Binärdaten (Uint8Array) speichern; false, wenn der Dialog abgebrochen wurde */
export async function saveBinary(name: string, filterName: string, ext: string, bytes: Uint8Array): Promise<boolean> {
  return saveDataUrl(name, filterName, ext, 'data:application/octet-stream;base64,' + bytesToBase64(bytes));
}

/** Mehrere Binärdateien in einen per Dialog gewählten Ordner speichern (nur Desktop-App); null bei Abbruch */
export async function saveFilesToFolder(files: { name: string; bytes: Uint8Array }[]): Promise<string | null> {
  if (!isTauri()) throw new Error(t('Ordner-Export ist nur in der Desktop-App verfügbar.'));
  const { invoke } = await import('@tauri-apps/api/core');
  const startDir = resolveStartDir(loadAlwaysDefaultDirs(), loadDefaultSaveDir(), sessionSaveDir);
  const payload = files.map((f) => ({ name: f.name, base64: bytesToBase64(f.bytes) }));
  return await invoke<string | null>('save_files_to_folder', { files: payload, directory: startDir ?? null });
}

/** Mehrere Dateien als ZIP-Archiv speichern (Desktop-App und Browser); false bei Abbruch */
export async function saveZip(name: string, files: { name: string; bytes: Uint8Array }[]): Promise<boolean> {
  const { zipSync } = await import('fflate');
  const entries: Record<string, Uint8Array> = {};
  for (const f of files) entries[f.name] = f.bytes;
  const bytes = zipSync(entries, { level: 6 });
  return saveBinary(name, 'ZIP', 'zip', bytes);
}

/** Das gerasterte/geditherte Bild so speichern, wie es gelasert würde */
export async function saveProcessedBitmap(ed: Editor) {
  const o = ed.selImages()[0];
  if (!o || o.shape.kind !== 'image') return;
  const url = await processedPng(o.shape, o.m, ed.imgOutput(o.layer));
  if (url) await saveDataUrl(t('bild-bearbeitet.png'), 'PNG', 'png', url);
}
