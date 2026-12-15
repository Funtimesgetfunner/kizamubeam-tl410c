import type { Editor } from '../editor';
import { ICONS } from '../icons';
import type { BarcodeShape, GenShape, ImageShape, Obj, ObjBindKey, RectCorners, TextShape } from '../model';
import { rectCorners } from '../model';
import { evaluate, formatNumber, namesIn } from '../params';
import { convertEmboldenUnit, emboldenOffset, hasFontManager, isFallbackFont, localFontStatus, onFontListChanged, refreshFonts, requestLocalFonts, systemFonts } from '../fonts';
import { openFontManager } from '../fontManager';
import { createFontPicker } from '../fontPicker';
import { f2, h, iconBtn, numInput, sep, setIcon, setVal } from '../dom';
import { openBackgroundDialog } from '../bgDialog';
import { openQrDialog, openVarTextDialog } from '../qrDialog';
import { openBarcodeDialog } from '../barcodeDialog';
import { LINEAR_NAMES } from '../barcode1d';
import { genLabel, getGenerator } from '../generators';
import { outputGrid } from '../images';
import { shaperName } from '../editor/shaper';
import type { ShaperKind } from '../shaper';
import { t, tn } from '../i18n';
import { SNAP_LABELS, SNAP_TARGET_ORDER, type SnapKind } from '../snap';
import { isSnapOn, toggleSnapMaster } from '../editor/snapping';
import { withShortcut } from '../commandKeys';
import { displayUnit, fmtLen, setDisplayUnit, unitLabel } from '../units';
import type { Definitions } from './model';
import type { ControlContext, ControlDefinition, ToolbarControl } from './registry';

/** numInput options for fields that hold a length (follow the display unit) */
const LEN = { length: true };

interface ToolbarDialogs {
  corner(): void;
  adjust(): void;
  trace(): void;
}
const dialogs = new WeakMap<Editor, ToolbarDialogs>();
/** Keep the existing UI-owned dialogs without importing the UI entry point. */
export function bindEditorToolbarDialogs(ed: Editor, callbacks: ToolbarDialogs): void {
  dialogs.set(ed, callbacks);
}

const FONT_CANDIDATES = [
  'Arial', 'Helvetica', 'Verdana', 'Tahoma', 'Trebuchet MS', 'Segoe UI', 'Calibri', 'Times New Roman', 'Georgia',
  'Garamond', 'Courier New', 'Consolas', 'Impact', 'Comic Sans MS', 'DejaVu Sans', 'DejaVu Serif', 'DejaVu Sans Mono',
  'Liberation Sans', 'Liberation Serif', 'Liberation Mono', 'Noto Sans', 'Noto Serif', 'Ubuntu', 'Cantarell',
  'Roboto', 'Open Sans', 'Helvetica Neue', 'Menlo', 'Monaco', 'Avenir', 'Futura', 'Gill Sans',
];
function availableFonts(): string[] {
  const c = document.createElement('canvas').getContext('2d')!;
  const sample = 'abcdefghijklmnopqrstuvwxyzWMI0123456789';
  const widths = (fb: string) => { c.font = `40px ${fb}`; return c.measureText(sample).width; };
  const base = { monospace: widths('monospace'), serif: widths('serif'), 'sans-serif': widths('sans-serif') };
  const found = FONT_CANDIDATES.filter((f) =>
    (Object.keys(base) as (keyof typeof base)[]).some((fb) => {
      c.font = `40px "${f}", ${fb}`;
      return c.measureText(sample).width !== base[fb];
    }),
  );
  return [...found, 'sans-serif', 'serif', 'monospace'];
}

/** One owner per editor; only anchor/aspect lock are shared between geometry views. */
export function createEditorToolbarControls(ed: Editor, refresh: () => void): {
  definitions: Definitions; controls: ControlDefinition[]; dispose(): void;
} {
  let ax = 0.5, ay = 0.5, lock = true, disposed = false, fontRequest = 0;
  const editorDialogs = dialogs.get(ed);
  let fontNames = availableFonts();
  const instances = new Set<ToolbarControl>();
  const pickers = new Set<ReturnType<typeof createFontPicker>>();
  const loadFontList = async () => {
    const request = ++fontRequest;
    const list = await systemFonts();
    if (disposed || request !== fontRequest) return;
    if (list?.length) fontNames = list;
    for (const picker of pickers) picker.rebuild(fontNames);
    refresh();
  };
  const unsubscribeFonts = onFontListChanged(() => void loadFontList());
  void loadFontList();
  const single = () => ed.sel.length === 1 ? ed.sel[0] : null;
  const say = (msg: string) => ((ed.hint = msg), ed.emit('tool'));
  const formula = (key: ObjBindKey, opts?: { validate?: (v: number) => string | null; onInvalid?: (message: string) => void }) => (src: string): boolean => {
    const o = single();
    if (!src) {
      if (!o?.bind?.[key]) return false;
      ed.setObjBind(o, key, '');
      return true;
    }
    if (!namesIn(src).length) return false;
    if (!o) return say(t('Formeln gehen nur bei einem einzelnen Objekt. Mehrere Objekte vorher gruppieren.')), false;
    if ((key === 'w' || key === 'h') && o.shape.kind === 'gen') return say(t('Die Größe parametrischer Bauteile kommt aus ihren Parametern; dort eine Formel eintragen.')), false;
    // Validate before installing the binding: a rejected value must not snapshot or bind.
    if (opts?.validate) {
      try {
        const r = evaluate(src);
        if (typeof r === 'number') {
          const problem = opts.validate(r);
          if (problem) {
            if (opts.onInvalid) opts.onInvalid(problem);
            else say(problem);
            return false;
          }
        }
      } catch {
        /* not evaluable yet: applyObjBinds reports it without crashing */
      }
    }
    const issues = ed.setObjBind(o, key, src, { anchor: [ax, ay], lock });
    say(issues.length ? issues.map((i) => i.msg).join('; ') : t('Formel gesetzt: ändert sich ein Parameter, wird der Wert neu berechnet. Eine Zahl eintragen löst die Formel.'));
    return true;
  };
  const plain = (keys: ObjBindKey[], f: (v: number) => void | false) => (v: number) => {
    if (f(v) === false) return false;
    ed.dropObjBind(ed.sel, keys);
    refresh();
  };
  const bindField = (el: HTMLInputElement, key: ObjBindKey, fallback: string, objOk: (o: Obj) => boolean = () => true) => {
    const o = single();
    const src = o && objOk(o) ? o.bind?.[key] : undefined;
    el.classList.toggle('bound', !!src);
    if (!el.dataset.title) el.dataset.title = el.title;
    if (src) {
      setVal(el, src);
      let v = '';
      try { const r = evaluate(src); v = typeof r === 'number' ? formatNumber(r) : String(r); }
      catch (e) { v = e instanceof Error ? e.message : String(e); }
      el.title = `${el.dataset.title}\n${t('Formel: {src} = {v}', { src, v })}`;
    } else { setVal(el, fallback); el.title = el.dataset.title; }
  };
  const controls: ControlDefinition[] = [];
  type View = { el: HTMLElement; update(): void; dispose?(): void };
  const register = (name: string, label: string, enabled: () => boolean,
    build: (context: ControlContext, available: () => boolean) => View) => {
    controls.push({ id: `control:${name}`, label, create(context) {
      if (disposed) return { mount() {}, update() {}, activate() {}, dispose() {} };
      let dead = false;
      const available = () => !dead && !disposed && context.isAvailable() && enabled();
      const view = build(context, available);
      // Capture native events before their target handlers. Recheck current editor
      // context, not the last render's disabled appearance (including blur commits).
      const guard = (event: Event) => {
        // Elements marked data-always (e.g. the unit switch) work without a selection
        if (event.target instanceof Element && event.target.closest('[data-always]') && !dead && !disposed && context.isAvailable()) return;
        if (!available() || (event.target instanceof Element && event.target.closest('[hidden], .group-disabled'))) {
          event.preventDefault(); event.stopImmediatePropagation();
        }
      };
      for (const event of ['click', 'change', 'input', 'keydown', 'focusout', 'blur']) view.el.addEventListener(event, guard, true);
      const instance: ToolbarControl = {
        mount(host) { if (!dead && !disposed) { host.append(view.el); view.update(); } },
        update() { if (!dead && !disposed) view.update(); },
        activate() { if (available()) view.el.querySelector<HTMLElement>('input, select, button')?.focus(); },
        dispose() {
          if (dead) return;
          dead = true;
          view.dispose?.();
          // Keep the local guard on retired DOM: a retained input must not commit
          // through its original native handlers after this instance is disposed.
          view.el.remove();
          instances.delete(instance);
        },
      };
      instances.add(instance);
      return instance;
    } });
  };
  const currentRot = () => ed.sel.length === 1 ? (-Math.atan2(ed.sel[0].m[1], ed.sel[0].m[0]) * 180) / Math.PI : 0;
  register('snap-options', t('Fangziele'), () => true, () => {
    let open = false;
    // Langes Halten wie bei den Werkzeuggruppen (renderer.ts, 350 ms): öffnet das
    // Menü, ohne den Hauptschalter umzulegen. Loslassen danach wählt nichts aus.
    let pressTimer = 0;
    let suppressNextClick = false;
    const cancelPress = () => {
      if (pressTimer) { clearTimeout(pressTimer); pressTimer = 0; }
    };
    const magnet = h('button', {
      class: 'ib', title: t('Fangen ein-/ausschalten'), 'aria-label': t('Fangen ein-/ausschalten'),
      onclick: () => {
        if (suppressNextClick) { suppressNextClick = false; return; }
        toggleSnapMaster(ed); refresh();
      },
    }) as HTMLButtonElement;
    setIcon(magnet, 'snap');
    magnet.addEventListener('pointerdown', (e: PointerEvent) => {
      if (e.button !== 0 || !e.isPrimary) return;
      suppressNextClick = false;
      if (open) return;
      cancelPress();
      pressTimer = window.setTimeout(() => {
        pressTimer = 0;
        open = true;
        suppressNextClick = true;
        refresh();
      }, 350);
    });
    magnet.addEventListener('pointerup', cancelPress);
    magnet.addEventListener('pointercancel', cancelPress);
    magnet.addEventListener('pointerleave', cancelPress);
    magnet.addEventListener('contextmenu', (e: Event) => {
      if (open) return;
      e.preventDefault();
      e.stopPropagation();
      cancelPress();
      open = true;
      suppressNextClick = true;
      refresh();
    });
    const toggle = h('button', {
      class: 'ib-more', title: t('Fangziele'), 'aria-label': t('Fangziele'), 'aria-haspopup': 'dialog', 'aria-expanded': 'false',
      onclick: (e: Event) => {
        e.stopPropagation();
        open = !open;
        refresh();
        if (!open) toggle.focus();
      },
    }, '▾') as HTMLButtonElement;
    const masterBox = h('input', { type: 'checkbox' }) as HTMLInputElement;
    masterBox.addEventListener('change', () => { toggleSnapMaster(ed); refresh(); });
    const masterRow = h('label', { class: 'check' }, masterBox, h('strong', {}, t('Einrasten aktivieren')));
    const targetBoxes = new Map<SnapKind, HTMLInputElement>();
    const targetRows = SNAP_TARGET_ORDER.map((kind) => {
      const box = h('input', { type: 'checkbox' }) as HTMLInputElement;
      box.addEventListener('change', () => {
        const next = new Set(ed.snapTargetSet());
        if (box.checked) next.add(kind);
        else next.delete(kind);
        if (!next.size) {
          // Mindestens ein Fangziel bleibt aktiv; leere Auswahl still zurückweisen.
          box.checked = true;
          return;
        }
        ed.setSnap({ targets: SNAP_TARGET_ORDER.filter((k) => next.has(k)) });
        refresh();
      });
      targetBoxes.set(kind, box);
      return h('label', { class: 'check' }, box, SNAP_LABELS[kind]);
    });
    const gridBox = h('input', { type: 'checkbox' }) as HTMLInputElement;
    gridBox.addEventListener('change', () => { ed.setSnap({ grid: gridBox.checked }); refresh(); });
    const guideBox = h('input', { type: 'checkbox' }) as HTMLInputElement;
    guideBox.addEventListener('change', () => { ed.setGuideLayer({ hidden: !guideBox.checked }); refresh(); });
    const resetBtn = h('button', {
      class: 'link', onclick: () => {
        ed.setSnap({ grid: false, objects: true });
        ed.resetSnapTargets();
        refresh();
      },
    }, t('Auf Standard zurücksetzen')) as HTMLButtonElement;
    const pop = h('div', { class: 'toolbar-popup snap-targets-pop', role: 'dialog', 'aria-label': t('Fangziele') },
      masterRow, h('hr', {}), ...targetRows, h('hr', {}),
      h('label', { class: 'check' }, gridBox, t('Raster')),
      h('label', { class: 'check' }, guideBox, t('Hilfslinien')),
      h('hr', {}), resetBtn);
    const el = h('span', { class: 'ib-group snap-options-wrap', role: 'group', 'aria-label': t('Fangziele') }, magnet, toggle);
    const positionPop = () => {
      const anchor = toggle.getBoundingClientRect();
      const { width, height } = pop.getBoundingClientRect();
      const clamp = (v: number, max: number) => Math.max(4, Math.min(v, max - 4));
      const below = anchor.bottom + 4;
      const top = below + height > window.innerHeight - 4 && anchor.top - height - 4 >= 4
        ? anchor.top - height - 4 : below;
      pop.style.left = `${clamp(anchor.left, window.innerWidth - width)}px`;
      pop.style.top = `${clamp(top, window.innerHeight - height)}px`;
    };
    function refresh() {
      const on = isSnapOn(ed);
      magnet.classList.toggle('on', on);
      magnet.setAttribute('aria-pressed', String(on));
      masterBox.checked = on;
      const active = ed.snapTargetSet();
      for (const [kind, box] of targetBoxes) {
        box.checked = active.has(kind);
        box.disabled = !ed.snapObjects;
      }
      gridBox.checked = ed.snapGrid;
      guideBox.checked = ed.guidesShown();
      toggle.classList.toggle('on', open);
      toggle.setAttribute('aria-expanded', String(open));
      if (open) {
        // Die scrollbare Toolbar würde ein Kind-Popup unter der Zeile abschneiden.
        if (!pop.isConnected) document.body.append(pop);
        positionPop();
      } else pop.remove();
    }
    const onDoc = (e: Event) => {
      if (!open) return;
      if (e.target instanceof Node && pop.contains(e.target)) return;
      if (e.target === toggle || e.target === magnet) return;
      open = false;
      refresh();
    };
    document.addEventListener('pointerdown', onDoc, true);
    const onKey = (e: KeyboardEvent) => {
      if (open && e.key === 'Escape') {
        open = false;
        refresh();
        toggle.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    const onLayout = (e: Event) => {
      if (!open || (e.target instanceof Node && pop.contains(e.target))) return;
      if (toggle.getClientRects().length) positionPop();
      else { open = false; refresh(); }
    };
    window.addEventListener('resize', onLayout);
    window.addEventListener('scroll', onLayout, true);
    return { el, update: refresh, dispose() {
      cancelPress();
      pop.remove();
      document.removeEventListener('pointerdown', onDoc, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onLayout);
      window.removeEventListener('scroll', onLayout, true);
    } };
  });
  register('geometry', t('Bezugspunkt'), () => !!ed.selBounds(), () => {
    const fx = numInput('num', plain(['x'], (v) => ed.setSelBox({ x: v }, ax, ay, lock)), t('X-Position (mm)'), formula('x'), LEN);
    const fy = numInput('num', plain(['y'], (v) => ed.setSelBox({ y: ed.doc.bed.h - v }, ax, ay, lock)), t('Y-Position (mm, Ursprung unten links)'), formula('y'), LEN);
    const fw = numInput('num', plain(['w', 'h'], (v) => ed.setSelBox({ w: v }, ax, ay, lock)), t('Breite (mm)'), formula('w'), LEN);
    const fh = numInput('num', plain(['w', 'h'], (v) => ed.setSelBox({ h: v }, ax, ay, lock)), t('Höhe (mm)'), formula('h'), LEN);
    const fwp = numInput('small', (v) => { const b = ed.selBounds(); if (b) ed.setSelBox({ w: b.w * v / 100 }, ax, ay, lock); }, t('Breite in %'));
    const fhp = numInput('small', (v) => { const b = ed.selBounds(); if (b) ed.setSelBox({ h: b.h * v / 100 }, ax, ay, lock); }, t('Höhe in %'));
    const fr = numInput('small', plain(['rot'], (v) => {
      const b = ed.selBounds();
      if (b) ed.rotateBy(v - currentRot(), { x: b.x + ax * b.w, y: b.y + ay * b.h });
    }), t('Drehung in Grad (gegen den Uhrzeigersinn)'), formula('rot'));
    const lockBtn = h('button', { class: 'ib on', title: t('Seitenverhältnis sperren'), icon: 'lock', onclick: () => { lock = !lock; refresh(); } });
    const anchor = h('div', { class: 'anchor', title: t('Bezugspunkt') });
    const anchorBtns: HTMLButtonElement[] = [];
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
      const b = h('button', { 'aria-label': `${t('Bezugspunkt')} ${r + 1}, ${c + 1}`, onclick: () => { ax = c / 2; ay = r / 2; refresh(); } });
      anchorBtns.push(b); anchor.append(b);
    }
    const el = h('div', { class: 'field' },
      h('label', {}, 'X', fx), h('label', {}, 'Y', fy), anchor,
      h('label', {}, t('B'), fw), h('label', {}, t('H'), fh), lockBtn,
      h('label', {}, fwp, '%'), h('label', {}, fhp, '%'),
      h('label', {}, '↻', fr, '°'));
    // Display unit switch (mm/inch); stays usable without a selection
    const unitBtn = h('button', {
      class: 'toggle unit-toggle', type: 'button', 'data-always': '',
      title: t('Angezeigte Einheit umschalten (mm/Zoll). Eingaben ohne Einheit gelten in der angezeigten Einheit; „mm“ oder „in“ dahinter geht immer.'),
      onclick: () => setDisplayUnit(displayUnit() === 'mm' ? 'in' : 'mm'),
    }, unitLabel()) as HTMLButtonElement;
    el.append(unitBtn);
    return { el, update() {
      const b = ed.selBounds();
      for (const child of el.children) if (child !== unitBtn) child.classList.toggle('group-disabled', !b);
      unitBtn.textContent = unitLabel();
      lockBtn.classList.toggle('on', lock); setIcon(lockBtn, lock ? 'lock' : 'unlock');
      lockBtn.setAttribute('aria-pressed', String(lock));
      anchorBtns.forEach((button, i) => {
        const on = i % 3 / 2 === ax && Math.floor(i / 3) / 2 === ay;
        button.classList.toggle('on', on); button.setAttribute('aria-pressed', String(on));
      });
      if (b) {
        bindField(fx, 'x', fmtLen(b.x + ax * b.w)); bindField(fy, 'y', fmtLen(ed.doc.bed.h - (b.y + ay * b.h)));
        bindField(fw, 'w', fmtLen(b.w)); bindField(fh, 'h', fmtLen(b.h));
        setVal(fwp, '100'); setVal(fhp, '100'); bindField(fr, 'rot', f2(currentRot()));
      } else [fx, fy, fw, fh, fwp, fhp, fr].forEach((f) => setVal(f, ''));
    } };
  });
  register('rectangle', t('Radius'), () => ed.tool === 'rect' || ed.sel.some((o) => o.shape.kind === 'rect'), () => {
    // Gemeinsamer Radius + Dropdown mit Synchron-Checkbox und vier Einzelradien (wie die Bild-Abrundung).
    // Runden/Fasen-Umschalter: derselbe Wert ist Radius oder Fasenabstand, Geometrie in shapeSubs.
    let unlocked = false;
    let open = false;
    const rects = () => ed.sel.filter((o) => o.shape.kind === 'rect');
    const rectMode = (): 'round' | 'chamfer' => {
      const list = rects();
      if (!list.length) return ed.rectChamfer ? 'chamfer' : 'round';
      return list.every((o) => o.shape.kind === 'rect' && o.shape.chamfer === true) ? 'chamfer' : 'round';
    };
    const tuples = (): RectCorners[] => rects()
      .map((o) => (o.shape.kind === 'rect' ? rectCorners(o.shape) : [0, 0, 0, 0] as RectCorners));
    const sameTuple = (): RectCorners | null => {
      const ts = tuples();
      if (!ts.length) return null;
      const [a, b, c, d] = ts[0];
      return ts.every((x) => x[0] === a && x[1] === b && x[2] === c && x[3] === d) ? ts[0] : null;
    };
    const sameBind = (): string | null | undefined => {
      const list = rects();
      if (!list.length) return undefined;
      const src = list[0].bind?.['r'];
      return list.every((o) => o.bind?.['r'] === src) ? src ?? null : undefined;
    };
    const commitCommon = (v: number) => {
      unlocked = false;
      ed.updateShapes('rect', { r: Math.max(0, v) });
    };
    const fRad = numInput('small', plain(['r'], commitCommon), t('Eckenradius (mm)'), formula('r'), LEN);
    const syncBox = h('input', { type: 'checkbox' }) as HTMLInputElement;
    const fCorners = [1, 2, 3, 4].map((n, i) => {
      const label = t('Ecke {number} (mm)', { number: String(n) });
      const inp = numInput('small', (v) => {
        unlocked = true;
        const patch: (number | undefined)[] = [undefined, undefined, undefined, undefined];
        patch[i] = Math.max(0, v);
        ed.dropObjBind(ed.sel, ['r']);
        ed.updateShapes('rect', { corners: patch });
        refresh();
      }, label, undefined, LEN) as HTMLInputElement;
      inp.placeholder = t('Individuell');
      return inp;
    });
    const syncLabel = h('label', { class: 'check' }, syncBox, t('Alle Ecken synchron'));
    const toggle = h('button', {
      class: 'toggle', title: t('Einzelne Eckenradien'), 'aria-label': t('Einzelne Eckenradien'), 'aria-haspopup': 'dialog', 'aria-expanded': 'false',
      onclick: (e: Event) => {
        e.stopPropagation();
        open = !open;
        refresh();
        if (!open) toggle.focus();
      },
    }, '▾') as HTMLButtonElement;
    fCorners.forEach((inp, i) => {
      inp.id = `rect-corner-${i}`;
    });
    const rows = fCorners.map((inp, i) => h('div', { class: 'form' }, h('label', { for: `rect-corner-${i}` }, t('Ecke {number} (mm)', { number: String(i + 1) })), inp));
    const pop = h('div', { class: 'toolbar-popup rect-corners-pop', role: 'dialog', 'aria-label': t('Einzelne Eckenradien') }, syncLabel, ...rows);
    const radLabel = h('span', {}, t('Radius'));
    const modeSel = h('select', {
      class: 'small', 'aria-label': t('Ecken runden oder fasen …'),
      onchange: () => {
        const ch = modeSel.value === 'chamfer';
        if (rects().length) ed.updateShapes('rect', { chamfer: ch });
        else {
          ed.rectChamfer = ch;
          ed.saveToolOptions();
        }
        refresh();
      },
    }, h('option', { value: 'round' }, t('Runden')), h('option', { value: 'chamfer' }, t('Fasen'))) as HTMLSelectElement;
    const el = h('span', { class: 'field rect-radius-wrap' }, h('label', {}, radLabel, fRad), modeSel, toggle);
    const positionPop = () => {
      const anchor = toggle.getBoundingClientRect();
      const { width, height } = pop.getBoundingClientRect();
      const clamp = (v: number, max: number) => Math.max(4, Math.min(v, max - 4));
      const below = anchor.bottom + 4;
      const top = below + height > window.innerHeight - 4 && anchor.top - height - 4 >= 4
        ? anchor.top - height - 4 : below;
      pop.style.left = `${clamp(anchor.left, window.innerWidth - width)}px`;
      pop.style.top = `${clamp(top, window.innerHeight - height)}px`;
    };
    function refresh() {
      const list = rects();
      el.hidden = !(list.length || ed.tool === 'rect');
      if (el.hidden) open = false;
      const mode = rectMode();
      const ch = mode === 'chamfer';
      modeSel.value = mode;
      radLabel.textContent = ch ? t('Fase') : t('Radius');
      // Auch dataset.title nachführen: bindField restauriert daraus den Title (Formel-Anhang inklusive).
      fRad.dataset.title = ch ? t('Abstand von der Ecke (mm)') : t('Eckenradius (mm)');
      fRad.title = fRad.dataset.title;
      const same = sameTuple();
      const uniform = same !== null && same[0] === same[1] && same[0] === same[2] && same[0] === same[3];
      const synced = uniform && !unlocked;
      syncBox.checked = synced;
      syncBox.disabled = !list.length;
      toggle.classList.toggle('on', open);
      toggle.setAttribute('aria-expanded', String(open));
      if (open) {
        // The scrollable toolbar would clip a child popup below the row.
        if (!pop.isConnected) document.body.append(pop);
        positionPop();
      } else pop.remove();
      const bs = sameBind();
      fCorners.forEach((inp, i) => {
        inp.disabled = synced || !list.length;
        if (document.activeElement === inp) return;
        if (same) setVal(inp, fmtLen(same[i]));
        else if (!list.length) setVal(inp, fmtLen(ed.rectRadius));
        else setVal(inp, '');
      });
      if (document.activeElement === fRad) return;
      if (!list.length) {
        bindField(fRad, 'r', fmtLen(ed.rectRadius), (o) => o.shape.kind === 'rect');
        fRad.placeholder = '';
        return;
      }
      fRad.placeholder = uniform ? '' : t('Individuell');
      if (bs === undefined) {
        // Unterschiedliche Formeln/Bindungen: gemischt anzeigen.
        fRad.classList.remove('bound');
        setVal(fRad, '');
      } else if (uniform && same) {
        bindField(fRad, 'r', fmtLen(same[0]), (o) => o.shape.kind === 'rect');
      } else if (bs) {
        bindField(fRad, 'r', '', (o) => o.shape.kind === 'rect');
      } else {
        fRad.classList.remove('bound');
        setVal(fRad, '');
      }
    }
    syncBox.addEventListener('change', () => {
      if (syncBox.checked) {
        // Synchronisieren: gemeinsamer Wert aus dem Radius-Feld, sonst erste Ecke.
        const raw = fRad.value.trim() !== '' ? fRad.value.replace(',', '.') : NaN;
        const parsed = Number(raw);
        const same = sameTuple();
        const target = Number.isFinite(parsed) && parsed >= 0 ? parsed : same ? same[0] : 0;
        commitCommon(target);
      } else {
        unlocked = true;
        refresh();
      }
    });
    const onDoc = (e: Event) => {
      if (!open) return;
      if (e.target instanceof Node && pop.contains(e.target)) return;
      if (e.target === toggle) return;
      open = false;
      refresh();
    };
    document.addEventListener('pointerdown', onDoc, true);
    const onKey = (e: KeyboardEvent) => {
      if (open && e.key === 'Escape') {
        open = false;
        refresh();
        toggle.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    const onLayout = (e: Event) => {
      if (!open || (e.target instanceof Node && pop.contains(e.target))) return;
      if (toggle.getClientRects().length) positionPop();
      else { open = false; refresh(); }
    };
    window.addEventListener('resize', onLayout);
    window.addEventListener('scroll', onLayout, true);
    let lastKey = '';
    const trackedUpdate = () => {
      const key = rects().map((o) => o.id).join(',') + `|${ed.tool}`;
      if (key !== lastKey) {
        lastKey = key;
        unlocked = false;
        open = false;
      }
      refresh();
    };
    return { el, update: trackedUpdate, dispose() {
      pop.remove();
      document.removeEventListener('pointerdown', onDoc, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onLayout);
      window.removeEventListener('scroll', onLayout, true);
    } };
  });
  register('polygon', t('Ecken'), () => ed.tool === 'polygon' || ed.sel.some((o) => o.shape.kind === 'polygon'), () => {
    const fSides = numInput('small', plain(['sides'], (v) => ed.updateShapes('polygon', { sides: Math.max(3, Math.min(64, Math.round(v))) })), t('Anzahl Ecken'), formula('sides'));
    const starBtn = h('button', { class: 'toggle', title: t('Stern'), onclick: () => ed.updateShapes('polygon', { star: !starBtn.classList.contains('on') }) }, t('Stern'));
    const el = h('span', { class: 'field' }, h('label', {}, t('Ecken'), fSides), starBtn);
    return { el, update() {
      const poly = ed.sel.find((o) => o.shape.kind === 'polygon');
      el.hidden = !(poly || ed.tool === 'polygon');
      const pv = poly && poly.shape.kind === 'polygon' ? poly.shape : { sides: ed.polySides, star: ed.polyStar };
      bindField(fSides, 'sides', String(pv.sides), (o) => o.shape.kind === 'polygon'); starBtn.classList.toggle('on', pv.star);
    } };
  });
  register('text', t('Textleiste'), () => !!ed.selTexts().length || ed.tool === 'text', (context, available) => {
    const textError = h('span', { id: `${context.instanceId}-text-error`, role: 'status' });
    let invalidControl: HTMLElement | null = null;
    const clearTextError = () => {
      invalidControl?.removeAttribute('aria-invalid');
      invalidControl?.removeAttribute('aria-describedby');
      invalidControl = null;
      textError.textContent = '';
    };
    const showTextError = (control: HTMLElement, message: string) => {
      clearTextError();
      invalidControl = control;
      control.setAttribute('aria-invalid', 'true');
      control.setAttribute('aria-describedby', textError.id);
      textError.textContent = message;
      // The toolbar scrolls and the error sat at its end: keep it next to the offending control.
      control.after(textError);
      textError.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    };
    const commitTextChange = (control: HTMLElement, patch: Parameters<typeof ed.updateTexts>[0]) => {
      clearTextError();
      return ed.updateTexts(patch, (message) => showTextError(control, message));
    };
    const fontPicker = createFontPicker(ed, {
      initial: fontNames,
      current: () => { const ts = ed.selTexts(); return ts.length ? (ts[0].shape as TextShape).font : ed.textDefaults.font; },
      commit: (family) => {
        if (!available()) return;
        ed.updateTexts({ font: family });
        void requestLocalFonts().then((ok) => { if (ok && available()) refreshFonts(); });
      },
      openManager: () => { if (available()) void openFontManager(ed); },
      // Browser: Schriftzugriff schon beim Öffnen der Liste anstoßen (Nutzer-Geste → Rückfrage erscheint),
      // damit die Auswahl danach echte Schriften lädt statt still bei Roboto zu bleiben.
      onOpen: async () => {
        if (hasFontManager() || !available()) return;
        if (await requestLocalFonts() && available()) refreshFonts();
      },
    });
    // Fehlende Schrift (#233): Roboto springt still ein — Warnung mit Weg zum Font-Manager
    const fbWarn = h('button', {
      type: 'button', class: 'fontpick-fallback', hidden: true,
      title: '',
      // Desktop öffnet den Font-Manager, Browser fordert den Schriftzugriff an (Manager gibt es nur in der App).
      onclick: async () => {
        if (!available()) return;
        if (hasFontManager()) { void openFontManager(ed); return; }
        const st = await localFontStatus();
        if (st === 'unsupported') {
          ed.hint = t('Dieser Browser gibt keine installierten Schriften frei — Chrome oder Edge verwenden (Desktop-App geht immer).');
        } else if (!(await requestLocalFonts())) {
          ed.hint = st === 'denied'
            ? t('Schriftzugriff ist blockiert — in den Website-Einstellungen (Schloss-Symbol) erlauben und erneut wählen.')
            : t('Schriftzugriff wurde nicht erteilt — Text bleibt bei Roboto.');
        } else refreshFonts();
        ed.emit('tool');
      },
    }) as HTMLButtonElement;
    pickers.add(fontPicker);
    // A rejected size must not install a binding or snapshot: validate the evaluated size first.
    const sizeProblem = (v: number): string | null => {
      const ts = ed.selTexts();
      if (ts.length !== 1) return null;
      try {
        emboldenOffset((ts[0].shape as TextShape).embolden, Math.max(0.1, v));
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    const fSize: HTMLInputElement = numInput('small', plain(['size'], (v) => v > 0 && commitTextChange(fSize, { size: v })), t('Schriftgröße (mm)'), formula('size', {
      validate: sizeProblem,
      onInvalid: (message) => showTextError(fSize, message),
    }), LEN);
    const fHs = numInput('small', (v) => ed.updateTexts({ hSpace: v }), t('Zeichenabstand (mm)'), undefined, LEN);
    const fVs = numInput('small', (v) => ed.updateTexts({ vSpace: v }), t('Zeilenabstand (mm)'), undefined, LEN);
    const tog = (label: string, key: 'bold' | 'italic' | 'upper' | 'rtl', title: string) => {
      const b = h('button', { class: 'toggle', title }, label);
      b.addEventListener('click', () => ed.updateTexts({ [key]: !b.classList.contains('on') } as Partial<TextShape>)); return b;
    };
    const bBold = tog(t('F'), 'bold', t('Fett')); bBold.style.fontWeight = '700';
    const bItal = tog(t('K'), 'italic', t('Kursiv')); bItal.style.fontStyle = 'italic';
    const bUp = tog('AB', 'upper', t('Großbuchstaben'));
    const bRtl = tog(t('RTL'), 'rtl', t('Schreibrichtung rechts-nach-links (Hebräisch/Arabisch, Best-Effort)'));
    const alignBtns = (['left', 'center', 'right'] as const).map((a) => {
      const b = iconBtn(a === 'left' ? 'alignTextL' : a === 'center' ? 'alignTextC' : 'alignTextR', a === 'left' ? t('Ausrichtung links') : a === 'center' ? t('Ausrichtung mittig') : t('Ausrichtung rechts'), () => ed.updateTexts({ align: a }));
      b.classList.add('toolbar-text-align'); b.dataset.align = a; return b;
    });
    const bWeld = h('button', { class: 'toggle', title: t('Buchstaben schweißen: überlappende Zeichen zu einer Kontur verschmelzen') }, t('Schweißen'));
    bWeld.addEventListener('click', () => ed.updateTexts({ weld: !bWeld.classList.contains('on') }));
    const bOnPath = h('button', { class: 'toggle', title: t('Text folgt der gewählten Form (Text und eine Form auswählen)'), onclick: () => ed.applyPathToText() }, t('Auf Pfad'));
    const fPOff = numInput('small', (v) => ed.updateTextPath({ offset: v }), t('Verschiebung entlang der Kurve (mm)'), undefined, LEN);
    const fPDist = numInput('small', (v) => ed.updateTextPath({ dist: v }), t('Abstand der Grundlinie zur Kurve (mm)'), undefined, LEN);
    const bPFlip = h('button', { class: 'toggle', title: t('Text auf die andere Seite der Kurve legen') }, t('Seite|Text auf Pfad'));
    bPFlip.addEventListener('click', () => ed.updateTextPath({ flip: !bPFlip.classList.contains('on') }));
    const bPOff = h('button', { class: 'toggle', title: t('Text wieder gerade setzen'), onclick: () => ed.removePathFromText() }, t('Lösen'));
    const bVar = h('button', { class: 'toggle', title: t('Variabler Text: Platzhalter wie %# (Seriennummer), %Y (Jahr) oder %0 (CSV-Spalte) ersetzen') }, t('Variabel'));
    bVar.addEventListener('click', () => {
      const on = !bVar.classList.contains('on'); ed.updateTexts({ vt: on ? { offset: 0 } : undefined });
      if (on && !ed.selTexts().some((o) => /%/.test((o.shape as TextShape).text)))
        (ed.hint = t('Variabler Text an. Platzhalter wie %# in den Text schreiben; Übersicht unter „Variabler Text …“.')), ed.emit('tool');
    });
    const fVtOff = numInput('small', (v) => ed.updateTexts({ vt: { offset: Math.round(v) } }), t('Versatz: wird zur aktuellen Nummer addiert'));
    const bVtDlg = h('button', { class: 'toggle', title: t('Nummer, CSV-Datei und Platzhalter'), onclick: () => openVarTextDialog(ed) }, '…');
    const vtProps = h('span', { class: 'field' }, h('label', {}, t('Versatz|Variabler Text'), fVtOff), bVtDlg);
    const fMaxW = numInput('small', plain(['maxW'], (v) => ed.updateTexts({ maxW: Math.max(0, v) })), t('Höchstbreite (mm): breitere Zeilen werden gestaucht (mit „Verkleinern“ verkleinert, mit „Umbrechen“ umbrochen), 0 = aus'), formula('maxW'), LEN);
    const fMaxH = numInput('small', plain(['maxH'], (v) => ed.updateTexts({ maxH: Math.max(0, v) })), t('Höchsthöhe (mm): ein höherer Textblock wird gleichmäßig verkleinert, 0 = aus'), formula('maxH'), LEN);
    let emboldenUnit: NonNullable<TextShape['embolden']>['unit'] = 'percent';
    const bEmboldenUnit = h('button', { class: 'toggle', title: t('Einheit wechseln: % der Schriftgröße oder mm') }, '%');
    const fEmbolden: HTMLInputElement = numInput('small', (value) => commitTextChange(fEmbolden, {
      embolden: { value, unit: emboldenUnit },
    }), t('Konturverstärkung pro Kante, 0 = aus'), undefined, {
      onInvalid: () => showTextError(fEmbolden, t('Gib für die Konturverstärkung eine gültige Zahl ab 0 ein.')),
    });
    bEmboldenUnit.onclick = () => {
      const unit = emboldenUnit === 'percent' ? 'mm' : 'percent';
      // The switch preserves geometry per object: convert each text with its own size.
      commitTextChange(bEmboldenUnit, (shape) => ({ embolden: convertEmboldenUnit(shape.embolden, shape.size, unit) }));
    };
    const dismissTextError = () => { if (invalidControl) clearTextError(); };
    fSize.addEventListener('input', dismissTextError);
    fEmbolden.addEventListener('input', dismissTextError);
    const bShrink = h('button', { class: 'toggle', title: t('Text in Rahmen einpassen: zu breiten Text gleichmäßig verkleinern statt stauchen') }, t('Verkleinern|Text einpassen'));
    bShrink.addEventListener('click', () => ed.updateTexts({ fit: bShrink.classList.contains('on') ? undefined : 'shrink' }));
    const bWrap = h('button', { class: 'toggle', title: t('Textrahmen: Zeilen an der Max. Breite umbrechen, die Höhe wächst mit (Rahmen auch mit dem Textwerkzeug aufziehen)'), onclick: () => ed.toggleTextWrap() }, t('Umbrechen|Textrahmen'));
    const pathProps = h('span', { class: 'field' }, h('label', {}, t('Versatz'), fPOff), h('label', {}, t('Abstand|Text auf Pfad'), fPDist), bPFlip, bPOff);
    const el = h('div', { class: 'field' },
      h('span', { icon: 'text', class: 'icon-inline', style: 'color: var(--muted)', title: t('Textleiste') }),
      h('label', {}, t('Schrift'), fontPicker.el), fbWarn, h('label', {}, t('Höhe'), fSize), bBold, bItal, bUp, bRtl, ...alignBtns, sep(),
      h('label', {}, t('Abst. H'), fHs), h('label', {}, 'V', fVs), sep(),
      h('label', {}, t('Max. Breite'), fMaxW), h('label', {}, t('Max. Höhe'), fMaxH),
      h('label', {}, t('Konturverstärkung'), fEmbolden), bEmboldenUnit, bShrink, bWrap, sep(),
      bWeld, bOnPath, pathProps, bVar, vtProps, textError);
    let textSelection = '';
    return { el, dispose() { pickers.delete(fontPicker); fontPicker.close(); }, update() {
      const ts = ed.selTexts(), tx = ts.length ? ts[0].shape as TextShape : ed.textDefaults;
      const selection = ts.map((o) => o.id).join(',');
      if (selection !== textSelection) {
        dismissTextError();
        textSelection = selection;
      }
      el.classList.toggle('group-disabled', !ts.length && ed.tool !== 'text');
      if (!available()) fontPicker.close();
      // Ersatzschrift-Hinweis (#233): nur bei Auswahl; null = Schrift lädt noch (refresh kommt via onFontLoaded → emit('sel'))
      const fb = ts.length ? isFallbackFont(tx.font, tx.bold, tx.italic) : null;
      fbWarn.hidden = fb !== true;
      if (fb === true) {
        fbWarn.title = t('Schrift „{font}“ ist nicht installiert — Text wird mit Roboto gezeichnet (Klick: Schriften öffnen)', { font: tx.font });
        fbWarn.textContent = t('Roboto statt „{font}“', { font: tx.font });
      }
      fontPicker.sync(tx.font); bindField(fSize, 'size', fmtLen(tx.size), (o) => o.shape.kind === 'text');
      setVal(fHs, fmtLen(tx.hSpace)); setVal(fVs, fmtLen(tx.vSpace));
      bBold.classList.toggle('on', tx.bold); bItal.classList.toggle('on', tx.italic); bUp.classList.toggle('on', tx.upper); bRtl.classList.toggle('on', !!tx.rtl);
      alignBtns.forEach((b) => b.classList.toggle('on', b.dataset.align === tx.align)); bWeld.classList.toggle('on', !!tx.weld);
      const tvt = ts.length ? (ts[0].shape as TextShape).vt : undefined;
      bVar.classList.toggle('on', !!tvt); bVar.hidden = !ts.length; vtProps.hidden = !tvt;
      if (tvt) setVal(fVtOff, String(tvt.offset));
      bindField(fMaxW, 'maxW', fmtLen(ts.length ? (ts[0].shape as TextShape).maxW ?? 0 : 0), (o) => o.shape.kind === 'text');
      bindField(fMaxH, 'maxH', fmtLen(ts.length ? (ts[0].shape as TextShape).maxH ?? 0 : 0), (o) => o.shape.kind === 'text');
      emboldenUnit = tx.embolden?.unit ?? 'percent';
      setVal(fEmbolden, String(tx.embolden?.value ?? 0));
      const unitLabel = emboldenUnit === 'mm' ? 'mm' : '%';
      bEmboldenUnit.textContent = unitLabel;
      bEmboldenUnit.setAttribute('aria-label', `${unitLabel}: ${bEmboldenUnit.title}`);
      bShrink.classList.toggle('on', ts.length > 0 && (ts[0].shape as TextShape).fit === 'shrink');
      bWrap.classList.toggle('on', ts.length > 0 && (ts[0].shape as TextShape).fit === 'wrap');
      bOnPath.hidden = !ed.canApplyPathToText();
      const tp = ts.length ? (ts[0].shape as TextShape).path : undefined;
      pathProps.hidden = !tp;
      if (tp) { setVal(fPOff, fmtLen(tp.offset)); setVal(fPDist, fmtLen(tp.dist)); bPFlip.classList.toggle('on', tp.flip); }
    } };
  });
  register('nodes', t('Knoten-Lasso'), () => ed.tool === 'node' && !!ed.sel.length, () => {
    const nodeBtn = (label: string, title: string, f: () => void) => h('button', { class: 'toggle', title, onclick: f }, label);
    const info = h('span', { class: 'muted' });
    const lasso = nodeBtn(t('Knoten-Lasso'), t('Lasso statt Rahmen für Knoten und Anfasser; Alt zieht auch direkt über einer Komponente'), () => { ed.nodeLasso = !ed.nodeLasso; ed.emit('tool'); });
    const el = h('div', { class: 'field' }, info, lasso,
      nodeBtn(t('Gerade'), t('Segmente zwischen den ausgewählten Knoten in Geraden umwandeln (L)'), () => ed.setSegmentType(false)),
      nodeBtn(t('Kurve'), t('Segmente zwischen den ausgewählten Knoten in Kurven umwandeln (C)'), () => ed.setSegmentType(true)),
      nodeBtn(t('Ecke'), t('Ausgewählte Knoten zu Ecken machen, Anfasser entfernen (E)'), () => ed.setNodeType(false)),
      nodeBtn(t('Glatt'), t('Ausgewählte Knoten glätten (S)'), () => ed.setNodeType(true)),
      nodeBtn(t('Löschen'), t('Ausgewählte Knoten löschen (Entf)'), () => ed.deleteNodes()),
      nodeBtn(t('Ecken …'), t('Ausgewählte Ecken runden, innen runden oder fasen'), () => editorDialogs?.corner()));
    return { el, update() {
      el.hidden = ed.tool !== 'node'; el.classList.toggle('group-disabled', !ed.sel.length);
      lasso.setAttribute('aria-pressed', String(ed.nodeLasso)); lasso.classList.toggle('active', ed.nodeLasso);
      const nn = ed.nodeSelCount, ns = ed.nodeTargets().reduce((n, o) => n + ed.segmentSelection(o).size, 0);
      info.textContent = [tn('{n} Knoten|one', '{n} Knoten', nn), tn('{n} Segment', '{n} Segmente', ns), tn('{n} Objekt', '{n} Objekte', ed.nodeTargets().length)].join(' · ');
    } };
  });
  register('pencil', t('Freihand'), () => ed.tool === 'pencil', () => {
    const tolerance = h('input', { type: 'number', min: 0.001, max: 100, step: 0.01, 'aria-label': t('Freihandtoleranz in Millimetern'), style: 'width: 7ch' });
    tolerance.addEventListener('change', () => {
      const v = tolerance.valueAsNumber;
      if (Number.isFinite(v) && v >= 0.001 && v <= 100) { ed.pencilTolerance = v; ed.saveToolOptions(); refresh(); }
      else tolerance.value = String(ed.pencilTolerance);
    });
    const closed = h('input', { type: 'checkbox' });
    closed.addEventListener('change', () => { ed.pencilClosed = closed.checked; ed.saveToolOptions(); refresh(); });
    const el = h('span', { class: 'field' }, h('label', {}, t('Anpassungstoleranz (mm)'), tolerance), h('label', { class: 'check' }, closed, t('Geschlossener Pfad')));
    return { el, update() { el.hidden = ed.tool !== 'pencil'; setVal(tolerance, String(ed.pencilTolerance)); closed.checked = ed.pencilClosed; } };
  });
  register('arc', t('Bogen'), () => ed.tool === 'arc', (context) => {
    const mode = h('select', { id: context.id('arc-mode'), title: t('Modus: Mitte–Radius–Winkel oder drei Punkte'), onchange: () => ed.setArcOptions({ mode: mode.value === '3point' ? '3point' : 'center' }) },
      h('option', { value: 'center' }, t('Mitte–Radius–Winkel')), h('option', { value: '3point' }, t('3-Punkt')));
    const direction = h('select', { id: context.id('arc-direction'), title: t('Richtung: wählt im Mitte-Modus den Komplementärbogen, im 3-Punkt-Modus kehrt sie die Knotenreihenfolge um'), onchange: () => ed.setArcOptions({ cw: direction.value === 'cw' }) },
      h('option', { value: 'ccw' }, t('Gegen den Uhrzeigersinn')), h('option', { value: 'cw' }, t('Im Uhrzeigersinn')));
    const el = h('span', { class: 'field arcbar', id: context.id('arcbar') }, h('label', {}, t('Bogen'), mode), h('label', {}, t('Richtung'), direction));
    return { el, update() {
      el.hidden = ed.tool !== 'arc';
      if (document.activeElement !== mode) mode.value = ed.arcMode;
      if (document.activeElement !== direction) direction.value = ed.arcCw ? 'cw' : 'ccw';
    } };
  });
  register('shaper', t('Form erkennen'), () => ed.tool === 'shaper', () => {
    const recognize = h('input', { type: 'checkbox' });
    recognize.addEventListener('change', () => { ed.shaperRecognize = recognize.checked; ed.saveToolOptions(); ed.shaperRebuild(); refresh(); });
    const shaperNum = (get: () => number, min: number, max: number, aria: string, set: (v: number) => void) => {
      const input = h('input', { type: 'number', min, max, step: 0.1, 'aria-label': aria, style: 'width: 7ch' });
      input.addEventListener('change', () => {
        const v = input.valueAsNumber;
        if (Number.isFinite(v) && v >= min && v <= max) { set(v); ed.shaperRebuild(); refresh(); }
        else input.value = String(get());
      }); return input;
    };
    const close = shaperNum(() => ed.shaperCloseGap, 0.2, 20, t('Schließabstand in Millimetern'), (v) => { ed.shaperCloseGap = v; ed.saveToolOptions(); });
    const smooth = shaperNum(() => ed.shaperSmoothing, 0, 20, t('Glättung in Millimetern'), (v) => { ed.shaperSmoothing = v; ed.saveToolOptions(); });
    const tolerance = shaperNum(() => ed.shaperTolerance, 0.2, 20, t('Schnittbreite in Millimetern'), (v) => { ed.shaperTolerance = v; ed.saveToolOptions(); });
    const pick = h('select', { 'aria-label': t('Formvorschlag der letzten Geste') });
    pick.addEventListener('change', () => { const s = ed.shaperEdit; if (!s || !ed.shaperEditValid()) return; s.pick = pick.value as ShaperKind | 'freehand'; ed.shaperRebuild(); });
    const el = h('span', { class: 'field' }, h('label', { class: 'check' }, recognize, t('Form erkennen')), h('label', {}, t('Schließen (mm)'), close), h('label', {}, t('Glättung (mm)'), smooth), h('label', {}, t('Schnittbreite (mm)'), tolerance), pick);
    return { el, update() {
      el.hidden = ed.tool !== 'shaper'; recognize.checked = ed.shaperRecognize;
      setVal(close, String(ed.shaperCloseGap)); setVal(smooth, String(ed.shaperSmoothing)); setVal(tolerance, String(ed.shaperTolerance));
      const sk = ed.shaperEditValid() ? ed.shaperEdit : null;
      pick.hidden = !sk || sk.op === 'union' || sk.op === 'subtract';
      if (sk && !pick.hidden && document.activeElement !== pick) {
        const key = [...sk.cands.map((c) => `${c.kind}:${shaperName(c)}`), 'freehand'].join('|');
        if (pick.dataset.key !== key) { pick.replaceChildren(...sk.cands.map((c) => h('option', { value: c.kind }, shaperName(c))), h('option', { value: 'freehand' }, t('Freihand'))); pick.dataset.key = key; }
        if (pick.value !== sk.pick) pick.value = sk.pick;
      }
    } };
  });
  register('image', t('Anpassen …'), () => !!ed.selImages().length, () => {
    const info = h('span', { class: 'muted' });
    const cropBtns = [
      h('button', { class: 'toggle', title: t('Bild auf den Rahmen der gewählten Form zuschneiden'), onclick: () => { if (ed.selImages().length === 1 && ed.sel.length > 1) ed.cropImageSel(false); } }, t('Zuschneiden')),
      h('button', { class: 'toggle', title: t('Nur das Innere der gewählten geschlossenen Formen vom Bild behalten'), onclick: () => { if (ed.selImages().length === 1 && ed.sel.length > 1) ed.cropImageSel(true); } }, t('Maske')),
    ];
    const el = h('div', { class: 'field' }, h('span', { icon: 'image', class: 'muted icon-inline' }), info,
      h('button', { class: 'toggle', title: t('Helligkeit, Kontrast, Gamma, Schärfen, Bildmodus'), onclick: () => editorDialogs?.adjust() }, t('Anpassen …')),
      h('button', { class: 'toggle', title: withShortcut(t('Bild in Vektoren umwandeln'), 'trace'), onclick: () => editorDialogs?.trace() }, t('Nachzeichnen …')),
      h('button', { class: 'toggle', title: t('Hintergrund freistellen: ähnliche Farben werden transparent und nicht gelasert'), onclick: () => openBackgroundDialog(ed) }, t('Freistellen …')), ...cropBtns);
    return { el, update() {
      const imgs = ed.selImages(); el.hidden = !imgs.length;
      cropBtns.forEach((b) => (b.hidden = !(imgs.length === 1 && ed.sel.length > 1)));
      if (imgs.length) {
        const o = imgs[0], s = o.shape as ImageShape, L = ed.imgOutput(o.layer), g = outputGrid(s, o.m, L.interval);
        info.textContent = imgs.length > 1 ? t('{n} Bilder', { n: imgs.length }) : t('{pxW} × {pxH} px → {cols} × {rows} Punkte ({dpi} DPI)', { pxW: s.pxW, pxH: s.pxH, cols: g.cols, rows: g.rows, dpi: Math.round(25.4 / L.interval) });
      }
    } };
  });
  register('barcode', t('QR-Code'), () => !!ed.selBarcodes().length, () => {
    const info = h('span', { class: 'muted' });
    const el = h('div', { class: 'field' }, h('span', { icon: 'qr', class: 'muted icon-inline' }), info,
      h('button', { class: 'toggle', title: t('Inhalt, Größe und Einstellungen ändern (Doppelklick)'), onclick: () => {
        const o = ed.selBarcodes()[0]; if (!o) return;
        if (o.shape.kind === 'barcode' && o.shape.type !== 'qr') openBarcodeDialog(ed, o); else openQrDialog(ed, o);
      } }, t('Bearbeiten …')));
    return { el, update() {
      const qrs = ed.selBarcodes(); el.hidden = !qrs.length;
      if (qrs.length) { const q = qrs[0].shape as BarcodeShape; info.textContent = qrs.length > 1 ? t('{n} Codes', { n: qrs.length }) : `${q.type === 'qr' ? t('QR-Code') : LINEAR_NAMES[q.type]}${q.vt ? ` (${t('variabel')})` : ''}`; }
    } };
  });
  register('generator', t('Parameter …'), () => !!ed.selGens().length, () => {
    const info = h('span', { class: 'muted' }), icon = h('span', { icon: 'gear', class: 'muted icon-inline' });
    const el = h('div', { class: 'field' }, icon, info,
      h('button', { class: 'toggle', title: t('Parameter ändern, die Kontur wird neu berechnet (Doppelklick)'), onclick: () => ed.selGens()[0] && ed.onGenEdit?.(ed.selGens()[0]) }, t('Parameter …')),
      h('button', { class: 'toggle', title: withShortcut(t('In gewöhnliche Pfade umwandeln; die Parameter gehen verloren'), 'tolines'), onclick: () => ed.convertSelToPath() }, t('In Pfade umwandeln')));
    return { el, update() {
      const gens = ed.selGens(); el.hidden = !gens.length;
      if (gens.length) { const gs = gens[0].shape as GenShape; info.textContent = gens.length > 1 ? t('{n} Bauteile', { n: gens.length }) : genLabel(gs); const gi = getGenerator(gs.gen)?.icon ?? ''; setIcon(icon, ICONS[gi] ? gi : 'gear'); }
    } };
  });
  const groups = controls.map((control) => ({ id: control.id.replace('control:', 'options:'), label: control.label, kind: 'section' as const, items: [{ kind: 'control' as const, id: control.id }] }));
  const names = ['geometry', 'pencil', 'arc', 'shaper', 'nodes', 'image', 'barcode', 'generator', 'rectangle', 'polygon'];
  const bar = (id: string, label: string, lane: number, features: string[]) => ({
    id, label, items: features.map((name) => ({ kind: 'group' as const, id: `options:${name}` })),
    layout: { placement: { kind: 'dock' as const, edge: 'top' as const, lane, order: 0 }, orientation: 'horizontal' as const, rows: 1, columns: 1 },
  });
  return {
    definitions: { groups, bars: [bar('numbar', t('Eigenschaftenleiste'), 1, names), bar('textbar', t('Textleiste'), 2, ['text'])] },
    controls,
    dispose() {
      if (disposed) return;
      disposed = true; ++fontRequest; unsubscribeFonts();
      for (const instance of [...instances]) instance.dispose();
      if (dialogs.get(ed) === editorDialogs) dialogs.delete(ed);
    },
  };
}
