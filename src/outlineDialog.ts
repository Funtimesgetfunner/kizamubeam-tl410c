import type { Editor } from './editor';
import type { OutlinePreview } from './editor/outline';
import type { AreaSelectionMode } from './editor/shared';
import { h } from './dom';
import { t } from './i18n';
import { homeLayer, layerLabel, PALETTE, type Pt } from './model';
import { outlineHoleAt, outlineResult, type OutlineMode } from './outline';
import { OUTLINE_JOIN_TOL } from './outlineNetwork';
import { movableToolWindow } from './toolWindow';
import { SCALE } from './clip';
import { outlineAreaHits } from './outlineAreaSelection';

const open = new WeakSet<Editor>();

export async function openOutlineDialog(ed: Editor): Promise<void> {
  if (open.has(ed) || ed.outlinePreview || document.querySelector('dialog[open]')) return;
  open.add(ed);
  let attached = false;
  const prevHint = ed.hint;
  let busyShown = false;
  const busyTimer = setTimeout(() => {
    busyShown = true;
    ed.hint = t('Außenkontur wird berechnet …');
    ed.emit('tool');
  }, 300);
  try {
    const session = await ed.prepareOutline(OUTLINE_JOIN_TOL, true);
    if (document.querySelector('dialog[open]')) {
      clearTimeout(busyTimer);
      if (busyShown) { ed.hint = prevHint; ed.emit('tool'); }
      return;
    }
    const selected = new Set<number>();
    const keep = h('input', { type: 'checkbox', checked: true, id: 'outline-keep',title:t('Erhaltene Originale können doppelt geschnitten werden.') });
    const keepHint=h('p',{class:'note'},t('Erhaltene Originale können doppelt geschnitten werden.'));
    keep.addEventListener('change',()=>{keepHint.hidden=!keep.checked;});
    const layer = h('select', { id: 'outline-layer' }, ...PALETTE.map((_color, i) =>
      h('option', { value: String(i), selected: i === homeLayer(session.sources[0]) },
        `${layerLabel(i)} — ${ed.doc.layers[i]?.name ?? layerLabel(i)}`)));
    const toleranceNote = h('p', { class: 'note', id: 'outline-tolerance-note' }, t('Verbindet nahe Enden. Eine Änderung setzt die Inselauswahl zurück.'));
    const tolerance = h('input', { id: 'outline-tolerance', type: 'number', min: 0, max: 0.5, step: 0.01, value: String(OUTLINE_JOIN_TOL), 'aria-describedby': 'outline-tolerance-note' });
    const mode = h('select', { id: 'outline-mode' },
      h('option', { value: 'outer' }, t('Nur Außenkontur')),
      h('option', { value: 'combined' }, t('Außenkontur + Inseln')),
      h('option', { value: 'islands' }, t('Nur Inseln')));
    const pickHint = h('small', { id: 'outline-pick-hint', hidden: true },
      t('Ohne Taste: ersetzen. Umschalt: ergänzen. Strg/⌘: umschalten. Strg/⌘ + Umschalt: abwählen.'));
    const pickMode = h('select', { id: 'outline-pick-mode', 'aria-describedby': pickHint.id },
      h('option', { value: 'click' }, t('Einzelauswahl')),
      h('option', { value: 'box' }, t('Rechteck')),
      h('option', { value: 'lasso' }, t('Lasso')));
    const pending = new Set<number>();
    const approve = h('button', { class: 'btn', hidden: true, onclick: () => {
      for (const i of pending) selected.add(i);
      pending.clear(); explain(); refresh();
    } }, t('Berührte Näherungen verwenden'));
    const approximations=()=>new Set(mode.value==='outer'?[]:[...selected].filter(i=>session.plan.islandErrors?.[i]));
    const selectable=(i:number)=>!session.plan.islandErrors?.[i]||!!session.plan.approximationEligible?.[i];
    const info = h('p', { class: 'note', role: 'status', 'aria-live': 'polite' });
    const feedback = h('p', { class: 'note', role: 'status', hidden: true });
    const explain = (text = '') => { feedback.textContent = text; feedback.hidden = !text; };
    const apply = h('button', { class: 'btn primary' }, t('Anwenden'));
    const choices = h('div', { class: 'outline-choices' });
    const boxes: HTMLInputElement[] = [];
    const rows: HTMLDivElement[] = [];
    let activeIsland=-1;
    const highlightIsland=(index:number,scroll=false)=>{
      activeIsland=index;
      rows.forEach((row,i)=>{
        row.classList.toggle('outline-choice-active',i===activeIsland);
        if(i===activeIsland)row.setAttribute('aria-current','true');else row.removeAttribute('aria-current');
      });
      if(scroll)rows[index]?.scrollIntoView({block:'nearest',inline:'nearest'});
    };
    const inspect = (index: number) => {
      preview.inspected = planValid ? session.plan.holes[index]?.subs : undefined;
      ed.redraw();
    };
    const blockedHint = () => t('Diese Insel hat keine sichere geschlossene Näherung und bleibt gesperrt.');
    const repairHint = () => t('Prüfe an der markierten Stelle die Quellpfade auf Lücken, Berührungen oder doppelte Kanten.');
    const toggleIsland=(i:number, fromList = false)=>{
      highlightIsland(i,true);
      if(!planValid||mode.value==='outer')return;
      if(!selectable(i)){
        inspect(i); explain(`${blockedHint()} ${repairHint()}`); return;
      }
      if (!fromList && session.plan.islandErrors?.[i] && !selected.has(i)) {
        inspect(i); explain(t('Diese Insel ist nur als Näherung ableitbar. Wähle „Näherung verwenden“ in der Liste, wenn du sie übernehmen möchtest.')); return;
      }
      if(selected.has(i))selected.delete(i);else selected.add(i);
      pending.delete(i);
      explain();
      refresh();
    };
    let valid = true, planValid = true, applying = false, disposed = false;
    const title = h('h3', {}, t('Außenkontur und Inseln'));
    const dlg = h('dialog', { class: 'outline-dialog outline-tool-window', 'aria-labelledby': 'outline-title' });
    title.id = 'outline-title';
    const preview: OutlinePreview = {
      subs: [], holes: [], hover: -1,
      areaInput: {
        active: () => !!gesture,
        begin: (p, id, selectionMode) => {
          if (pickMode.value === 'click') return false;
          if (planValid && mode.value !== 'outer') {
            gesture = { id, selectionMode, points: [p], overflow: false };
            preview.hover = -1; preview.inspected = undefined;
            updateArea(p, id);
          }
          return true;
        },
        move: (p, id) => updateArea(p, id),
        end: (p, id) => {
          if (gesture?.id !== id) return;
          updateArea(p, id, true);
          const area = preview.area, enclose = preview.areaStyle === 'enclose', { overflow, selectionMode } = gesture;
          stopArea();
          if (overflow) { explain(t('Das Lasso ist zu lang. Wähle die Inseln in mehreren Schritten.')); return; }
          if (!area || area.length < 3) return;
          const xs = area.map(q => q.x), ys = area.map(q => q.y);
          if (Math.min(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) * ed.view.zoom < 3) return;
          const hits = outlineAreaHits(preview.holes, area, enclose);
          const before = selectionMode === 'set' ? new Set(selected) : selected;
          if (selectionMode === 'set') selected.clear();
          pending.clear();
          for (const i of hits) {
            if (selectionMode === 'remove' || (selectionMode === 'toggle' && selected.has(i))) selected.delete(i);
            else if (selectable(i)) {
              if (!session.plan.islandErrors?.[i] || before.has(i)) selected.add(i);
              else pending.add(i);
            }
          }
          explain(pending.size ? t('Berührte Näherungen sind noch nicht ausgewählt.') : '');
          refresh();
        },
        stop: id => stopArea(id),
      },
      pick: p => {
        if (!planValid || mode.value === 'outer') return;
        const i = outlineHoleAt(session.plan, p.x, p.y);
        if (i < 0) return;
        toggleIsland(i);
      },
      move: p => {
        const hover = planValid && mode.value !== 'outer' ? outlineHoleAt(session.plan, p.x, p.y) : -1;
        if (preview.hover !== hover) { preview.hover = hover; ed.redraw(); }
      },
      cancel: () => dlg.close(),
    };
    let gesture: { id: number; selectionMode: AreaSelectionMode; points: Pt[]; overflow: boolean } | undefined;
    const updateArea = (p: Pt, id: number, final = false) => {
      if (gesture?.id !== id) return;
      const points = gesture.points, a = points[0];
      if (pickMode.value === 'box') {
        preview.area = [a, { x: p.x, y: a.y }, p, { x: a.x, y: p.y }];
        preview.areaStyle = p.x >= a.x ? 'enclose' : 'cross';
      } else {
        const last = points.at(-1)!;
        const distance = Math.hypot(p.x - last.x, p.y - last.y) * ed.view.zoom;
        if (distance >= 3 || (final && distance > 0)) {
          if (points.length < 1024) points.push(p);
          else gesture.overflow = true;
        }
        preview.area = points;
      }
      ed.redraw();
    };
    const stopArea = (id?: number) => {
      if (!gesture || (id !== undefined && gesture.id !== id)) return;
      gesture = undefined; preview.area = undefined; preview.areaStyle = undefined; ed.redraw();
    };
    const refresh = () => {
      valid = planValid;
      pickMode.disabled = !planValid || mode.value === 'outer';
      pickHint.hidden = pickMode.disabled || pickMode.value === 'click';
      approve.hidden = approve.disabled = pickMode.disabled || !pending.size;
      const approved = approximations();
      boxes.forEach((box, i) => {
        box.checked = selected.has(i); box.disabled = !planValid || mode.value === 'outer' || !selectable(i);
        rows[i].classList.toggle('outline-island-selected', planValid && mode.value !== 'outer' && box.checked);
      });
      try { preview.subs = valid ? outlineResult(session.plan, selected, mode.value as OutlineMode, approved) : []; }
      catch {
        valid = false; preview.subs = [];
        info.textContent = session.plan.outerError && mode.value !== 'islands'
          ? `${t('Außenkontur gesperrt. Exakt ableitbare Inseln kannst du im Modus „Nur Inseln“ weiterhin wählen.')} ${repairHint()}`
          : t('Die gewählte Kombination ist nicht sicher ableitbar. Wähle einzelne Inseln ab und prüfe die Vorschau erneut.');
      }
      preview.removed = planValid ? session.plan.connections : [];
      preview.selected = planValid && mode.value !== 'outer' ? [...selected].flatMap(i => session.plan.holes[i].subs) : [];
      preview.approximate = planValid ? session.plan.holes.flatMap((hole, i) => session.plan.approximationEligible?.[i] ? hole.subs : []) : [];
      preview.problem = planValid ? [
        ...(session.plan.outerError ? session.plan.outer : []),
        ...session.plan.holes.flatMap((hole, i) => !selectable(i) ? hole.subs : []),
      ] : [];
      preview.problemPoints = planValid ? [
        ...(session.plan.network?.looseEnds ?? []), ...(session.plan.network?.ambiguousJoins ?? []),
      ].map(p => ({ x: p.X / SCALE, y: p.Y / SCALE })) : [];
      preview.holes = planValid && mode.value !== 'outer' ? session.plan.holes.map(hole => hole.subs) : [];
      apply.disabled = !valid || !preview.subs.length;
      if (valid) info.textContent = [
        t('{outer} Außenkonturen · {chosen}/{total} Inseln', { outer:session.plan.outer.length,chosen: mode.value === 'outer' ? 0 : selected.size, total: session.plan.holes.length }),
        mode.value === 'islands' && !selected.size ? t('Inseln auswählen.') :
          !preview.subs.length ? t('Keine geschlossene Fläche erkannt. Verbindungstoleranz prüfen.') : '',
        session.plan.connections?.length ? t('{n} Toleranzverbindungen (orange).', { n: session.plan.connections.length }) : '',
        session.plan.islandErrors?.some((bad,i)=>bad&&!session.plan.approximationEligible?.[i]) ? t('{n} gesperrt.', { n: session.plan.islandErrors.filter((bad,i)=>bad&&!session.plan.approximationEligible?.[i]).length }) : '',
        approved.size ? t('Die Auswahl enthält angenäherte Inseln.') : '',
        session.plan.network?.ambiguousJoins?.length ? t('{n} Verbindungsstellen unklar.', { n: session.plan.network.ambiguousJoins.length }) : '',
        session.plan.looseEnds ? t('{n} freie Enden.', { n: session.plan.looseEnds }) : '',
        !session.plan.outer.length && preview.problemPoints.length ? repairHint() : '',
      ].filter(Boolean).join(' ');
      ed.redraw();
    };
    const rebuildChoices = () => {
      choices.replaceChildren(); boxes.length = 0;rows.length=0;
      session.plan.holes.forEach((_hole, i) => {
        const bad = !!session.plan.islandErrors?.[i], approximate = !!session.plan.approximationEligible?.[i];
        const box = h('input', { type: 'checkbox', onchange: () => toggleIsland(i, true) });
        boxes.push(box);
        const row = h('div', {
          class: `outline-island-row ${approximate ? 'outline-island-approximate' : bad ? 'outline-island-blocked' : ''}`,
          'data-island-index': String(i),
          onpointerenter: () => inspect(i), onpointerleave: () => { if (!row.contains(document.activeElement)) inspect(-1); },
          onfocusin: () => inspect(i), onfocusout: (event: FocusEvent) => {
            if (!(event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) && !row.matches(':hover')) inspect(-1);
          },
        }, h('label', { class: 'check' }, box, t('Insel {n}', { n: i + 1 }), ` · ${approximate ? t('Näherung verwenden') : bad ? t('Gesperrt') : t('Exakt ableitbar')}`),
        bad && !approximate ? h('small', {}, blockedHint()) : null);
        rows.push(row);choices.append(row);
      });
    };
    let toleranceTimer:ReturnType<typeof setTimeout>|undefined;
    tolerance.addEventListener('input', () => {
      clearTimeout(toleranceTimer);
      stopArea(); pending.clear(); selected.clear();highlightIsland(-1); preview.hover = -1; preview.inspected = undefined; explain();
      const value = tolerance.valueAsNumber;
      planValid = valid = false;
      const numericValid=Number.isFinite(value)&&value>=0&&value<=.5;
      info.textContent=numericValid?t('Inseln werden neu berechnet …'):t('Verbindungstoleranz muss zwischen 0 und 0,5 mm liegen.');
      refresh();
      if(!numericValid)return;
      toleranceTimer=setTimeout(()=>{
        if(disposed)return;
        try{ed.updateOutline(session,value);planValid=true;rebuildChoices();}
        catch(error){planValid=false;info.textContent=error instanceof Error?error.message:String(error);}
        refresh();
      },120);
    });
    mode.addEventListener('change', () => { stopArea(); pending.clear(); preview.hover = -1; preview.inspected = undefined; explain(); refresh(); });
    pickMode.addEventListener('change', () => { stopArea(); refresh(); });
    dlg.append(title,
      h('p', { class: 'note' }, t('Inseln auf der Arbeitsfläche oder in der Liste wählen.')),
      h('div', { class: 'form' },
        h('label', { for: mode.id }, t('Ausgabemodus')), mode,
        h('label', { for: pickMode.id }, t('Inselauswahl')), pickMode,
        h('label', { for: tolerance.id }, t('Verbindungstoleranz (mm)')), tolerance,
        h('label', { for: layer.id }, t('Zielebene')), layer,
        h('label', { for: keep.id }, t('Originale behalten')), keep),
      toleranceNote,
      pickHint,
      info,
      feedback,
      h('div', { class: 'dialog-buttons' },
        h('button', { class: 'btn',title:t('Alle exakt ableitbaren Inseln wählen.'), onclick: () => { if (planValid && mode.value !== 'outer') { session.plan.holes.forEach((_h, i) => { if (!session.plan.islandErrors?.[i]) selected.add(i); }); refresh(); } } }, t('Alle exakten')),
        h('button', { class: 'btn', onclick: () => { selected.clear(); pending.clear(); explain(); refresh(); } }, t('Keine wählen')),
        approve),
      choices,
      h('div', { class: 'outline-case-legend' },
        h('span', { class: 'outline-island-selected' }, t('Auswahl')),
        h('span', { class: 'outline-case-output' }, t('Ausgabevorschau')),
        h('span', { class: 'outline-island-approximate' }, t('Näherung')),
        h('span', { class: 'outline-island-blocked' }, t('Gesperrt / offene oder unklare Stelle')),
        h('span', { class: 'outline-case-joins' }, t('Toleranzverbindung'))),
      keepHint,
      ...(session.noLaser ? [h('p', { class: 'note' }, t('Ergebnis: Nicht lasern (Quelle deaktiviert).'))] : []),
      h('div', { class: 'dialog-buttons' }, h('button', { class: 'btn', onclick: () => dlg.close() }, t('Abbrechen')), apply));
    apply.addEventListener('click', () => {
      try {
        if (apply.disabled) return;
        const approximateIslands=approximations();
        applying = true;
        ed.applyOutline(session, selected, Number(layer.value), keep.checked, !keep.checked, mode.value as OutlineMode,{islands:approximateIslands});
        dlg.close();
      } catch (error) { applying = false; info.textContent = error instanceof Error ? error.message : String(error); }
    });
    const changed = (what: string) => {
      if (!applying && (what === 'doc' || what === 'sel' || what === 'tool')) {
        dlg.close();
        ed.hint = t('Auswahl oder Quelle geändert. Außenkontur erneut öffnen.');
      }
    };
    let disposeWindow = () => {};
    const leave = () => { preview.hover = -1; ed.redraw(); };
    const cleanup = () => {
      if (disposed) return;
      stopArea();
      disposed = true; ed.off(changed); disposeWindow();
      clearTimeout(toleranceTimer);
      ed.canvas.removeEventListener('pointerleave', leave);
      if (ed.outlinePreview === preview) ed.outlinePreview = null;
      ed.canvas.style.cursor = ed.tool === 'select' ? 'default' : 'crosshair';
      open.delete(ed); dlg.remove(); ed.redraw();
    };
    dlg.addEventListener('close', cleanup);
    dlg.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); dlg.close(); }
    });
    document.body.append(dlg); dlg.show(); attached = true;
    clearTimeout(busyTimer);
    if (busyShown) { ed.hint = prevHint; ed.emit('tool'); }
    mode.focus({ preventScroll: true });
    ed.outlinePreview = preview; ed.on(changed);
    ed.canvas.addEventListener('pointerleave', leave);
    disposeWindow = movableToolWindow(dlg, title, () => {});
    rebuildChoices(); refresh();
  } catch (error) {
    ed.hint = error instanceof Error ? error.message : String(error); ed.emit('tool');
  } finally { clearTimeout(busyTimer); if (!attached) open.delete(ed); }
}
