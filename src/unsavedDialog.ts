// Rückfrage beim Schließen eines Projekts mit ungespeicherten Änderungen: Verwerfen, Abbrechen oder Speichern.
import { t } from './i18n';
import { h, showDialog } from './dom';

export type UnsavedChoice = 'save' | 'discard' | 'cancel';

/** Dialog zeigen; Esc oder Schließen ohne Wahl zählt als Abbrechen (es wird nie versehentlich verworfen). */
export function askUnsavedChanges(name: string): Promise<UnsavedChoice> {
  return new Promise((resolve) => {
    let choice: UnsavedChoice = 'cancel';
    const pick = (c: UnsavedChoice) => () => {
      choice = c;
      dlg.close();
    };
    const save = h('button', { class: 'btn primary', onclick: pick('save') }, t('Speichern'));
    const dlg = h(
      'dialog',
      { class: 'offset-dialog unsaved-dialog', 'aria-labelledby': 'unsaved-title' },
      h('h3', { id: 'unsaved-title' }, t('Ungespeicherte Änderungen')),
      h('p', {}, t('„{name}“ hat ungespeicherte Änderungen. Vor dem Schließen speichern?', { name })),
      h(
        'div',
        { class: 'dialog-buttons' },
        h('button', { class: 'btn', onclick: pick('discard') }, t('Verwerfen')),
        h('button', { class: 'btn', onclick: pick('cancel') }, t('Abbrechen')),
        save,
      ),
    ) as HTMLDialogElement;
    showDialog(dlg, () => resolve(choice));
    // Enter speichert (sicherste Wahl), nicht „Verwerfen“
    (save as HTMLElement).focus();
  });
}

/** Der Teil des Editors, den das Schließen braucht (eigene Schnittstelle, damit es ohne Oberfläche testbar bleibt) */
interface CloseEditor<T extends { changed?: boolean }> {
  tabs: T[];
  tabIndex: number;
  updateChanged(): void;
  tabTitle(tab: T): string;
  switchTab(i: number): void;
  closeTab(i: number): void;
}

/**
 * Tab i schließen. Bei ungespeicherten Änderungen erst fragen:
 * Speichern (schließt nur, wenn wirklich gespeichert wurde, z. B. nicht bei abgebrochenem Speichern-Dialog),
 * Verwerfen (schließt ohne Speichern) oder Abbrechen (Tab bleibt offen).
 * Liefert true, wenn der Tab geschlossen wurde.
 */
export async function closeTabConfirmed<T extends { changed?: boolean }>(
  ed: CloseEditor<T>,
  i: number,
  ask: (name: string) => Promise<UnsavedChoice>,
  save: () => Promise<boolean>,
): Promise<boolean> {
  const tab = ed.tabs[i];
  if (!tab) return false;
  if (i === ed.tabIndex) ed.updateChanged();
  if (tab.changed) {
    const choice = await ask(ed.tabTitle(tab));
    if (choice === 'cancel') return false;
    if (choice === 'save') {
      // saveProject speichert den aktiven Tab
      const at = ed.tabs.indexOf(tab);
      if (at < 0) return false;
      if (at !== ed.tabIndex) ed.switchTab(at);
      if (!(await save())) return false;
    }
  }
  const at = ed.tabs.indexOf(tab);
  if (at < 0) return false;
  ed.closeTab(at);
  return true;
}
