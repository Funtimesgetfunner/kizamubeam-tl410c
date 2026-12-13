// Ja/Nein-Rückfrage als eigener Dialog statt window.confirm.
// In der Desktop-App ersetzt das Dialog-Plugin window.confirm durch eine async-Funktion: `if (!confirm(…)) return`
// prüft dort ein Promise (immer „wahr“) und fragt gar nichts. Deshalb überall confirmAsync verwenden (siehe
// scripts/check-no-confirm.mjs).
import { h, showDialog } from './dom';
import { t } from './i18n';

export interface ConfirmOptions {
  /** Beschriftung des Bestätigen-Knopfs (Vorgabe: „OK“) */
  ok?: string;
  /** Beschriftung des Abbrechen-Knopfs (Vorgabe: „Abbrechen“) */
  cancel?: string;
  /** Welcher Knopf bei Enter gewählt ist (Vorgabe: ok, wie bei window.confirm) */
  focus?: 'ok' | 'cancel';
}

type Handler = (message: string, opts: ConfirmOptions) => boolean | Promise<boolean>;
let handler: Handler | null = null;
/** Nur für Tests: beantwortet Rückfragen ohne Dialog (null stellt den Dialog wieder her). */
export function setConfirmHandler(h: Handler | null) {
  handler = h;
}

/** Rückfrage zeigen; Esc oder Schließen ohne Wahl zählt als Abbrechen. Zeilenumbrüche (\n) bleiben erhalten. */
export function confirmAsync(message: string, opts: ConfirmOptions = {}): Promise<boolean> {
  if (handler) return Promise.resolve(handler(message, opts));
  return new Promise((resolve) => {
    let answer = false;
    const pick = (v: boolean) => () => {
      answer = v;
      dlg.close();
    };
    const ok = h('button', { class: 'btn primary', onclick: pick(true) }, opts.ok ?? t('OK'));
    const cancel = h('button', { class: 'btn', onclick: pick(false) }, opts.cancel ?? t('Abbrechen'));
    const dlg = h(
      'dialog',
      { class: 'offset-dialog confirm-dialog', role: 'alertdialog', 'aria-label': message.split('\n').find((l) => l.trim()) ?? '' },
      h('p', { class: 'confirm-message' }, message),
      h('div', { class: 'dialog-buttons' }, cancel, ok),
    ) as HTMLDialogElement;
    showDialog(dlg, () => resolve(answer));
    (opts.focus === 'cancel' ? cancel : ok).focus();
  });
}
