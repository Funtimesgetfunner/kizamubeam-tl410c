// TopWisdom `.out` job file: detect + import extents as a centred rectangle.
// Container ground truth matches `kizamubeam_core::topwisdom` (XOR 0x63, e2 magic).
// Full polyline geometry is not recovered — scaffold jobs use ±e3 01 extents only
// (panel Range / KB Start). Import places a matching rectangle on the bed.
import type { LbrnResult } from './lbrn';
import { defaultLayer, newId, translate, type Obj } from './model';
import { t } from './i18n';

const XOR_KEY = 0x63;
const MAGIC = 0xe2;
const HEADER_SIZE = 32;
const CONFIG = 0xe3;
const CONFIG_AXIS = 0x01;
const AXIS_X = 0x00;
const AXIS_Y = 0x01;

function xorAll(data: Uint8Array, key: number): Uint8Array {
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] ^ key;
  return out;
}

function decode5x7(b: Uint8Array): number | null {
  if (b.length < 5) return null;
  let v = 0;
  for (let i = 0; i < 5; i++) v = (v << 7) | (b[i] & 0x7f);
  // sign-extend from bit 34 (match Rust decode_5x7)
  const signed = (v << 1) >> 1;
  return signed | 0;
}

/** True if bytes look like a TopWisdom XOR'd `.out` (magic after 0x63). */
export function isTopWisdomOut(data: Uint8Array): boolean {
  if (data.length < HEADER_SIZE + 4) return false;
  return (data[0] ^ XOR_KEY) === MAGIC && (data[6] ^ XOR_KEY) === MAGIC;
}

export interface TopWisdomOutInfo {
  filename: string;
  /** Drawn width from ±e3 01 X extents (mm). */
  widthMm: number;
  /** Drawn height from ±e3 01 Y extents (mm). */
  heightMm: number;
}

/** Decode container + leading axis extents. Throws on bad magic / no extents. */
export function inspectTopWisdomOut(raw: Uint8Array): TopWisdomOutInfo {
  if (!isTopWisdomOut(raw)) throw new Error(t('Keine gültige TopWisdom-.out-Datei'));
  const plain = xorAll(raw, XOR_KEY);
  let end = 8;
  while (end < HEADER_SIZE && plain[end] !== 0) end++;
  const filename = new TextDecoder().decode(plain.subarray(8, end)) || 'OUT';
  const bodyEnd = Math.max(HEADER_SIZE, plain.length - 4);
  const body = plain.subarray(HEADER_SIZE, bodyEnd);

  let maxX = 0;
  let maxY = 0;
  let found = 0;
  for (let i = 0; i + 9 <= body.length; i++) {
    if (body[i] !== CONFIG || body[i + 1] !== CONFIG_AXIS) continue;
    const units = decode5x7(body.subarray(i + 4, i + 9));
    if (units === null) continue;
    const abs = Math.abs(units);
    if (body[i + 2] === AXIS_X) maxX = Math.max(maxX, abs);
    else if (body[i + 2] === AXIS_Y) maxY = Math.max(maxY, abs);
    else continue;
    found++;
    i += 8; // loop +1 → next after record
  }
  if (!found || maxX <= 0 || maxY <= 0) {
    throw new Error(t('TopWisdom-.out ohne lesbare Größen-Extents (e3 01)'));
  }
  // Wire units = mm × 1000; abs(+v) is the drawn width/height (see core AxisExtent).
  return { filename, widthMm: maxX / 1000, heightMm: maxY / 1000 };
}

/**
 * Import `.out` as a line rectangle of the file's extent size, centred on the bed.
 * Notes that only extents are recovered (not AutoLaser polylines).
 */
export function importTopWisdomOut(raw: Uint8Array, bedW: number, bedH: number): LbrnResult {
  const info = inspectTopWisdomOut(raw);
  const w = Math.max(1, info.widthMm);
  const h = Math.max(1, info.heightMm);
  const cx = bedW / 2;
  const cy = bedH / 2;
  const L = defaultLayer(0);
  L.mode = 'line';
  L.output = true;
  L.show = true;
  L.power = 0;
  L.speed = 1000;
  L.name = info.filename.slice(0, 24) || 'OUT';

  const obj: Obj = {
    id: newId(),
    m: translate(cx - w / 2, cy - h / 2),
    layer: 0,
    shape: { kind: 'rect', w, h, r: 0 },
  };

  return {
    objs: [obj],
    layers: { 0: L },
    assets: {},
    texts: [],
    notes: [
      t('TopWisdom-.out „{name}“: {w} × {h} mm (Extents). Polyline-Geometrie steckt nicht in der Datei — Rechteck nur für Rahmen / Speichern (Start deaktiviert).', {
        name: info.filename,
        w: w.toFixed(2).replace(/\.?0+$/, ''),
        h: h.toFixed(2).replace(/\.?0+$/, ''),
      }),
    ],
  };
}
