// Send a suggested firmware change (Fix.send) to the controller: only after the person confirms it,
// with the commands to undo it shown first and logged afterwards. Shared by the Laser Setup wizard
// and the axis calibration dialog.
import { machine } from './machine';
import type { Fix } from './setup';
import { t } from './i18n';
import { confirmAsync } from './confirmDialog';

/** Ask, then send fix.send line by line. Returns true when the commands were sent. */
export async function sendFirmwareFix(fix: Fix): Promise<boolean> {
  if (!fix.send?.length || machine.running || !machine.connected) return false;
  const msg =
    t('Diese Befehle werden an die Steuerung gesendet und dort dauerhaft gespeichert:') + '\n\n' + fix.send.join('\n') +
    (fix.undo ? '\n\n' + t('Zurücknehmen lässt sich die Änderung mit:') + '\n' + fix.undo.join('\n') : '') + '\n\n' + t('Jetzt senden?');
  if (!(await confirmAsync(msg))) return false;
  // The prompt really waits now: check the machine state again before sending
  if (machine.running || !machine.connected) return false;
  // FluidNC: Stand vor dem Speichern sichern (Laser → FluidNC → Konfiguration → Sicherungen)
  if (fix.send.some((l) => l.startsWith('$CD=')) && machine.fluid)
    (await import('./fluidncDialog')).addBackup(machine.fluid.text, machine.fluid.file, t('vor „{fix}“', { fix: fix.label }));
  for (const l of fix.send) await machine.send(l);
  if (fix.undo) machine.log(t('Zum Zurücknehmen: {cmds}', { cmds: fix.undo.join(' · ') }));
  await new Promise((r) => setTimeout(r, 300));
  return true;
}
