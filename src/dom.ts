// Kleine DOM-Helfer für die Oberfläche: Elemente bauen, Zahlenfelder mit Formeln.
import { ICONS } from './icons';
import { clampSpeed, displaySpeedUnit, displayUnit, fmtLen, fromUnit, onDisplaySpeedUnit, onDisplayUnit, speedFromDisplay, speedToDisplay, speedUnitLabel, unitMm, withUnit } from './units';

/** Reine Positions-Math für Fenster-Ziehen (testbar ohne DOM): Startversatz + Cursor → im Viewport geklemmt. */
export function cadWindowMove(base: { x: number; y: number }, from: { x: number; y: number }, to: { x: number; y: number }, view: { w: number; h: number }): { x: number; y: number } {
  return {
    x: Math.min(Math.max(0, base.x + to.x - from.x), Math.max(0, view.w - 80)),
    y: Math.min(Math.max(0, base.y + to.y - from.y), Math.max(0, view.h - 40)),
  };
}

export const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'icon') setIcon(el, String(v));
    else if (k === 'svg') setTrustedSvg(el, String(v));
    else if (k === 'class') el.className = String(v);
    else if (k in el && typeof v !== 'string') (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined) el.append(c);
  return el;
}

/**
 * The only places where markup is inserted into the page. `icon` takes a name from ICONS; `svg` takes markup that the
 * app itself builds (fixed icons, previews from buildSvg with escaped text). Never pass text from files, plugins,
 * catalogs or the network here: use children (text nodes) or textContent instead. scripts/check-inner-html.mjs
 * fails the build on any other innerHTML use.
 */
export function setIcon(el: Element, name: string) {
  el.innerHTML = ICONS[name] ?? '';
}

export function setTrustedSvg(el: Element, svg: string) {
  el.innerHTML = svg;
}

/** Escape text for use inside markup that the app builds itself */
export const escapeXml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

export const iconBtn = (icon: string, title: string, onclick: () => void, id?: string) =>
  h('button', { class: 'ib', title, icon, onclick, id });

export const sep = () => h('div', { class: 'sep' });

/** Modal dialog that keeps its key presses away from the editor shortcuts and removes itself when closed */
export function showDialog(dlg: HTMLDialogElement, onClose: () => void = () => {}) {
  dlg.addEventListener('keydown', (e) => e.stopPropagation());
  dlg.addEventListener('close', () => (dlg.remove(), onClose()));
  document.body.append(dlg);
  dlg.showModal();
}

/** Zahlenfeld-Auswertung mit Einheiten und Grundrechenarten: „5in“, „100/3“, „2*(3+4)cm“. bareMm: millimetres per number without unit (25.4 = inch display unit); explicit units always win. Dezimaltrennzeichen ist je Eingabe Punkt oder Komma (beide akzeptiert); stehen beide drin, ist das letzte das Dezimalzeichen und die anderen Tausendertrennung (z. B. „1.234,56“ oder „1,234.56“ → 1234.56). Leerzeichen/’ zwischen Ziffern gelten als Tausendertrennung. */
export function evalExpr(src: string, bareMm = 1): number | null {
  let s = src.replace(/[\s'’]/g, '').trim().toLowerCase();
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    if (lastComma > lastDot) s = s.replace(/\./g, '').replace(/,/g, '.');
    else s = s.replace(/,/g, '');
  } else s = s.replace(/,/g, '.');
  let i = 0;
  const peek = () => s[i];
  const ws = () => {
    while (s[i] === ' ') i++;
  };
  const unit = (v: number) => {
    ws();
    const m = /^(mm|cm|in|"|m)/.exec(s.slice(i));
    if (!m) return v;
    i += m[0].length;
    return (v * ({ mm: 1, cm: 10, in: 25.4, '"': 25.4, m: 1000 } as Record<string, number>)[m[0]]) / bareMm;
  };
  const atom = (): number => {
    ws();
    if (peek() === '(') {
      i++;
      const v = sum();
      ws();
      if (peek() !== ')') throw 0;
      i++;
      return unit(v);
    }
    if (peek() === '-') {
      i++;
      return -atom();
    }
    const m = /^\d*\.?\d+(e[-+]?\d+)?/.exec(s.slice(i));
    if (!m) throw 0;
    i += m[0].length;
    return unit(parseFloat(m[0]));
  };
  const prod = (): number => {
    let v = atom();
    for (;;) {
      ws();
      if (peek() === '*') (i++, (v *= atom()));
      else if (peek() === '/') (i++, (v /= atom()));
      else return v;
    }
  };
  const sum = (): number => {
    let v = prod();
    for (;;) {
      ws();
      if (peek() === '+') (i++, (v += prod()));
      else if (peek() === '-') (i++, (v -= prod()));
      else return v;
    }
  };
  try {
    const v = sum();
    ws();
    return i === s.length && isFinite(v) ? v * bareMm : null;
  } catch {
    return null;
  }
}

/**
 * Commits of focused inputs, pending until Enter, arrows, blur — or a selection change.
 * A pending edit belongs to the selection that was active while typing, so selection
 * changes flush it first instead of applying the previous input to the newly selected
 * objects. Blur alone is not enough: it is not dispatched everywhere .blur() runs.
 */
const pendingCommits = new Set<() => void>();
/** Commit pending toolbar edits to the current selection before it changes. */
export function commitPendingInput(): void {
  for (const commit of [...pendingCommits]) commit();
}

export const f2 = (v: number) => (Math.round(v * 1000) / 1000).toFixed(Math.abs(v) >= 1000 ? 1 : 2);

/**
 * Eingabefeld, das bei Enter/Verlassen einen Ausdruck auswertet. onFormula: Eingaben, die keine einfache Zahl
 * sind (z. B. Formeln mit Projekt-Parametern), dorthin geben; true = angenommen.
 * opts.length: the field holds a length. Numbers without unit count in the display unit (mm or inch),
 * onCommit always gets mm, "mm" in the title follows the display unit; fill it with fmtLen().
 */
export function numInput<T>(cls: string, onCommit: (v: number) => T, title?: string, onFormula?: (src: string) => boolean, opts: { length?: boolean; speed?: boolean; onInvalid?: () => void } = {}) {
  const el = h('input', { type: 'text', class: cls, title: opts.length && title ? withUnit(title) : title }) as HTMLInputElement;
  if (opts.length) {
    el.dataset.len = '1';
    if (title) el.dataset.lenTitle = title;
  }
  const parse = (src: string) => {
    const v = evalExpr(src);
    if (v === null) return null;
    return opts.length ? evalExpr(src, unitMm()) : opts.speed ? speedFromDisplay(v) : v;
  };
  let before = '';
  const commit = (): boolean => {
    pendingCommits.delete(commit);
    if (!el.isConnected || el.value === before) return true;
    const v = parse(el.value);
    if (v === null && onFormula?.(el.value.trim())) { before = el.value; return true; }
    else if (v === null) {
      el.value = before;
      opts.onInvalid?.();
      return false;
    }
    else {
      const previous = before;
      before = el.value;
      if (onCommit(v) === false) { el.value = before = previous; return false; }
      return true;
    }
  };
  el.addEventListener('focus', () => {
    before = el.value;
    el.select();
  });
  // User edits register a pending commit; selection changes flush it first so the edit
  // lands on the selection that was active while typing.
  el.addEventListener('input', () => pendingCommits.add(commit));
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      // Invalid input keeps the focus so the announced field error can be fixed in place.
      if (commit()) el.blur();
    } else if (e.key === 'Escape') {
      el.value = before;
      el.blur();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const inch = opts.length && displayUnit() === 'in';
      const step = (e.shiftKey ? 10 : e.altKey ? 0.1 : 1) * (inch ? 0.1 : 1);
      const dir = e.key === 'ArrowUp' ? step : -step;
      if (opts.length) el.value = fmtLen((parse(el.value) ?? 0) + fromUnit(dir));
      else el.value = f2((evalExpr(el.value) ?? 0) + dir);
      commit();
    }
  });
  el.addEventListener('blur', commit);
  return el;
}

/** Length fields: keep "mm" in their titles in step with the display unit */
onDisplayUnit(() => {
  if (typeof document === 'undefined') return;
  document.querySelectorAll<HTMLInputElement>('input[data-len-title]').forEach((el) => {
    const title = withUnit(el.dataset.lenTitle!);
    if (el.dataset.title !== undefined) {
      const extra = el.title.startsWith(el.dataset.title) ? el.title.slice(el.dataset.title.length) : '';
      el.dataset.title = title;
      el.title = title + extra;
    } else el.title = title;
  });
});

/** Refresh speed field labels when the displayed feed-rate unit changes. */
onDisplaySpeedUnit(() => {
  if (typeof document === 'undefined') return;
  document.querySelectorAll<HTMLElement>('[data-speed-title]').forEach((el) => {
    const base = el.dataset.speedTitle!;
    const label = `${base} (${speedUnitLabel()})`;
    if (el.dataset.title !== undefined) {
      const extra = el.title.startsWith(el.dataset.title) ? el.title.slice(el.dataset.title.length) : '';
      el.dataset.title = label;
      el.title = label + extra;
    } else el.title = label;
  });
});

export function speedInput(cls: string, get: () => number, onCommit: (mmPerMin: number) => void, title: string, rowLabel?: HTMLElement) {
  let refresh = (_force = false) => {};
  const commit = (v: number) => {
    const bounded = clampSpeed(v, displaySpeedUnit());
    if (bounded !== null) {
      onCommit(bounded);
      refresh(true);
    }
  };
  const el = numInput(cls, commit, `${title} (${speedUnitLabel()})`, undefined, { speed: true });
  el.dataset.speedTitle = title;
  refresh = (force = false) => {
    if (force || document.activeElement !== el) el.value = String(speedToDisplay(get()));
    const label = `${title} (${speedUnitLabel()})`;
    el.title = label;
    el.dataset.title = label;
    el.setAttribute('aria-label', label);
    if (rowLabel) rowLabel.textContent = label;
  };
  onDisplaySpeedUnit(() => refresh());
  refresh();
  return el;
}

export const setVal = (el: HTMLInputElement, v: string) => {
  if (document.activeElement !== el) el.value = v;
};
