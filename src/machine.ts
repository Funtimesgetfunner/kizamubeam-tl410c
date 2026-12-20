// Verbindung zur Maschine (FluidNC/GRBL). Die eigentliche Kommunikation läuft im Rust-Kern (src-tauri/src/machine.rs);
// hier liegen Zustand, Statusauswertung und die Befehle für die Oberfläche.
import { Device, Firmware, FIRMWARES, PreparedGCode, loadDevices, saveDevices } from './gcode';
import type { RemoteJobInfo } from './remoteBundle';
import { t, tBackend } from './i18n';
import { configText, FluidFs, OVERRIDE, overrideSteps, parseConfigFile, runCmd } from './fluidnc';
import { syncKeepAwakeToBackend } from './keepAwake';
import { parseFluidConfig } from './setup';
import { FireSession, fireLockMessage, fireRequest } from './fire';

export const isTauri = () => '__TAURI_INTERNALS__' in window;

export interface MachineStatus {
  /** Idle, Run, Hold, Jog, Alarm, Door, Home, Check, Sleep */
  state: string;
  /** Maschinenposition */
  mpos: [number, number, number] | null;
  /** Werkstückposition (Maschinenposition minus Werkstück-Nullpunkt) */
  wpos: [number, number, number] | null;
  feed: number;
  power: number;
  /** Overrides in Prozent: Vorschub, Eilgang, Leistung (GRBL/FluidNC melden sie nur ab und zu, Ov:) */
  ov: [number, number, number] | null;
  /** Aktive Eingänge, z. B. „XP“ = Endschalter X und Taster (Pn:) */
  pins: string;
  /** Zubehör: S/C Laser an, F Flood, M Mist (A:) */
  acc: string;
  /** FluidNC: Job läuft von SD-Karte oder Flash (SD:Prozent,Datei) */
  sd: { pct: number; file: string } | null;
  /** Freie Plätze: Planer-Blöcke und Empfangspuffer in Bytes (Bf:), nur wenn die Steuerung es meldet */
  bf: [number, number] | null;
}

export const emptyStatus = (): MachineStatus => ({ state: '', mpos: null, wpos: null, feed: 0, power: 0, ov: null, pins: '', acc: '', sd: null, bf: null });

export interface Progress {
  sent: number;
  acked: number;
  total: number;
  errors: number;
}

export type MachineEvent =
  | { type: 'line'; line: string; dir: 'in' | 'out' | 'info' | 'error' }
  | { type: 'status' }
  | { type: 'connection' }
  | { type: 'progress' }
  | { type: 'fire' }
  | { type: 'done'; ok: boolean; message: string }
  /** Stop was requested (also ends a continuous frame between two laps) */
  | { type: 'stop' }
  /** FluidNC-Konfiguration wurde (neu) gelesen */
  | { type: 'config' };

/** Gelesene FluidNC-Konfiguration: Pfade (axes/x/max_travel_mm …), Text für Sicherungen, Dateiname */
export interface FluidConfig {
  values: Record<string, string>;
  text: string;
  file: string;
}

/** Steuerung mit FluidNC, gefunden bei der Suche im Netzwerk */
export interface FoundController {
  host: string;
  info: string;
}

export interface PortInfo {
  name: string;
  description: string;
}

/** Klartext für FluidNC-/GRBL-Alarme und häufige Fehler */
const ALARMS: Record<string, string> = {
  '1': t('Endschalter ausgelöst, Position unsicher. Neu referenzieren (Home).'),
  '2': t('Ziel außerhalb des Arbeitsbereichs (Soft-Limit).'),
  '3': t('Zurückgesetzt während der Bewegung, Position unsicher. Neu referenzieren.'),
  '4': t('Sonde nicht im erwarteten Zustand.'),
  '5': t('Sonde hat nicht ausgelöst.'),
  '6': t('Referenzfahrt abgebrochen.'),
  '7': t('Referenzfahrt: Tür geöffnet.'),
  '8': t('Referenzfahrt: Endschalter nicht freigefahren.'),
  '9': t('Referenzfahrt: Endschalter nicht gefunden.'),
  '10': t('Referenzfahrt: Endschalter doppelt ausgelöst.'),
};
const ERRORS: Record<string, string> = {
  '1': t('Befehl ohne Buchstaben'),
  '2': t('Zahl fehlt oder ist ungültig'),
  '3': t('Unbekannter $-Befehl'),
  '9': t('Gesperrt (Alarm). Mit $X entsperren oder Home fahren.'),
  '15': t('Fahrweg außerhalb des Arbeitsbereichs'),
  '20': t('Nicht unterstützter G-Code-Befehl'),
  '22': t('Vorschub fehlt'),
  '24': t('Zwei G-Code-Befehle derselben Gruppe in einer Zeile'),
  '33': t('Ziel ungültig'),
};

export function explain(line: string): string | null {
  let m = /^ALARM:(\d+)/i.exec(line);
  if (m) return ALARMS[m[1]] ?? null;
  m = /^error:(\d+)/i.exec(line);
  if (m) return ERRORS[m[1]] ?? null;
  return null;
}

/** Werkstück-Nullpunkt in Maschinenkoordinaten; known = von der Steuerung gemeldet (WCO oder MPos und WPos zugleich) */
export interface WorkOffset {
  v: [number, number, number];
  known: boolean;
}

function statusVector(s: string): [number, number, number] | null {
  const [x, y, z] = s.split(',');
  if (!x?.trim() || !y?.trim() || ![x, y, z ?? '0'].every((v) => Number.isFinite(Number(v)))) return null;
  return [Number(x), Number(y), Number(z ?? 0)];
}

/** Statusbericht auswerten, z. B. <Idle|MPos:1.000,2.000,0.000|FS:0,0|WCO:0.000,0.000,0.000> */
export function parseStatus(line: string, prev: MachineStatus, wco: WorkOffset): MachineStatus {
  const body = line.replace(/^<|>$/g, '').split('|');
  // Pn, A und SD fehlen, wenn nichts aktiv ist; Ov und Bf bleiben bis zur nächsten Meldung
  // xTool reports `<MPos:x,y,z,a>` without a state word: keep the previous state and read every field
  const stateless = /^[MW]Pos:/.test(body[0]);
  const st: MachineStatus = { ...prev, state: stateless ? prev.state : body[0].split(':')[0], pins: '', acc: '', sd: null };
  let mpos: [number, number, number] | null = null,
    wpos: [number, number, number] | null = null;
  for (const f of stateless ? body : body.slice(1)) {
    const [k, v] = f.split(':');
    if (k === 'MPos') mpos = statusVector(v ?? '');
    else if (k === 'WPos') wpos = statusVector(v ?? '');
    else if (k === 'WCO') {
      const offset = statusVector(v ?? '');
      wco.known = offset !== null;
      if (offset) wco.v = offset;
    } else if (k === 'FS' || k === 'F') {
      const p = v.split(',').map(Number);
      st.feed = p[0] || 0;
      st.power = p[1] || 0;
    } else if (k === 'Ov') {
      const p = f.slice(3).split(',').map(Number);
      // Unknown telemetry must never become evidence of a safe 100% spindle override.
      st.ov = p.length === 3 && p.every((n) => Number.isFinite(n) && n > 0) ? [p[0], p[1], p[2]] : null;
    } else if (k === 'Pn') st.pins = v;
    else if (k === 'A') st.acc = v;
    else if (k === 'Bf') {
      const p = v.split(',').map(Number);
      st.bf = [p[0] || 0, p[1] || 0];
    } else if (k === 'SD') {
      // Dateiname kann Kommas und Doppelpunkte enthalten: nur am ersten Komma trennen
      const rest = f.slice(3);
      const i = rest.indexOf(',');
      st.sd = { pct: Number(i < 0 ? rest : rest.slice(0, i)) || 0, file: i < 0 ? '' : rest.slice(i + 1) };
    }
  }
  const o = wco.v;
  if (mpos && wpos) {
    // z. B. Smoothieware meldet beide: daraus ergibt sich der Nullpunkt
    st.mpos = mpos;
    st.wpos = wpos;
    wco.v = [mpos[0] - wpos[0], mpos[1] - wpos[1], mpos[2] - wpos[2]];
    wco.known = true;
  } else if (mpos) {
    st.mpos = mpos;
    st.wpos = [mpos[0] - o[0], mpos[1] - o[1], mpos[2] - o[2]];
  } else if (wpos) {
    st.wpos = wpos;
    st.mpos = [wpos[0] + o[0], wpos[1] + o[1], wpos[2] + o[2]];
  }
  return st;
}

/**
 * Deckt diese Zeile eine Referenzfahrt mit Z-Abdeckung ab? GRBL-Familie nur `$H`/`$HZ`
 * (`G28` fährt dort bloß eine gespeicherte Position an, referenziert nicht);
 * Marlin/Smoothie: `G28` ohne Achsbuchstaben oder mit `Z` (Kommentare zählen nicht).
 */
export function homesZ(fw: Firmware, line: string): boolean {
  const t = line.trim();
  if (fw === 'fluidnc' || fw === 'grbl' || fw === 'grblhal') return /^\$H(Z)?$/i.test(t);
  if (!/^G28(?=\s|$)/i.test(t)) return false;
  const code = t.slice(3).split(';')[0].replace(/\(.*?\)/g, '');
  return !/[XYZ]/i.test(code) || /Z/i.test(code);
}

/**
 * Position nach dieser Controller-Meldung als verloren werten: `ALARM` oder Boot-Banner
 * (Anker `^`, damit `$I`-/`M115`-Antworten nicht zurücksetzen). Marlin meldet Neustart nur mit `start`.
 */
export function losesPosition(line: string): boolean {
  const t = line.trim();
  return /^ALARM/i.test(t) || /^Grbl(?:HAL)?\s+[\w.]+/i.test(t) || /^FluidNC\s+v?[\w.\-]+/i.test(t) || /^Smoothie(?:\s|$)/i.test(t) || /^start$/i.test(t);
}

type Unlisten = () => void;

/** State of a remote host as its clients see it (sent by remoteHost.ts) */
export interface RemoteHostState {
  machine: { connected: boolean; where: string; device: string; fw: Firmware; bedW: number; bedH: number; running: boolean };
  progress: Progress | null;
  jobs: RemoteJobInfo[];
  /** Host asks before a remote job starts */
  confirm: boolean;
}

/** Connection through another KizamuBeam (Device.conn = 'remote') */
export interface RemoteLink {
  role: 'viewer' | 'operator';
  /** Name of the host computer */
  host: string;
  state: RemoteHostState | null;
}

/** Commands of the machine boundary and their names on a remote host */
const REMOTE_METHOD: Record<string, string> = {
  machine_send: 'line',
  machine_realtime: 'realtime',
  machine_pause: 'pause',
  machine_resume: 'resume',
  machine_stop: 'stop',
};

class Machine {
  private connectionGeneration = 0;
  private stopGeneration = 0;
  frameTicket(): string {
    return `${this.connectionGeneration}:${this.stopGeneration}`;
  }
  private connectedDevice = '';
  private fireConnection = -1;
  private fireFirmware: Firmware = 'grbl';
  private fireSession = 0;
  fireStartError = '';
  readonly fire = new FireSession({
    now: () => performance.now(),
    schedule: (fn, ms) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); },
    send: (line) => this.fireCall('machine_send', { line }, true),
    stop: () => this.fireCall('machine_stop', { fireSmoothie: this.fireFirmware === 'smoothie' }),
    changed: () => {
      // Keep uncertainty across reload/restart, but never synchronize it to another computer.
      try {
        if (this.fire.locked) localStorage.setItem('kizamubeam.firePending', '1');
        else localStorage.removeItem('kizamubeam.firePending');
      } catch { /* Storage can be unavailable. */ }
      this.emit({ type: 'fire' });
    },
  });
  constructor() {
    try { if (localStorage.getItem('kizamubeam.firePending')) this.fire.state = 'unknown'; } catch { /* no storage */ }
  }

  /** Fire never crosses a remote boundary or a connection generation, including late async imports. */
  private async fireCall(cmd: string, args: Record<string, unknown> = {}, activation = false) {
    const generation = this.fireConnection;
    const { invoke } = await import('@tauri-apps/api/core');
    if (!this.connected || this.remote || generation !== this.connectionGeneration) throw new Error('Fire connection changed');
    if (activation && (this.fire.state !== 'starting' || this.fire.remaining <= 0 || !this.fireOverrideSafe())) throw new Error('Fire start cancelled');
    await invoke(cmd, { ...args, fireSession: this.fireSession });
  }

  private fireOverrideSafe() {
    // These controllers multiply S by the spindle override. Never silently reset it.
    return !['grbl', 'grblhal', 'fluidnc'].includes(this.fwId) || this.status.ov?.[2] === 100;
  }

  /** Pure eligibility check shared by the panel and the dispatch boundary. */
  canStartFire(d: Device): boolean {
    return !!fireRequest(d, d.fireMaxPower, d.fireMaxSeconds) && isTauri() && this.connected && !this.remote && !this.running &&
      !this.fire.locked && this.connectedDevice === d.id && this.fwId === d.fw && this.status.state === 'Idle' && this.fireOverrideSafe();
  }

  async startFire(d: Device, power: number, seconds: number, event: Event) {
    this.fireStartError = '';
    const request = fireRequest(d, power, seconds);
    if (!event.isTrusted || !request || !this.canStartFire(d)) return false;
    // A reload must retain uncertainty. Failure here must precede every activation dispatch.
    try { localStorage.setItem('kizamubeam.firePending', '1'); }
    catch {
      this.fireStartError = t('Testfeuer nicht gestartet: Sicherheitsstatus konnte nicht gespeichert werden. Lokalen Speicher freigeben und erneut versuchen.');
      this.log(this.fireStartError, 'error');
      return false;
    }
    this.fireConnection = this.connectionGeneration;
    this.fireFirmware = d.fw;
    this.fireSession = Math.max(Date.now(), this.fireSession + 1);
    await this.fire.start(request);
    return true;
  }

  connected = false;
  connecting = false;
  /** Referenzfahrt mit Z-Abdeckung in dieser Verbindung ausgeführt (für strengen Z-Jog) */
  homed = false;
  /** Beschreibung der Verbindung, z. B. „COM3“ oder „fluidnc.local:23“ */
  where = '';
  status: MachineStatus = emptyStatus();
  private framePositionAt = -Infinity;
  private frameReportScale: number | null = null;
  private framePositionDirty = true;
  private frameCommands = 0;
  progress: Progress | null = null;
  /** Geschätzte Zeiten je Zeile des laufenden Jobs */
  jobTimes: Float64Array | null = null;
  jobStarted = 0;
  /** Laufender Auftrag ist eine Rahmenfahrt (keine Fortschrittsanzeige) */
  jobIsFrame = false;
  private wco: WorkOffset = { v: [0, 0, 0], known: false };
  /** Firmware der aktuellen Verbindung */
  fw = FIRMWARES.fluidnc;
  /** Firmware-Schlüssel zu `fw` (für protokollabhängige Erkennung, z. B. Referenzfahrt) */
  fwId: Firmware = 'fluidnc';
  /** Konfiguration der verbundenen FluidNC-Steuerung (nach dem Verbinden still gelesen); null = unbekannt */
  fluid: FluidConfig | null = null;
  /** Job, der auf der Steuerung von SD-Karte oder Flash läuft (FluidNC meldet SD: im Status) */
  storedJob: { file: string; started: number; seen: boolean; aborted?: boolean } | null = null;
  /** Set while connected through another KizamuBeam; then the host runs the laser */
  remote: RemoteLink | null = null;
  private listeners = new Set<(e: MachineEvent) => void>();
  /** Läuft gerade eine Abfrage (query), gehen die Antworten an sie; quiet = nicht in die Konsole */
  private capture: { fn: (line: string) => void; quiet: boolean } | null = null;
  private queryChain: Promise<unknown> = Promise.resolve();
  private unlisten: Unlisten[] = [];

  on(fn: (e: MachineEvent) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(e: MachineEvent) {
    this.listeners.forEach((f) => f(e));
  }
  log(line: string, dir: 'in' | 'out' | 'info' | 'error' = 'info') {
    this.emit({ type: 'line', line, dir });
  }

  get busy() {
    return !!this.progress;
  }

  /** Ein Job läuft, gesendet von hier oder von SD-Karte/Flash der Steuerung (or on the remote host) */
  get running() {
    return !!this.progress || !!this.storedJob || !!this.remote?.state?.machine.running;
  }

  /** Command of the machine boundary, or the same request to the remote host */
  private async call(cmd: string, args: Record<string, unknown> = {}, opts: { fireMotion?: boolean } = {}) {
    const { invoke } = await import('@tauri-apps/api/core');
    if (this.fire.locked && cmd !== 'machine_stop') {
      // Joggen mit eingeschaltetem Laser (LightBurn-Verhalten): nur explizite
      // Fahrbefehle aus dem Bewegen-Panel während aktivem Feuer (starting/firing).
      // Nach Stopp (unknown) bleibt alles gesperrt bis zur Bestätigung am Gerät.
      const motion = this.fire.state !== 'unknown' &&
        ((cmd === 'machine_send' && opts.fireMotion === true) || (cmd === 'machine_realtime' && args.byte === 0x85));
      if (!motion) throw new Error(fireLockMessage());
    }
    if (!this.remote) return invoke(cmd, args);
    const method = REMOTE_METHOD[cmd];
    if (!method) throw new Error(t('Über einen anderen KizamuBeam nicht möglich.'));
    return invoke('remote_request', { method, params: args });
  }

  /** Request to the remote host (job_submit, job_start, frame, jobs …) */
  async remoteRequest<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.remote) throw new Error(t('Nicht verbunden.'));
    const { invoke } = await import('@tauri-apps/api/core');
    try {
      return await invoke<T>('remote_request', { method, params });
    } catch (e) {
      throw new Error(tBackend(String(e)));
    }
  }

  /** Apply the host's state: firmware for commands, running job */
  private applyRemoteState() {
    const st = this.remote?.state;
    if (!st) return;
    this.fw = FIRMWARES[st.machine.fw] ?? FIRMWARES.fluidnc;
    this.fwId = st.machine.fw;
    if (st.progress && !this.progress) this.progress = st.progress;
    if (!st.machine.running && this.progress && !st.progress) {
      this.progress = null;
      this.jobTimes = null;
      this.jobIsFrame = false;
    }
  }

  private onRemoteEvent(e: string, d: unknown) {
    const link = this.remote;
    if (!link) return;
    if (e === 'state') {
      link.state = d as RemoteHostState;
      this.applyRemoteState();
      this.emit({ type: 'progress' });
      this.emit({ type: 'connection' });
    } else if (e === 'role') {
      link.role = d === 'viewer' ? 'viewer' : 'operator';
      this.log(link.role === 'viewer' ? t('Der Host hat diesem Rechner die Rolle „Zuschauer“ gegeben.') : t('Der Host hat diesem Rechner die Rolle „Bediener“ gegeben.'));
      this.emit({ type: 'connection' });
    } else if (e === 'machine_closed') {
      this.log(t('Der Host hat die Verbindung zum Laser verloren.') + (d ? ` ${tBackend(String(d))}` : ''), 'error');
    } else if (e === 'notice') {
      this.log(String(d));
    } else if (e === 'error') {
      this.log(tBackend(String(d)), 'error');
    }
  }

  async ports(): Promise<PortInfo[]> {
    if (!isTauri()) return [];
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<PortInfo[]>('machine_ports');
  }

  private async listen() {
    if (this.unlisten.length) return;
    const { listen } = await import('@tauri-apps/api/event');
    this.unlisten.push(
      await listen<string>('machine-line', (e) => this.onLine(e.payload)),
      await listen<Progress>('machine-progress', (e) => {
        this.progress = e.payload;
        this.emit({ type: 'progress' });
      }),
      await listen<{ ok: boolean; message: string }>('machine-done', (e) => {
        const frame = this.jobIsFrame;
        this.progress = null;
        this.jobTimes = null;
        this.jobIsFrame = false;
        this.emit({ type: 'progress' });
        if (!frame || !e.payload.ok) this.emit({ type: 'done', ok: e.payload.ok, message: tBackend(e.payload.message) });
      }),
      await listen<{ e: string; d: unknown }>('remote-event', (e) => this.onRemoteEvent(e.payload.e, e.payload.d)),
      await listen<string>('machine-closed', (e) => {
        ++this.connectionGeneration;
        this.framePositionAt = -Infinity;
        this.framePositionDirty = true;
        this.connected = false;
        if (this.fire.locked) void this.fire.stop();
        this.remote = null;
        this.progress = null;
        this.fluid = null;
        this.storedJob = null;
        this.status = emptyStatus();
        if (e.payload) this.log(tBackend(e.payload), 'error');
        this.log(t('Verbindung getrennt.'));
        this.emit({ type: 'connection' });
      }),
    );
  }

  private onLine(line: string) {
    // Marlin: Antwort auf M114 („X:10.00 Y:20.00 Z:0.00 E:0.00 Count …“)
    const m114 = /^X:(-?[\d.]+)\s*Y:(-?[\d.]+)(?:\s*Z:(-?[\d.]+))?/.exec(line);
    if (m114) {
      const p: [number, number, number] = [+m114[1], +m114[2], +(m114[3] ?? 0)];
      // M114 meldet Werkstückkoordinaten; einen G92-Versatz verrät Marlin nicht (wco bleibt unbekannt)
      this.status = { ...this.status, mpos: p, wpos: p };
      this.framePositionAt = Number.isFinite(p[0]) && Number.isFinite(p[1]) ? performance.now() : -Infinity;
      this.emit({ type: 'status' });
      return;
    }
    if (line.startsWith('<')) {
      this.status = parseStatus(line, this.status, this.wco);
      const reported = (key: string) => statusVector(line.match(new RegExp(`(?:<|\\|)${key}:([^|>]+)`))?.[1] ?? '');
      const hasPosition = reported('WPos') || (reported('MPos') && this.wco.known);
      this.framePositionAt = this.status.state === 'Idle' && hasPosition ? performance.now() : -Infinity;
      // Jog-Fahrten während aktiven Feuers sind erlaubt (LightBurn-Verhalten);
      // jeder andere Weg aus Idle (Run, Alarm, …) oder ein unsicherer Override stoppt.
      const jogging = this.status.state === 'Jog';
      if (this.fire.locked && this.fire.state !== 'unknown' && ((!jogging && this.status.state !== 'Idle') || !this.fireOverrideSafe())) void this.fire.stop();
      // Alarm heißt Positionsverlust (auch nach $X-Entsperrung neu referenzieren)
      if (this.status.state.startsWith('Alarm')) {
        this.homed = false;
        this.wco.known = false;
        this.framePositionDirty = true;
      }
      this.trackStoredJob();
      this.emit({ type: 'status' });
      return;
    }
    const isErr = /^(error|alarm)/i.test(line);
    if ((isErr || losesPosition(line)) && this.fire.locked && this.fire.state !== 'unknown') void this.fire.stop();
    // Alarm oder Controller-Neustart: Referenz ist verloren (wird beim nächsten Homing neu gesetzt)
    if (losesPosition(line)) {
      this.homed = false;
      this.wco.known = false;
      this.framePositionAt = -Infinity;
      this.framePositionDirty = true;
    }
    if (this.capture) {
      const capture = this.capture;
      capture.fn(line);
      if (capture.quiet) return;
    }
    const why = explain(line);
    this.log(why ? `${line}  (${why})` : line, isErr ? 'error' : 'in');
  }

  /** Verbinden; `home` = danach referenzieren (Standard: Einstellung des Geräts) */
  async connect(d: Device, home = d.homeOnConnect) {
    if (this.fire.locked) return this.log(fireLockMessage(), 'error');
    if (!isTauri()) {
      this.log(t('Die Maschinenanbindung gibt es nur in der Desktop-App.'), 'error');
      return;
    }
    if (this.connected || this.connecting) return;
    this.connecting = true;
    this.framePositionAt = -Infinity;
    this.framePositionDirty = true;
    this.wco = { v: [0, 0, 0], known: false };
    this.homed = false;
    this.emit({ type: 'connection' });
    try {
      await this.listen();
      await syncKeepAwakeToBackend();
      const { invoke } = await import('@tauri-apps/api/core');
      if (d.conn === 'remote') return await this.connectRemote(d);
      const netPort = d.fw === 'ruida' ? (d.ruidaPort || 50200) : d.conn === 'ws' ? d.wsPort : d.tcpPort;
      const where = d.conn === 'serial' ? d.port : `${d.fw === 'ruida' ? 'udp://' : d.conn === 'ws' ? 'ws://' : ''}${d.host}:${netPort}`;
      this.log(t('Verbinde mit {where} …', { where }));
      const fw = FIRMWARES[d.fw];
      this.fw = fw;
      this.fwId = d.fw;
      await invoke('machine_connect', {
        kind: d.conn, port: d.port, baud: d.baud, host: d.host, tcpPort: netPort,
        sync: fw.sync, realtime: fw.realtime, poll: fw.poll, rxBuffer: d.rxBuffer || 127,
        fw: d.fw, bedW: d.bedW, bedH: d.bedH,
        ruidaPort: d.ruidaPort || 50200, ruidaJogPort: d.ruidaJogPort || 50207,
        ruidaMagic: d.ruidaMagic || 'auto', ruidaOrigin: d.ruidaOrigin || 'top-right',
        dtr: d.dtr ?? null,
        uploadName: d.fw === 'topwisdom' ? (d.uploadName ?? null) : null,
      });
      this.connected = true;
      ++this.connectionGeneration;
      this.connectedDevice = d.id;
      this.where = where;
      this.log(t('Verbunden mit {where}.', { where }));
      this.syncRuidaStart(d);
      // Ohne Endschalter nie referenzieren, die Achsen würden bis zum Anschlag fahren
      if (home && d.limitSwitches !== 'no' && d.fw !== 'topwisdom' && fw.home) await this.send(fw.home);
      // FluidNC: Konfiguration im Hintergrund lesen (Kühlmittel, Ausgänge, Dateiname)
      if (fw.read === 'fluidnc') this.readFluidConfig().catch(() => {});
    } catch (e) {
      this.log(t('Verbindung fehlgeschlagen: {error}', { error: tBackend(String(e)) }), 'error');
    } finally {
      this.connecting = false;
      this.emit({ type: 'connection' });
    }
  }

  /** Connect through another KizamuBeam (host); it computes and runs the jobs */
  private async connectRemote(d: Device) {
    const { invoke } = await import('@tauri-apps/api/core');
    const addr = `${d.host}:${d.remotePort}`;
    if (!d.remoteFp) throw new Error(t('Dieser Rechner ist mit dem Host noch nicht gekoppelt. Erst in den Geräteeinstellungen koppeln.'));
    this.log(t('Verbinde mit {where} …', { where: addr }));
    const name = await invoke<string>('sync_machine_name').catch(() => '');
    const w = await invoke<{ role: string; host: string; state: RemoteHostState | null }>('remote_connect', { host: d.host, port: d.remotePort, fingerprint: d.remoteFp, name });
    const hasState = w.state && typeof w.state === 'object' && 'machine' in w.state;
    this.remote = { role: w.role === 'viewer' ? 'viewer' : 'operator', host: w.host, state: hasState ? w.state : null };
    this.applyRemoteState();
    this.connected = true;
    this.where = `${w.host} (${addr})`;
    this.log(t('Verbunden mit {where}.', { where: this.where }));
    if (this.remote.role === 'viewer') this.log(t('Nur zuschauen: Der Host hat diesem Rechner die Rolle „Zuschauer“ gegeben.'));
    if (this.remote.state && !this.remote.state.machine.connected) this.log(t('Der Host ist gerade nicht mit dem Laser verbunden.'), 'error');
    // The host computes jobs with its own device; a different work area here makes the preview misleading
    const hm = this.remote.state?.machine;
    if (hm && (hm.bedW !== d.bedW || hm.bedH !== d.bedH || hm.fw !== d.fw))
      this.log(t('Der Host arbeitet mit „{device}“ ({w} × {h} mm), dieses Gerät mit {lw} × {lh} mm. Laser → Fernsteuerung → Vom Host übernehmen gleicht es an.',
        { device: hm.device, w: hm.bedW, h: hm.bedH, lw: d.bedW, lh: d.bedH }));
  }

  async disconnect() {
    const fireLocked = this.fire.locked;
    const close = async () => {
      ++this.connectionGeneration;
      if (!isTauri()) return;
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke(this.remote ? 'remote_disconnect' : 'machine_disconnect', fireLocked && !this.remote ?
        { fireSession: this.fireSession, fireSmoothie: this.fireFirmware === 'smoothie' } : {});
    };
    // Native teardown cancels the queue and attempts off, without needing an off ACK.
    // Keep confirmation pending until that irreversible no-further-writes barrier resolves.
    if (fireLocked) await this.fire.stop(close);
    else await close();
  }

  /** Werkstück-Nullpunkt (X, Y) in Maschinenkoordinaten, wie ihn die Steuerung zuletzt gemeldet hat; null = unbekannt */
  workOffset(): { x: number; y: number } | null {
    return this.connected && this.wco.known ? { x: this.wco.v[0], y: this.wco.v[1] } : null;
  }

  /** Recent idle work coordinates, never a guessed origin or a cached position after a move. */
  framePosition(d: Device): { x: number; y: number } | null {
    const pos = this.status.wpos;
    const maxAge = this.fw.poll ? 1500 : 750;
    if (!this.connected || this.remote || this.running || d.id !== this.connectedDevice ||
        d.fw !== this.fwId || this.status.state !== 'Idle' || performance.now() - this.framePositionAt > maxAge || !pos) return null;
    const scale = this.frameReportScale ?? 1;
    return { x: pos[0] * scale, y: pos[1] * scale };
  }

  /** Fence console commands before trusting position reports; controller report units can differ from G21. */
  async prepareFramePosition(d: Device): Promise<{ x: number; y: number } | null> {
    // xTool has no reliable work-position or completion report. Ruida reads its own position in the link.
    if (d.fw === 'xtool' || d.fw === 'ruida') return null;
    const ticket = this.frameTicket();
    if (this.framePositionDirty) {
      // TopWisdom: MPos from D1 12 poll (mm) — no GRBL $$ / Marlin M400 fence (those never `ok`).
      if (d.fw === 'topwisdom') {
        this.frameReportScale = 1;
        this.framePositionDirty = false;
      } else {
      const commands = this.frameCommands;
      const grbl = d.fw === 'grbl' || d.fw === 'grblhal' || d.fw === 'fluidnc';
      const lines = await this.query([grbl ? '$$' : 'M400'], 2500, true);
      if (ticket !== this.frameTicket() || this.frameCommands !== commands + 1 ||
          !lines.some((line) => /^ok\b/i.test(line))) return null;
      const units = lines.map((line) => /^\s*\$(?:13|\/?report\/inches)\s*=\s*(0|1|false|true)(?:\s|$)/i.exec(line)?.[1]).find(Boolean);
      this.frameReportScale = !grbl ? 1 : units === undefined ? null : /^(1|true)$/i.test(units) ? 25.4 : 1;
      if (this.frameReportScale === null) return null;
      this.wco.known = false;
      this.framePositionAt = -Infinity;
      this.framePositionDirty = false;
      }
    }
    const position = this.framePosition(d);
    if (position) return position;
    return new Promise((resolve) => {
      const done = (position: { x: number; y: number } | null) => {
        off();
        clearTimeout(timeout);
        resolve(position);
      };
      const off = this.on((event) => {
        if (ticket !== this.frameTicket() || this.framePositionDirty) done(null);
        else if (event.type === 'status') {
          const position = this.framePosition(d);
          if (position) done(position);
        }
      });
      const timeout = setTimeout(() => done(null), 3000);
    });
  }

  private ruidaStart: string | null = null;
  /** Ruida: tell the link the device's "Start from" setting. A job with absolute coordinates ignores the
   *  user origin on a Ruida, so the link reports positions and drives frames without it; with
   *  "user origin" it moves the head to the origin before a job. */
  syncRuidaStart(d: Device) {
    if (!this.connected || this.remote || d.fw !== 'ruida' || d.id !== this.connectedDevice) return;
    if (this.ruidaStart === d.startFrom && this.ruidaStartGen === this.connectionGeneration) return;
    this.ruidaStart = d.startFrom;
    this.ruidaStartGen = this.connectionGeneration;
    void this.send(`RUIDA_START_FROM ${d.startFrom}`, true);
  }
  private ruidaStartGen = -1;

  /** Eine Zeile senden (Konsole, Bewegen, Home …). Wird abgelehnt, solange ein Job läuft.
   * `fireMotion` kennzeichnet explizite Jog-Befehle aus dem Bewegen-Panel: nur sie
   * bleiben während aktiven Testfeuers erlaubt (der Laser bleibt dabei an). */
  async send(line: string, quiet = false, opts: { fireMotion?: boolean } = {}) {
    if (!this.connected) return this.log(t('Nicht verbunden.'), 'error');
    this.framePositionAt = -Infinity;
    this.framePositionDirty = true;
    ++this.frameCommands;
    if (!quiet) this.log(line, 'out');
    // Nullpunkt oder Koordinatensystem ändert sich: bis zur nächsten Meldung der Steuerung gilt er als unbekannt
    if (/G\s*(10|92|5[4-9])\b/i.test(line)) this.wco.known = false;
    try {
      await this.call('machine_send', { line }, opts);
      // Referenzfahrt merken — schon beim Senden: Scheitern landet nie in Idle, das Z-Gate bleibt dann zu.
      if (homesZ(this.fwId, line)) this.homed = true;
    } catch (e) {
      this.log(tBackend(String(e)), 'error');
    }
  }

  /**
   * Befehle senden und die Antworten sammeln, bis jede Zeile mit ok/error beantwortet ist oder die Zeit abläuft.
   * quiet = Antworten nicht in die Konsole schreiben (z. B. die lange Ausgabe von $CD). Abfragen laufen nacheinander.
   */
  query(cmds: string[], ms = 2500, quiet = false): Promise<string[]> {
    const run = () =>
      new Promise<string[]>((resolve) => {
        if (this.fire.locked) { resolve([]); return; }
        const got: string[] = [];
        let answered = 0;
        let timer = 0;
        const done = () => {
          this.capture = null;
          clearTimeout(timer);
          resolve(got);
        };
        this.capture = {
          quiet,
          fn: (line) => {
            got.push(line);
            if (/^(ok|error)\b/i.test(line) && ++answered >= cmds.length) {
              clearTimeout(timer);
              timer = window.setTimeout(done, 150);
            }
          },
        };
        timer = window.setTimeout(done, ms);
        if (!this.connected) return done();
        (async () => {
          for (const c of cmds) await this.send(c, quiet);
        })();
      });
    const p = this.queryChain.then(run, run);
    this.queryChain = p.catch(() => {});
    return p;
  }

  /** FluidNC-Konfiguration ($CD) und ihren Dateinamen lesen */
  async readFluidConfig(): Promise<FluidConfig | null> {
    if (!this.connected || this.busy || this.remote) return this.fluid;
    const lines = await this.query(['$CD'], 6000, true);
    const values = parseFluidConfig(lines);
    if (!Object.keys(values).length) return this.fluid;
    const file = parseConfigFile(await this.query(['$Config/Filename'], 2000, true)) ?? this.fluid?.file ?? 'config.yaml';
    this.fluid = { values, text: configText(lines), file };
    this.emit({ type: 'config' });
    return this.fluid;
  }

  /** Override auf einen Prozentwert bringen (Vorschub oder Laserleistung, 10 … 200 %) */
  async setOverride(kind: keyof typeof OVERRIDE, pct: number) {
    const ov = this.status.ov;
    const cur = ov ? (kind === 'feed' ? ov[0] : ov[2]) : NaN;
    for (const b of overrideSteps(kind, cur, pct)) await this.realtime(b);
  }

  /** Datei auf SD-Karte oder Flash starten; Fortschritt kommt über den Statusbericht (SD:) */
  async runStored(fs: FluidFs, name: string) {
    if (this.fire.locked) return this.log(fireLockMessage(), 'error');
    if (!this.connected) return this.log(t('Nicht verbunden.'), 'error');
    if (this.running) return this.log(t('Es läuft bereits ein Auftrag.'), 'error');
    this.storedJob = { file: name, started: performance.now(), seen: false };
    this.emit({ type: 'progress' });
    await this.send(runCmd(fs, name));
  }

  /** Läuft ein Job von SD/Flash an, ist er im Status zu sehen; verschwindet er wieder, ist er zu Ende */
  private trackStoredJob() {
    const j = this.storedJob;
    if (!j) return;
    if (this.status.sd) {
      j.seen = true;
      return;
    }
    const alarm = this.status.state.startsWith('Alarm');
    // Startet die Datei nicht (z. B. nicht gefunden), meldet die Steuerung nie SD:; nach 5 s aufgeben
    if (!j.seen && !alarm && performance.now() - j.started < 5000) return;
    if (this.status.state === 'Run' || this.status.state.startsWith('Hold')) return;
    this.storedJob = null;
    this.emit({ type: 'progress' });
    const secs = Math.round((performance.now() - j.started) / 1000);
    const time = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
    if (j.aborted) this.emit({ type: 'done', ok: false, message: t('Abgebrochen') });
    else if (!j.seen) this.emit({ type: 'done', ok: false, message: t('Die Steuerung hat {file} nicht gestartet. Details stehen in der Konsole.', { file: j.file }) });
    else if (alarm) this.emit({ type: 'done', ok: false, message: t('Alarm, Job abgebrochen') });
    else this.emit({ type: 'done', ok: true, message: t('Fertig nach {time} min', { time }) });
  }

  /** G-Code auf die Steuerung hochladen (Weboberfläche von FluidNC); liefert die Größe in Bytes */
  async upload(d: Device, fs: FluidFs, name: string, g: PreparedGCode, onProgress?: (sent: number, total: number) => void): Promise<number> {
    const { invoke } = await import('@tauri-apps/api/core');
    const { listen } = await import('@tauri-apps/api/event');
    const off = await listen<{ sent: number; total: number }>('fluid-upload-progress', (e) => onProgress?.(e.payload.sent, e.payload.total));
    try {
      return await invoke<number>('fluid_upload', { host: d.host, port: d.httpPort || 80, fs, name, id: g.lines ? null : g.id, lines: g.lines });
    } catch (e) {
      throw new Error(tBackend(String(e)));
    } finally {
      off();
    }
  }

  /** FluidNC-Steuerungen im lokalen Netz suchen (fluidnc.local und das eigene /24-Netz) */
  async discover(httpPort = 80): Promise<FoundController[]> {
    if (!isTauri()) return [];
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<FoundController[]>('fluid_discover', { port: httpPort });
  }

  /** Echtzeitbefehl: ? Status, ! Halt, ~ Weiter, 0x18 Reset, 0x85 Jog abbrechen, 0x90 … Overrides */
  async realtime(byte: number) {
    if (byte !== 0x3f) {
      this.framePositionAt = -Infinity;
      this.framePositionDirty = true;
    }
    if (!this.connected) return;
    try {
      await this.call('machine_realtime', { byte });
    } catch (e) {
      this.log(tBackend(String(e)), 'error');
    }
  }

  /** Auftrag senden: fertige Zeilen oder G-Code, den der Rust-Kern schon vorbereitet hat (prepareGCode) */
  private twOutName(): string {
    const st = loadDevices();
    const d = st.devices.find((x) => x.id === this.connectedDevice);
    const raw = (d?.uploadName?.trim() || 'KIZAMU').replace(/\.out$/i, '');
    let stem = raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
    if (!stem) stem = 'KIZAMU';
    if (d?.uploadIncrement) {
      const n = d.uploadCounter ?? 0;
      stem = `${stem}_${n}`.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || stem;
      d.uploadCounter = n + 1;
      saveDevices(st);
    }
    return stem;
  }

  /** Auftrag senden: fertige Zeilen oder G-Code, den der Rust-Kern schon vorbereitet hat (prepareGCode) */
  async runJob(lines: string[], times: Float64Array | null) {
    const out = this.fwId === 'topwisdom' ? [`;KB_OUT=${this.twOutName()}`, ...lines] : lines;
    return this.startJob(out.length, times, false, { cmd: 'machine_job', args: { lines: out } });
  }
  async runFrame(lines: string[], returnAt: number | null) {
    return this.startJob(lines.length, null, true, { cmd: 'machine_job', args: { lines, returnAt } });
  }
  async runPrepared(g: PreparedGCode) {
    if (g.lines) return this.runJob(g.lines, g.times);
    if (g.ruida) return this.startJob(g.count, g.times, false, { cmd: 'machine_ruida_job', args: { data: Array.from(g.ruida) } });
    return this.startJob(g.count, g.times, false, { cmd: 'machine_job_prepared', args: { id: g.id } });
  }
  /** true, wenn der Auftrag angenommen wurde */
  private async startJob(total: number, times: Float64Array | null, frame: boolean, call: { cmd: string; args: Record<string, unknown> }): Promise<boolean> {
    if (!this.connected) return this.log(t('Nicht verbunden.'), 'error'), false;
    if (this.busy) return this.log(t('Es läuft bereits ein Auftrag.'), 'error'), false;
    if (this.remote) return this.log(t('Über einen anderen KizamuBeam laufen nur Aufträge, die der Host selbst berechnet (Start, Rahmen, Material- und Fokustest).'), 'error'), false;
    const ticket = this.frameTicket();
    const { invoke } = await import('@tauri-apps/api/core');
    if (frame && (ticket !== this.frameTicket() || !this.connected || this.running)) return false;
    this.jobTimes = times;
    if (this.fire.locked) return this.log(fireLockMessage(), 'error'), false;
    this.framePositionAt = -Infinity;
    if (!frame) {
      this.framePositionDirty = true;
      this.wco.known = false;
    }
    this.jobIsFrame = frame;
    this.jobStarted = performance.now();
    this.progress = { sent: 0, acked: 0, total, errors: 0 };
    this.emit({ type: 'progress' });
    try {
      await invoke(call.cmd, call.args);
    } catch (e) {
      this.progress = null;
      this.jobTimes = null;
      this.emit({ type: 'progress' });
      this.log(tBackend(String(e)), 'error');
      return false;
    }
    return true;
  }

  /** Anhalten: GRBL-Familie per Echtzeitbefehl !, Marlin durch Zurückhalten weiterer Zeilen (im Rust-Kern) */
  async pause() {
    if (!this.connected) return;
    await this.call('machine_pause').catch((e) => this.log(tBackend(String(e)), 'error'));
  }
  async resume() {
    if (!this.connected) return;
    await this.call('machine_resume').catch((e) => this.log(tBackend(String(e)), 'error'));
  }
  async stop() {
    ++this.stopGeneration;
    this.framePositionAt = -Infinity;
    this.framePositionDirty = true;
    this.emit({ type: 'stop' });
    if (this.fire.locked) { await this.fire.stop(); return; }
    if (!this.connected) return;
    // Ein Job von SD/Flash endet mit dem Reset; Meldung kommt über den Status
    if (this.storedJob) ((this.storedJob.seen = true), (this.storedJob.aborted = true));
    try {
      await this.call('machine_stop');
    } catch (e) {
      return this.log(tBackend(String(e)), 'error');
    }
    this.log(t('Gestoppt.'), 'info');
  }

  /** Geschätzte Restzeit des laufenden Jobs in Sekunden */
  remaining(): number | null {
    const p = this.progress,
      t = this.jobTimes;
    if (!p || !t || !t.length) return null;
    const i = Math.min(t.length - 1, Math.max(0, p.acked - 1));
    return Math.max(0, t[t.length - 1] - (p.acked ? t[i] : 0));
  }
}

export const machine = new Machine();
