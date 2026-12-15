// Schriften-Dropdown mit Hover-Vorschau für das Textwerkzeug (Prototyp).
// Ersetzt das native <select> (dessen OS-Liste keine Hover-Events liefert) durch eine eigene Popup-Liste:
// Hover oder Pfeiltasten zeigen die Schrift transient auf den gewählten Texten, erst Klick/Enter übernimmt
// permanent (mit Undo-Snapshot). Die Vorschau erzeugt keinen Verlaufseintrag und kein Autosave — sie schreibt
// direkt auf Formen/textDefaults und löst nur emit('sel') aus (reicht für Neuzeichnen, siehe onFontLoaded).
//
// Die Vorschau wartet auf die Konturschrift. Ist die Systemschrift nicht lesbar,
// wird direkt der Roboto-Ersatz gezeigt, ohne Zwischenbild mit der Browserschrift.
import { h } from './dom';
import type { Editor } from './editor';
import { t } from './i18n';
import { fontFavorites } from './fontCatalog';
import { linkGoogleCss } from './fontManager';
import { loadFont } from './fonts';
import { scheduleStartPoints } from './startPoints';
import { textLayout, textOutline } from './geom';
import type { TextShape } from './model';
import { closeEditorMenu } from './contextMenu';

const MANAGE = '\u0000manage';
/** Zeilen, die diese Familie im eigenen Schnitt zeigen, sobald sie im Dokument verfügbar ist */
function previewFace(row: HTMLElement, family: string) {
  const apply = (fam: string) => (row.style.fontFamily = `"${fam}", sans-serif`);
  // Lokal installierte Schrift (Systemschrift): ohne Netz-Request direkt nutzbar.
  try {
    if (document.fonts.check(`16px "${family}"`)) {
      apply(family);
      return;
    }
  } catch {
    /* weiter mit Lazy-Loading */
  }
  // Google-Font: CSS verlinken (kommt async nach); Systemschriften fallen oben raus und erzeugen keinen Request.
  void Promise.race([
    document.fonts.load(`16px "${family}"`),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 1500)),
  ])
    .then((faces) => (faces.length ? apply(family) : (linkGoogleCss(family), apply(family))))
    .catch(() => (linkGoogleCss(family), apply(family)));
}

export interface FontPicker {
  /** Button-Element für die Werkzeugleiste */
  el: HTMLButtonElement;
  /** Anzeige auf die Modell-Schrift synchronisieren (aus dem UI-refresh) */
  sync(font: string): void;
  /** Schriftliste neu aufbauen (wenn sich installierte Schriften ändern) */
  rebuild(names: string[]): void;
  /** Popup schließen (Vorschau wird dabei zurückgenommen) */
  close(): void;
}

export function createFontPicker(
  ed: Editor,
  opts: { initial: string[]; current: () => string; commit: (family: string) => void; openManager: () => void;
    /** Wird beim Öffnen des Popups aufgerufen (z. B. um im Browser den Schriftzugriff anzustoßen). */
    onOpen?: () => void | Promise<void> },
): FontPicker {
  let names = opts.initial;
  const btn = h('button', {
    type: 'button', class: 'fontpick-btn', title: t('Schriftart'),
    'aria-haspopup': 'listbox', 'aria-expanded': 'false',
  }) as HTMLButtonElement;
  const label = h('span', { class: 'fontpick-label' });
  const chev = h('span', { class: 'fontpick-chev' }, '▾');
  btn.append(label, chev);

  let pop: HTMLElement | null = null;
  let rows: HTMLButtonElement[] = [];
  let io: IntersectionObserver | null = null;
  /** Modell-Stand bei Popup-Öffnung (zum Zurücknehmen der Vorschau) */
  let pre: { fonts: Map<TextShape, string>; defaultsFont: string } | null = null;
  let previewed: string | null = null;
  let committedAtOpen = '';
  let disposers: (() => void)[] = [];
  /** Touch-Geräte haben kein Hover: Tap übernimmt dort direkt (Vorschau nicht möglich) */
  let touchMode = false;
  /** Suchfeld und Zeilen-Container (bleiben beim Filtern bestehen, nur Zeilen werden neu gebaut) */
  let search: HTMLInputElement | null = null;
  let listEl: HTMLDivElement | null = null;
  /** Fehlende Modell-Schrift bei Öffnung (wird ggf. als erste Zeile gezeigt) */
  let missingHeld: string | null = null;
  // Erst nach einer kurzen Ruhepause laden, damit Scrollen keine Vorschauen auslöst.
  const PREVIEW_IDLE_MS = 120;
  let hoverTimer: ReturnType<typeof setTimeout> | null = null;
  let previewRequest = 0;
  let committing = false;
  /** Läuft gerade eine Berechtigungs-Rückfrage? Der Browser nimmt dafür den Fensterfokus, das darf das Popup nicht schließen. */
  let permPending = false;
  const cancelPreview = () => {
    previewRequest++;
    committing = false;
    if (hoverTimer !== null) {
      clearTimeout(hoverTimer);
      hoverTimer = null;
    }
  };
  const cancelHover = () => { if (!committing) cancelPreview(); };

  const selTexts = () => ed.selTexts();

  const setDisplay = (font: string) => {
    label.textContent = font;
    label.style.fontFamily = `"${font}", sans-serif`;
  };

  /** Vorschau und Übernahme prüfen, bevor die Schrift auf Modell-Objekte geschrieben wird. */
  const applyFont = async (family: string, request: number, commit = false) => {
    const original = pre?.fonts;
    if (!original || (!commit && previewed === family)) return;
    const texts = selTexts().map((o) => o.shape as TextShape);
    if (texts.length !== original.size || texts.some((text) => !original.has(text))) return;
    try {
      const styles = texts.length ? texts : [ed.textDefaults];
      await Promise.all(styles.map(({ bold, italic }) => loadFont(family, bold, italic)));
      if (request !== previewRequest) return;
      const selected = selTexts();
      if (selected.length !== texts.length || selected.some((o, i) => o.shape !== texts[i])) return;
      // Auch korrekt geladene Fonts können beim Formen einzelner Texte scheitern.
      // Erst an Kopien prüfen, damit die Zeichenroutine nie die kaputte Vorschau sieht.
      for (const text of texts) {
        const candidate = { ...text, font: family };
        if (!textOutline(candidate)) return;
        textLayout(candidate);
      }
    } catch (error) {
      if (request === previewRequest) {
        console.warn('Schriftprüfung fehlgeschlagen:', family, error);
        if (commit) {
          ed.hint = t('Schrift „{font}“ konnte für diesen Text nicht verwendet werden.', { font: family });
          ed.emit('tool');
        }
      }
      return;
    }
    if (commit) {
      close();
      opts.commit(family);
      return;
    }
    previewed = family;
    if (texts.length) for (const text of texts) {
      text.font = family;
      ed.touch(text);
    }
    else ed.textDefaults.font = family;
    ed.emit('sel');
    // Andere Schrift, andere Kontur: mit Overlay neu planen (entprellt, wie jede Geometrieänderung).
    scheduleStartPoints(ed);
    setDisplay(family);
  };

  /** Modell auf den Öffnungs-Stand zurücksetzen (transient, ohne Snapshot) */
  const restore = () => {
    if (!pre || previewed === null) return;
    previewed = null;
    for (const [text, font] of pre.fonts) {
      text.font = font;
      ed.touch(text);
    }
    ed.textDefaults.font = pre.defaultsFont;
    ed.emit('sel');
    scheduleStartPoints(ed);
    setDisplay(opts.current());
  };

  const dispose = () => {
    disposers.forEach((d) => d());
    disposers = [];
    io?.disconnect();
    io = null;
    cancelPreview();
    permPending = false;
    pop?.remove();
    pop = null;
    search = null;
    listEl = null;
    missingHeld = null;
    rows = [];
    btn.setAttribute('aria-expanded', 'false');
  };

  const close = () => {
    if (!pop) return;
    restore();
    dispose();
    pre = null;
    if (btn.isConnected) btn.focus({ preventScroll: true });
  };

  /** Permanent übernehmen: erst Vorschau zurücknehmen (Undo-Basis!), dann committen */
  const commitAndClose = async (family: string) => {
    if (!pop) return;
    cancelPreview();
    const request = previewRequest;
    committing = true;
    await applyFont(family, request, true);
    if (request === previewRequest) close();
  };

  const markActive = (row: HTMLButtonElement | null) => {
    rows.forEach((r) => r.classList.toggle('active', r === row));
  };

  /** Nur die zuletzt angesteuerte Zeile darf die Vorschau anwenden. */
  const requestPreview = (family: string) => {
    if (committing) return;
    cancelPreview();
    const request = previewRequest;
    hoverTimer = setTimeout(() => {
      hoverTimer = null;
      void applyFont(family, request);
    }, PREVIEW_IDLE_MS);
  };

  const onRowEnter = (family: string) => {
    if (committing) return;
    const row = rows.find((r) => r.dataset.family === family) ?? null;
    markActive(row);
    row?.focus({ preventScroll: true });
    if (family === MANAGE || (row?.dataset.missing && family === committedAtOpen)) {
      cancelPreview();
      restore();
    } else requestPreview(family);
  };

  const buildRows = (parent: HTMLElement, list: string[], missing: string | null) => {
    // Favoriten nur aus der (ggf. gefilterten) Anzeige-Liste, nicht aus dem Gesamtbestand.
    const lower = new Set(list.map((f) => f.toLowerCase()));
    const favs = fontFavorites().filter((f) => lower.has(f.toLowerCase()));
    const mk = (family: string, miss = false) => {
      const b = h('button', {
        type: 'button', role: 'option', class: 'fontpick-row' + (miss ? ' missing' : ''),
        'data-family': family, 'aria-selected': String(family === committedAtOpen),
        onmouseenter: () => {
          if (!touchMode) onRowEnter(family);
        },
        onclick: () => {
          if (family === MANAGE) {
            restore();
            dispose();
            pre = null;
            opts.openManager();
            return;
          }
          void commitAndClose(family);
        },
      }, h('span', {}, family)) as HTMLButtonElement;
      if (miss) b.dataset.missing = '1';
      io!.observe(b);
      rows.push(b);
      return b;
    };
    if (missing) parent.append(mk(missing, true));
    if (favs.length) {
      parent.append(h('div', { class: 'fontpick-group', role: 'presentation' }, t('Favoriten')));
      favs.forEach((f) => parent.append(mk(f)));
      parent.append(h('div', { class: 'fontpick-group', role: 'presentation' }, t('Alle Schriften')));
    }
    list.forEach((f) => parent.append(mk(f)));
    parent.append(h('div', { class: 'fontpick-group', role: 'presentation' }, '…'));
    parent.append(mk(MANAGE));
    const man = rows[rows.length - 1];
    man.replaceChildren(h('span', {}, t('Weitere Schriften …')));
  };

  const firstFontRow = () =>
    rows.find((r) => r.dataset.family !== MANAGE && !r.dataset.missing) ?? null;

  /** Zeilen nach Suchfeld filtern (Favoriten/fehlende Zeile/MANAGE bleiben erhalten, passend gefiltert) */
  const refilter = () => {
    if (!pop || !listEl) return;
    cancelPreview();
    const q = (search?.value ?? '').trim().toLowerCase();
    const shown = q ? names.filter((f) => f.toLowerCase().includes(q)) : names;
    io?.disconnect();
    rows = [];
    listEl.replaceChildren();
    buildRows(listEl, shown, missingHeld && (!q || missingHeld.toLowerCase().includes(q)) ? missingHeld : null);
    markActive(firstFontRow());
  };

  const searchKey = (e: KeyboardEvent) => {
    // Fokus liegt im Suchfeld: Tippen bleibt Tippen, nur Steuer-Tasten werden bedient.
    if (e.key === 'Escape') {
      e.preventDefault();
      if (search && search.value) {
        search.value = '';
        refilter();
      } else close();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const fam = (document.activeElement === search ? firstFontRow() : null)?.dataset.family
        ?? rows.find((r) => r.classList.contains('active'))?.dataset.family;
      if (fam && fam !== MANAGE) void commitAndClose(fam);
      else if (fam === MANAGE) onRowEnter(MANAGE);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const ends = rows.filter((r) => r.dataset.family !== MANAGE && !r.dataset.missing);
      const pick = e.key === 'ArrowDown' ? ends[0] : ends[ends.length - 1];
      if (pick?.dataset.family) onRowEnter(pick.dataset.family);
    }
  };

  const keydown = (e: KeyboardEvent) => {
    // Tastatur gehört dem Popup, solange es offen ist (wie im Editor-Kontextmenü).
    e.stopImmediatePropagation();
    if (!pop) return;
    if (e.key === 'Tab') {
      // Die fokussierte Zeile ist maßgeblich, auch wenn ihre Vorschau noch lädt.
      e.preventDefault();
      const family = rows.find((row) => row === document.activeElement)?.dataset.family;
      if (family && family !== MANAGE) void commitAndClose(family);
      else close();
      return;
    }
    if (e.target === search) {
      searchKey(e);
      return;
    }
    const cur = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = rows.length;
      const next = rows[(cur + (e.key === 'ArrowDown' ? 1 : -1) + n) % n];
      if (next) onRowEnter(next.dataset.family!);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const fam = rows[cur]?.dataset.family;
      if (fam === MANAGE) {
        restore();
        dispose();
        pre = null;
        opts.openManager();
      } else if (fam) void commitAndClose(fam);
    } else if (e.key.length === 1) {
      // Anfangsbuchstaben-Sprung wie im nativen Dropdown.
      const hit = rows.find((r) => (r.dataset.family ?? '').toLowerCase().startsWith(e.key.toLowerCase()));
      if (hit) onRowEnter(hit.dataset.family!);
    }
  };

  const open = () => {
    if (pop) {
      close();
      return;
    }
    closeEditorMenu();
    committedAtOpen = opts.current();
    pre = {
      fonts: new Map(selTexts().map((o) => {
        const text = o.shape as TextShape;
        return [text, text.font];
      })),
      defaultsFont: ed.textDefaults.font,
    };
    previewed = null;
    rows = [];
    pop = h('div', { class: 'fontpick-pop', role: 'listbox',
      onscroll: cancelHover, onmouseleave: cancelHover });
    io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const b = e.target as HTMLButtonElement;
          io!.unobserve(b);
          if (b.dataset.family && b.dataset.family !== MANAGE && !b.dataset.missing) previewFace(b, b.dataset.family);
        }
      },
      { root: pop },
    );
    const lower = new Set(names.map((f) => f.toLowerCase()));
    missingHeld = committedAtOpen && !lower.has(committedAtOpen.toLowerCase()) ? committedAtOpen : null;
    search = h('input', {
      type: 'search', class: 'font-search', placeholder: t('Schrift suchen …'),
      role: 'searchbox', 'aria-label': t('Schrift suchen …'), onmouseenter: cancelHover,
    }) as HTMLInputElement;
    listEl = h('div', { class: 'fontpick-list' }) as HTMLDivElement;
    pop.append(search, listEl);
    buildRows(listEl, names, missingHeld);
    search.addEventListener('input', refilter);
    document.body.append(pop);
    const r = btn.getBoundingClientRect();
    pop.style.minWidth = `${Math.max(220, r.width)}px`;
    pop.style.left = `${Math.max(4, Math.min(r.left, innerWidth - pop.offsetWidth - 4))}px`;
    pop.style.top = `${r.bottom + 4}px`;
    if (r.bottom + 4 + pop.offsetHeight > innerHeight - 4)
      pop.style.top = `${Math.max(4, r.top - 4 - pop.offsetHeight)}px`;
    btn.setAttribute('aria-expanded', 'true');
    touchMode = matchMedia('(hover: none)').matches;
    const outside = (e: PointerEvent) => {
      if (!pop || pop.contains(e.target as Node) || btn.contains(e.target as Node)) return;
      close();
    };
    const onResize = () => close();
    // Die Berechtigungs-Rückfrage des Browsers nimmt den Fokus, ohne dass der Nutzer den Editor verlässt.
    const onBlur = () => { if (!permPending) close(); };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', keydown, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('blur', onBlur);
    disposers = [
      () => document.removeEventListener('pointerdown', outside, true),
      () => document.removeEventListener('keydown', keydown, true),
      () => window.removeEventListener('resize', onResize),
      () => window.removeEventListener('blur', onBlur),
    ];
    const start = rows.find((x) => x.dataset.family === committedAtOpen && !x.dataset.missing) ?? firstFontRow() ?? rows[0];
    if (start) {
      markActive(start);
      start.scrollIntoView({ block: 'nearest' });
    }
    search?.focus({ preventScroll: true });
    // Schriftzugriff anstoßen; solange die Rückfrage läuft, bleibt das Popup auch bei Fokusverlust offen.
    const pending = opts.onOpen?.();
    if (pending) {
      permPending = true;
      void pending.finally(() => { permPending = false; });
    }
  };

  btn.addEventListener('click', open);
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      open();
    }
  });

  setDisplay(opts.current());

  return {
    el: btn,
    sync: (font: string) => setDisplay(font),
    rebuild: (list: string[]) => {
      // Listen-Refresh nach `refreshFonts` feuert auch ohne neue Schriften: dann nichts tun.
      if (list.length === names.length && list.every((f, i) => f === names[i])) return;
      names = list;
      // Offenes Popup nicht schließen (sonst verschwindet es beim Öffnen sofort, weil der
      // Schriftzugriff-Request die Liste neu lädt) — Zeilen in place neu aufbauen, Suchfilter bleibt.
      if (pop) refilter();
    },
    close,
  };
}
