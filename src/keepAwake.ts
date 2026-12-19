// Prevents automatic OS sleep/hibernation (and optionally display sleep) while a laser job is
// running or the laser is moving. Opt-in via Edit -> Settings -> Machines and services -> Laser.

export type KeepAwakeMode = 'off' | 'system' | 'display';

export const KEEP_AWAKE_KEY = 'kizamubeam.keepAwake';

export function parseKeepAwakeMode(raw: string | null | undefined): KeepAwakeMode {
  return raw === 'system' || raw === 'display' ? raw : 'off';
}

export function keepAwakeMode(): KeepAwakeMode {
  try {
    return parseKeepAwakeMode(localStorage.getItem(KEEP_AWAKE_KEY));
  } catch {
    return 'off';
  }
}

const isDesktop = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export async function syncKeepAwakeToBackend(mode: KeepAwakeMode = keepAwakeMode()): Promise<void> {
  if (!isDesktop()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('machine_set_keep_awake', { mode });
  } catch {
    /* Non-fatal: laser operation must never be blocked if power request setup fails. */
  }
}

export function setKeepAwakeMode(mode: KeepAwakeMode): void {
  const valid = parseKeepAwakeMode(mode);
  try {
    if (valid === 'off') localStorage.removeItem(KEEP_AWAKE_KEY);
    else localStorage.setItem(KEEP_AWAKE_KEY, valid);
  } catch {
    /* Session preference only. */
  }
  void syncKeepAwakeToBackend(valid);
}
