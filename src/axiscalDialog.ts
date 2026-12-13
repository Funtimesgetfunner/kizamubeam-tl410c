// Dialog "Calibrate axes": laser a measuring pattern, enter the measured distances, get corrected steps per mm
// (written to GRBL/grblHAL/FluidNC/Marlin only after a click and a confirmation) and a squareness check.
// Preview, frame, G-code and start work like the focus test, with the pattern as its own document.
import type { Editor } from './editor';
import { h, numInput, speedInput } from './dom';
import { device, frameJob, JobSource, openPreview, saveGCode, startJob } from './laser';
import { machine } from './machine';
import { FIRMWARES } from './gcode';
import { defaultImageLayer } from './model';
import { AxisCalOptions, buildAxisCalDoc, cleanAxisCalOptions, diagonal, fitToBed, SQUARE_TOL, squareness, stepsFactor } from './axiscal';
import { distanceError, distanceOk, emptyFacts, Facts, Fix, machineFacts, readSettings, stepsFix } from './setup';
import { sendFirmwareFix } from './firmwareFix';
import { dec, t } from './i18n';
import { displaySpeedUnit } from './units';

const KEY = 'kizamubeam.axiscal';

function load(): AxisCalOptions {
  try {
    return cleanAxisCalOptions(JSON.parse(localStorage.getItem(KEY) ?? 'null'));
  } catch {
    return cleanAxisCalOptions(null);
  }
}
function save(o: AxisCalOptions) {
  try {
    localStorage.setItem(KEY, JSON.stringify(o));
  } catch {
    /* nicht speicherbar */
  }
}

const r3 = (v: number) => dec(String(Math.round(v * 1000) / 1000));

export function openAxisCalDialog(ed: Editor) {
  const o = load();
  const font = ed.textDefaults.font;
  /** Measured distances (mm); undefined = not entered yet */
  const meas: { x?: number; y?: number; ad?: number; bc?: number } = {};
  let facts: Facts = emptyFacts();
  let reading = false;
  let readError = '';
  const live: (() => void)[] = [];

  const num = (get: () => number, set: (v: number) => void, min: number, max: number, title?: string) => {
    const el = numInput('', (v) => {
      set(Math.max(min, Math.min(max, v)));
      el.value = String(get());
      update();
    }, title);
    el.value = String(get());
    return el;
  };
  const row = (label: string, el: HTMLElement, title?: string) => [h('label', { title }, label), el];
  const measInput = (key: keyof typeof meas, title: string) => {
    const el = numInput('', (v) => {
      meas[key] = v > 0 ? v : undefined;
      el.value = meas[key] !== undefined ? String(meas[key]) : '';
      update();
    }, title);
    el.value = meas[key] !== undefined ? String(meas[key]) : '';
    return el;
  };
  const connBtn = (label: string, onclick: () => void, title?: string) => {
    const b = h('button', { class: 'btn small', title, onclick }, label) as HTMLButtonElement;
    live.push(() => (b.disabled = !machine.connected || machine.running || reading));
    return b;
  };

  const form = h('div', { class: 'form' });
  const steps = h('ol', { class: 'ft-steps' });
  const measBox = h('div', { class: 'form' });
  const results = h('div', { class: 'setup-findings' });
  const info = h('div', { class: 'note' });
  const startBtn = h('button', { class: 'btn primary', title: t('Test an den verbundenen Laser senden'), onclick: () => startJob(ed, source()) }, t('Starten')) as HTMLButtonElement;

  const render = () => {
    form.replaceChildren(
      h('div', { class: 'form-title sub' }, t('Messmuster')),
      ...row(t('Abstand in X (mm)'), num(() => o.lenX, (v) => (o.lenX = v), 20, 3000), t('Von Kreuzmitte A bis Kreuzmitte B. Je länger, desto genauer.')),
      ...row(t('Abstand in Y (mm)'), num(() => o.lenY, (v) => (o.lenY = v), 20, 3000), t('Von Kreuzmitte A bis Kreuzmitte C. Je länger, desto genauer.')),
      ...row(t('Kreuzgröße (mm)'), num(() => o.cross, (v) => (o.cross = v), 2, 50)),
      h('button', {
        class: 'btn small', title: t('Größtes Muster, das mit 10 mm Rand auf das Bett passt'),
        onclick: () => (Object.assign(o, fitToBed(o, ed.doc.bed)), render()),
      }, t('An Bett anpassen')),
      h('div', { class: 'form-title sub' }, t('Laser')),
      ...row(`${t('Geschwindigkeit')} (${displaySpeedUnit()})`, speedInput('', () => o.speed, (v) => ((o.speed = v), update()), t('Geschwindigkeit'))),
      ...row(t('Leistung (%)'), num(() => o.power, (v) => (o.power = v), 0, 100, t('So wenig, dass feine, gut sichtbare Linien entstehen: Dünne Linien lassen sich genauer messen.'))),
      h('span', { class: 'checks' }, h('label', { class: 'check' },
        h('input', { type: 'checkbox', checked: o.air, onchange: (e: Event) => ((o.air = (e.target as HTMLInputElement).checked), update()) }), t('Air Assist'))),
      h('div', { class: 'form-title sub' }, t('Lage')),
      ...row(t('Position X (mm)'), num(() => o.x, (v) => (o.x = v), -10000, 10000), t('Untere linke Ecke des Musters in Maschinenkoordinaten. Gilt bei „Starten ab: Absolut“; sonst bestimmt die Startposition die Lage.')),
      ...row(t('Position Y (mm)'), num(() => o.y, (v) => (o.y = v), -10000, 10000)),
      h('span', { class: 'checks' }, h('label', { class: 'check' },
        h('input', { type: 'checkbox', checked: o.labels, onchange: (e: Event) => ((o.labels = (e.target as HTMLInputElement).checked), update()) }), t('Kreuze mit A–D beschriften'))),
    );
    steps.replaceChildren(...[
      t('Ein flaches, maßhaltiges Material auflegen (Pappe verzieht sich leicht; besser Sperrholz, Acryl oder eloxiertes Aluminium) und das Muster lasern.'),
      t('Mit Messschieber oder Stahllineal von der Mitte eines Kreuzes zur Mitte des anderen messen, oder von einer Kante einer Linie zur gleichen Kante der anderen. So spielt die Schnittbreite keine Rolle.'),
      t('A–B ist der Weg in X, A–C der Weg in Y. Die Diagonalen A–D und B–C zeigen, ob X und Y rechtwinklig sind.'),
      t('Werte eintragen. Nach einer Änderung an der Steuerung das Muster noch einmal lasern und nachmessen.'),
    ].map((s) => h('li', {}, s)));
    renderMeasure();
    update();
  };

  const renderMeasure = () => {
    measBox.replaceChildren(
      h('div', { class: 'form-title sub' }, t('Gemessen')),
      ...row(t('A–B, Weg in X (mm)'), measInput('x', t('Soll: {d} mm', { d: r3(o.lenX) }))),
      ...row(t('A–C, Weg in Y (mm)'), measInput('y', t('Soll: {d} mm', { d: r3(o.lenY) }))),
      ...row(t('Diagonale A–D (mm, optional)'), measInput('ad', t('Soll: {d} mm', { d: r3(diagonal(o)) }))),
      ...row(t('Diagonale B–C (mm, optional)'), measInput('bc', t('Soll: {d} mm', { d: r3(diagonal(o)) }))),
    );
  };

  const finding = (level: 'ok' | 'info' | 'warn', title: string, text = '', fix?: Fix) => {
    const body = h('div', {}, h('div', { class: 'title' }, title), text ? h('div', { class: 'text' }, text) : null);
    if (fix?.send) body.append(h('div', { class: 'fix' }, connBtn(`${fix.label} (${fix.send.join(' · ')})`, () => void apply(fix))));
    return h('div', { class: `setup-finding ${level}` }, h('span', { class: 'icon' }, level === 'ok' ? '✓' : level === 'warn' ? '!' : 'i'), body);
  };

  async function readSteps() {
    if (!machine.connected || reading) return;
    reading = true;
    readError = '';
    update();
    try {
      facts = { ...emptyFacts(), fw: device.fw };
      await readSettings(facts, device.fw, (cmds, ms = 2500) => machine.query(cmds, ms));
      if (!machineFacts(facts).steps) readError = t('Die Steuerung hat keine Schritte je mm gemeldet.');
    } catch (e) {
      readError = String(e);
    } finally {
      reading = false;
      update();
    }
  }

  async function apply(fix: Fix) {
    if (!(await sendFirmwareFix(fix))) return;
    // The pattern was lasered with the old value: its measurements no longer apply
    delete meas.x;
    delete meas.y;
    delete meas.ad;
    delete meas.bc;
    renderMeasure();
    await readSteps();
  }

  /** What to do with a wrong axis when KizamuBeam cannot write the value itself */
  const manualText = (axis: 'x' | 'y', commanded: number, measured: number) => {
    const f = stepsFactor(commanded, measured);
    const A = axis.toUpperCase();
    switch (device.fw) {
      case 'smoothie':
        return t('In der config.txt auf der SD-Karte {key} mit {f} multiplizieren, dann die Steuerung neu starten.', { key: axis === 'x' ? 'alpha_steps_per_mm' : 'beta_steps_per_mm', f: dec(String(f)) });
      case 'ruida':
        return t('In den Herstellereinstellungen der Ruida-Steuerung (z. B. mit RDWorks) die Schrittlänge der Achse {axis} mit {f} multiplizieren.', { axis: A, f: dec(String(stepsFactor(measured, commanded))) });
      default:
        return machineFacts(facts).steps
          ? t('Die Steuerung lässt sich von hier nicht ändern. Neue Schritte je mm = alter Wert × {f}.', { f: dec(String(f)) })
          : t('Neue Schritte je mm = alter Wert × {f}. Mit „Schritte je mm lesen“ rechnet KizamuBeam den Wert aus und kann ihn bei GRBL, grblHAL, FluidNC und Marlin eintragen.', { f: dec(String(f)) });
    }
  };

  const axisResult = (axis: 'x' | 'y') => {
    const commanded = axis === 'x' ? o.lenX : o.lenY;
    const m = meas[axis];
    if (m === undefined) return null;
    const A = axis.toUpperCase();
    if (distanceOk(commanded, m)) return finding('ok', t('{axis} stimmt: {m} mm (Soll {d} mm)', { axis: A, m: r3(m), d: r3(commanded) }));
    const err = distanceError(commanded, m);
    const per100 = t('{e} % ({mm} mm auf 100 mm)', { e: (err > 0 ? '+' : '') + dec(err.toFixed(2)), mm: (err > 0 ? '+' : '') + dec(err.toFixed(2)) });
    const title = t('{axis} fährt {m} mm statt {d} mm: {err}', { axis: A, m: r3(m), d: r3(commanded), err: per100 });
    const res = stepsFix(axis, commanded, m, facts);
    if (res) {
      const old = machineFacts(facts).steps![axis];
      const text = t('Schritte je mm: {old} → {steps}.', { old: dec(String(old)), steps: dec(String(res.steps)) }) +
        (res.fix ? '' : ' ' + manualText(axis, commanded, m));
      return finding('warn', title, text, res.fix ?? undefined);
    }
    return finding('warn', title, manualText(axis, commanded, m));
  };

  const update = () => {
    save(o);
    // Only the results hold controller buttons, and they are rebuilt below
    live.length = 0;
    const test = buildAxisCalDoc(o, ed.doc.bed, font);
    const b = test.bounds;
    const outside = b.x < -0.01 || b.y < -0.01 || b.x + b.w > ed.doc.bed.w + 0.01 || b.y + b.h > ed.doc.bed.h + 0.01;
    info.replaceChildren(
      t('Etwa {w} × {h} mm. Gerät: {device}.', { w: b.w.toFixed(0), h: b.h.toFixed(0), device: device.name }),
      ...(outside ? [h('div', { class: 'warn' }, t('Der Test ragt über das Bett hinaus.'))] : []),
    );

    const mf = machineFacts(facts);
    const canRead = ['grbl', 'grblhal', 'fluidnc', 'marlin'].includes(device.fw);
    const stepsLine = h('div', { class: 'conn-row' },
      h('span', {}, mf.steps
        ? t('Schritte je mm der Steuerung: X {x}, Y {y}', { x: dec(String(mf.steps.x)), y: dec(String(mf.steps.y)) })
        : reading ? t('Frage die Steuerung …') : readError || (canRead ? t('Schritte je mm noch nicht gelesen.') : t('{fw}: Schritte je mm lassen sich von hier nicht lesen.', { fw: FIRMWARES[device.fw].label }))),
      ...(canRead ? [connBtn(t('Schritte je mm lesen'), () => void readSteps(), t('Liest die Einstellungen der Steuerung, ändert nichts'))] : []),
    );

    const out: HTMLElement[] = [stepsLine];
    for (const axis of ['x', 'y'] as const) {
      const r = axisResult(axis);
      if (r) out.push(r);
    }
    if (meas.ad !== undefined && meas.bc !== undefined) {
      // Use the measured sides where known: squareness does not depend on the steps per mm
      const sq = squareness(meas.x ?? o.lenX, meas.y ?? o.lenY, meas.ad, meas.bc);
      if (!sq) out.push(finding('warn', t('Die Diagonalen passen nicht zum Muster'), t('Bitte die Werte prüfen: A–D und B–C sollten beide etwa {d} mm sein.', { d: r3(diagonal(o)) })));
      else if (Math.abs(sq.shift) <= SQUARE_TOL) out.push(finding('ok', t('X und Y sind rechtwinklig')));
      else {
        const v = { len: r3(meas.y ?? o.lenY), mm: r3(Math.abs(sq.shift)) };
        out.push(finding('warn',
          t('X und Y stehen um {deg}° schief', { deg: dec(String(Math.abs(sq.deg))) }),
          (sq.shift > 0
            ? t('Über {len} mm in Y wandert C gegenüber A um {mm} mm nach rechts.', v)
            : t('Über {len} mm in Y wandert C gegenüber A um {mm} mm nach links.', v)) + ' ' +
            t('Das lässt sich nicht in der Steuerung einstellen: Portal ausrichten (bei zwei Y-Motoren beide Seiten gleich weit, Riemen gleich gespannt, Exzentermuttern prüfen).')));
      }
    }
    if (out.length === 1) out.push(h('p', { class: 'muted' }, t('Nach dem Lasern die gemessenen Abstände links unten eintragen.')));
    results.replaceChildren(...out);
    for (const f of live) f();
  };

  const source = (): JobSource => {
    const test = buildAxisCalDoc(o, ed.doc.bed, font);
    return {
      doc: test.doc,
      layer: (i) => test.doc.layers[i],
      imgLayer: () => defaultImageLayer(),
      name: t('Achsen kalibrieren'),
      color: (i) => (i >= 1 ? '#3070d0' : '#d05020'),
    };
  };

  // Connection and running state change the buttons that talk to the controller
  const unsub = machine.on((e) => {
    if (e.type !== 'line') for (const f of live) f();
  });

  const dlg = h('dialog', { class: 'mt-dialog' },
    h('h3', {}, t('Achsen kalibrieren')),
    h('div', { class: 'mt-body' },
      h('div', { class: 'mt-left' }, form, measBox),
      h('div', { class: 'mt-right' }, steps, results, info),
    ),
    h('div', { class: 'dialog-buttons' },
      h('button', { class: 'btn', title: t('Ablauf und Dauer ansehen'), onclick: () => openPreview(ed, source()) }, t('Vorschau')),
      h('button', { class: 'btn', title: t('Umriss des Tests abfahren'), onclick: () => frameJob(ed, false, source()) }, t('Rahmen')),
      h('button', { class: 'btn', onclick: () => saveGCode(ed, source()) }, t('G-Code speichern')),
      h('span', { style: 'flex:1' }),
      h('button', { class: 'btn', onclick: () => dlg.close() }, t('Schließen')),
      startBtn,
    ),
  );
  render();
  dlg.addEventListener('close', () => {
    unsub();
    dlg.remove();
  });
  dlg.addEventListener('keydown', (e) => e.stopPropagation());
  document.body.append(dlg);
  dlg.showModal();
}
