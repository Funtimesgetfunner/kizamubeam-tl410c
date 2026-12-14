//! G-Code-Übertragung an die Steuerung. GRBL, grblHAL und FluidNC: Zeichenzählung, es werden so viele
//! Zeilen gesendet, wie in den Empfangspuffer passen; jedes `ok`/`error` gibt Platz frei.
//! Marlin und Smoothieware: Zeile für Zeile (erst nach `ok` die nächste).
//! Unabhängig von Tauri, damit es sich mit einer nachgebildeten Verbindung testen lässt.

use std::collections::VecDeque;
use std::io::{ErrorKind, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender, TryRecvError};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Empfangspuffer der Steuerung in Bytes (GRBL: 128, FluidNC hat mehr; 127 ist auf jeden Fall sicher).
/// Größere Werte stellt man je Gerät ein (Protocol::rx_buffer).
pub const RX_BUFFER: usize = 127;
const POLL: Duration = Duration::from_millis(200);
const PROGRESS: Duration = Duration::from_millis(200);
/// Abfrage per Befehlszeile (Marlin: M114) seltener, sie belegt die Leitung
const POLL_LINE: Duration = Duration::from_millis(1000);
const WRITE_DEADLINE: Duration = Duration::from_secs(2);

/// Wie mit der Steuerung gesprochen wird
#[derive(Clone, Debug)]
pub struct Protocol {
    /// Telnet: IAC-Steuersequenzen ausfiltern
    pub telnet: bool,
    /// Nur eine Zeile unterwegs (Marlin, Smoothieware) statt Zeichenzählung
    pub sync: bool,
    /// Echtzeitbefehle ? ! ~ 0x18 (GRBL-Familie, Smoothieware)
    pub realtime: bool,
    /// Ohne Echtzeitstatus: Befehlszeile zur Positionsabfrage im Leerlauf (Marlin: M114, xTool: ?).
    /// Set means no real-time status report even when `realtime` is true (xTool: `!`/`~`/0x18 work,
    /// but the `?` byte corrupts the next line and the reply lacks a state word).
    pub poll: Option<String>,
    /// Empfangspuffer der Steuerung in Bytes für die Zeichenzählung
    pub rx_buffer: usize,
}

impl Protocol {
    /// Controller answers the `?` real-time byte with a status report that names its state (Idle, Run …)
    fn live_status(&self) -> bool {
        self.realtime && self.poll.is_none()
    }

    #[cfg(test)]
    pub fn grbl(telnet: bool) -> Self {
        Protocol { telnet, sync: false, realtime: true, poll: None, rx_buffer: RX_BUFFER }
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Kind {
    User,
    Job,
    Poll,
    FireOff,
}

pub enum Cmd {
    /// Einzelne Zeile (Konsole, Bewegen, Home …)
    Line(String),
    /// Fire activations are tagged so a stop also cancels late native invocations.
    FireLine { session: u64, line: String },
    /// Reply after cancellation and off (Smoothie: its ordered ACK), never merely on enqueue.
    FireStop { session: u64, smoothie: bool, reply: Sender<Result<(), String>> },
    /// Cancel and attempt off, then exit without another refill, even when off has no ACK.
    FireClose { session: u64, smoothie: bool, reply: Sender<Result<(), String>> },
    /// Echtzeitbefehl, wird sofort und ohne Puffer gesendet (? ! ~ 0x18 0x85)
    Realtime(u8),
    Job(Vec<String>),
    Frame(Vec<String>, usize),
    RuidaJob(Vec<u8>),
    Pause,
    Resume,
    Stop,
    Close,
}

pub trait Events: Send {
    fn line(&self, line: &str);
    fn progress(&self, sent: usize, acked: usize, total: usize, errors: usize);
    fn done(&self, ok: bool, message: &str);
    fn closed(&self, reason: Option<String>);
}

struct Job {
    lines: Vec<String>,
    return_at: Option<usize>,
    return_waiting_for_idle: bool,
    return_idle: bool,
    next: usize,
    acked: usize,
    errors: usize,
    /// Alle Zeilen bestätigt, warten auf Stillstand (Idle)
    finishing: bool,
    started: Instant,
}

pub struct Streamer<P: Read + Write, E: Events> {
    port: P,
    events: E,
    busy: Arc<AtomicBool>,
    rx: Vec<u8>,
    /// Gesendete, noch unbestätigte Zeilen: (Länge inkl. Zeilenende, Art)
    inflight: VecDeque<(usize, Kind)>,
    inflight_bytes: usize,
    queue: VecDeque<(String, Option<u64>)>,
    fire_seen_through: u64,
    fire_cancelled_through: u64,
    fire_off_replies: VecDeque<Sender<Result<(), String>>>,
    job: Option<Job>,
    last_poll: Instant,
    last_progress: Instant,
    progress_dirty: bool,
    proto: Protocol,
    /// Angehalten durch KizamuBeam (Steuerungen ohne Echtzeitbefehle)
    paused: bool,
    iac: u8,
    serial_retry: bool,
}

fn is_comment(l: &str) -> bool {
    let t = l.trim();
    t.is_empty() || t.starts_with(';') || (t.starts_with('(') && t.ends_with(')'))
}

impl<P: Read + Write, E: Events> Streamer<P, E> {
    pub fn new(port: P, events: E, busy: Arc<AtomicBool>, proto: Protocol) -> Self {
        let now = Instant::now();
        Streamer {
            port,
            events,
            busy,
            rx: Vec::new(),
            inflight: VecDeque::new(),
            inflight_bytes: 0,
            queue: VecDeque::new(),
            fire_seen_through: 0,
            fire_cancelled_through: 0,
            fire_off_replies: VecDeque::new(),
            job: None,
            last_poll: now.checked_sub(POLL_LINE).unwrap_or(now),
            last_progress: now,
            progress_dirty: false,
            proto,
            paused: false,
            iac: 0,
            serial_retry: false,
        }
    }

    /// Nur serielle Verbindungen wiederholen vorübergehende Schreibfehler.
    /// TCP/WebSocket behalten write_all/flush; ein WS-Fehler darf nicht erneut gesendet werden.
    pub fn with_serial_retries(mut self) -> Self {
        self.serial_retry = true;
        self
    }

    /// Hauptschleife: läuft, bis Close kommt oder die Verbindung abreißt.
    pub fn run(mut self, cmds: Receiver<Cmd>) {
        self.synthetic("Idle");
        let reason = loop {
            match self.commands(&cmds) {
                Ok(true) => break None,
                Ok(false) => {}
                Err(e) => break Some(e),
            }
            if let Err(e) = self.pump() {
                break Some(e);
            }
        };
        if self.job.take().is_some() {
            self.events.done(false, "Verbindung getrennt");
        }
        self.busy.store(false, Ordering::SeqCst);
        self.events.closed(reason);
    }

    /// Befehle der Oberfläche abarbeiten. true = Verbindung schließen.
    fn commands(&mut self, cmds: &Receiver<Cmd>) -> Result<bool, String> {
        loop {
            match cmds.try_recv() {
                Ok(Cmd::FireClose { session, smoothie, reply }) => {
                    let (stop_reply, _ignored) = channel();
                    let result = self.handle(Cmd::FireStop { session, smoothie, reply: stop_reply });
                    self.fire_off_replies.clear();
                    let _ = reply.send(result.clone());
                    // Never pump/refill again after publishing the teardown barrier.
                    return result.map(|_| true);
                }
                Ok(Cmd::Close) | Err(TryRecvError::Disconnected) => return Ok(true),
                Ok(c) => self.handle(c)?,
                Err(TryRecvError::Empty) => return Ok(false),
            }
        }
    }

    /// Steuerungen ohne Statusbericht: Zustand selbst melden, im Format eines GRBL-Statusberichts
    fn synthetic(&self, state: &str) {
        if !self.proto.live_status() {
            self.events.line(&format!("<{state}>"));
        }
    }

    pub fn handle(&mut self, c: Cmd) -> Result<(), String> {
        match c {
            Cmd::Line(l) => {
                if self.job.is_none() {
                    self.queue.push_back((l, None))
                }
            }
            Cmd::FireLine { session, line } => {
                if session > self.fire_cancelled_through && self.job.is_none() {
                    self.fire_seen_through = self.fire_seen_through.max(session);
                    self.queue.push_back((line, Some(session)));
                }
            }
            Cmd::FireStop { session, smoothie, reply } => {
                self.fire_cancelled_through = self.fire_cancelled_through.max(session);
                self.queue.clear();
                // Smoothie fire off bypasses both the FIFO and pending ACKs. Keep existing
                // inflight entries: their ACKs must not be mistaken for the off ACK.
                if smoothie {
                    if let Err(e) = self.send_line("fire off", Kind::FireOff) {
                        let _ = reply.send(Err(e.clone()));
                        return Err(e);
                    }
                    self.fire_off_replies.push_back(reply);
                } else {
                    let result = self.handle(Cmd::Stop);
                    let _ = reply.send(result.clone());
                    result?;
                }
            }
            Cmd::Realtime(b) => self.write(&[b])?,
            cmd @ (Cmd::Job(_) | Cmd::Frame(_, _)) => {
                if self.job.is_none() {
                    let (lines, return_at) = match cmd {
                        Cmd::Job(lines) => (lines, None),
                        Cmd::Frame(lines, index) => (lines, Some(index)),
                        _ => unreachable!(),
                    };
                    let total = lines.len();
                    self.job = Some(Job {
                        lines, return_at, return_waiting_for_idle: false, return_idle: false,
                        next: 0, acked: 0, errors: 0, finishing: false, started: Instant::now(),
                    });
                    self.busy.store(true, Ordering::SeqCst);
                    self.paused = false;
                    self.events.progress(0, 0, total, 0);
                    self.synthetic("Run");
                }
            }
            Cmd::Pause => {
                if self.proto.realtime {
                    self.write(b"!")?;
                    // No-op where the controller reports its own state
                    self.synthetic("Hold");
                } else if self.job.is_some() {
                    // Keine weiteren Zeilen senden; die Steuerung arbeitet nur ihren Puffer ab
                    self.paused = true;
                    self.synthetic("Hold");
                }
            }
            Cmd::Resume => {
                if self.proto.realtime {
                    self.write(b"~")?;
                    self.synthetic(if self.job.is_some() { "Run" } else { "Idle" });
                } else if self.paused {
                    self.paused = false;
                    self.synthetic(if self.job.is_some() { "Run" } else { "Idle" });
                }
            }
            Cmd::Stop => {
                if self.proto.realtime {
                    // Erst anhalten, dann zurücksetzen: so bleibt die Position erhalten und es gibt keinen Alarm.
                    self.write(b"!")?;
                    std::thread::sleep(Duration::from_millis(300));
                    self.write(&[0x18])?;
                } else {
                    // Marlin: Schnellstopp (M410), Laser und Air Assist aus; die Antworten darauf werden nicht gezählt
                    self.write(b"M410\nM5\nM9\n")?;
                }
                self.paused = false;
                self.queue.clear();
                self.inflight.clear();
                self.inflight_bytes = 0;
                self.fire_off_replies.clear();
                if self.job.take().is_some() {
                    self.busy.store(false, Ordering::SeqCst);
                    self.events.done(false, "Abgebrochen");
                }
                self.synthetic("Idle");
            }
            Cmd::Close | Cmd::FireClose { .. } | Cmd::RuidaJob(_) => {}
        }
        Ok(())
    }

    fn write(&mut self, b: &[u8]) -> Result<(), String> {
        if self.serial_retry {
            self.write_serial(b, Instant::now() + WRITE_DEADLINE).map_err(|e| format!("Senden fehlgeschlagen: {e}"))
        } else {
            self.port.write_all(b).map_err(|e| format!("Senden fehlgeschlagen: {e}"))?;
            self.port.flush().map_err(|e| format!("Senden fehlgeschlagen: {e}"))
        }
    }

    /// Nur den noch nicht angenommenen Rest wiederholen. Eine feste Frist gilt
    /// für den gesamten Schreibauftrag, auch bei wiederholten Teilerfolgen.
    /// Kein serielles flush: unter Windows wartet es auf physisches Leeren.
    fn write_serial(&mut self, b: &[u8], deadline: Instant) -> std::io::Result<()> {
        let mut offset = 0;
        while offset < b.len() {
            if Instant::now() >= deadline {
                return Err(ErrorKind::TimedOut.into());
            }
            match self.port.write(&b[offset..]) {
                Ok(n) if n > b.len() - offset => return Err(ErrorKind::InvalidData.into()),
                Ok(0) => std::thread::sleep(Duration::from_millis(1)),
                Ok(n) => offset += n,
                Err(e) if matches!(e.kind(), ErrorKind::Interrupted | ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                    std::thread::sleep(Duration::from_millis(1));
                }
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    /// Einmal lesen, Puffer füllen, Status abfragen.
    pub fn pump(&mut self) -> Result<(), String> {
        let mut buf = [0u8; 2048];
        match self.port.read(&mut buf) {
            Ok(0) => {
                if self.proto.telnet {
                    return Err("Die Gegenstelle hat die Verbindung beendet.".into());
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Ok(n) => self.on_bytes(&buf[..n]),
            Err(e) if matches!(e.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock | ErrorKind::Interrupted) => {}
            Err(e) => return Err(format!("Lesen fehlgeschlagen: {e}")),
        }
        self.fill()?;
        if self.proto.live_status() {
            if self.last_poll.elapsed() >= POLL {
                self.last_poll = Instant::now();
                self.write(b"?")?;
            }
        } else if let Some(poll) = self.proto.poll.clone() {
            let idle = self.job.is_none() && self.queue.is_empty() && self.inflight.is_empty();
            if idle && self.last_poll.elapsed() >= POLL_LINE {
                self.last_poll = Instant::now();
                self.send_line(&poll, Kind::Poll)?;
            }
        }
        if self.progress_dirty && self.last_progress.elapsed() >= PROGRESS {
            self.send_progress();
        }
        Ok(())
    }

    fn send_progress(&mut self) {
        self.progress_dirty = false;
        self.last_progress = Instant::now();
        if let Some(j) = &self.job {
            self.events.progress(j.next, j.acked, j.lines.len(), j.errors);
        }
    }

    pub fn on_bytes(&mut self, data: &[u8]) {
        for &b in data {
            if self.proto.telnet {
                // IAC (255) + Befehl + Option überspringen
                if self.iac > 0 {
                    self.iac -= 1;
                    continue;
                }
                if b == 255 {
                    self.iac = 2;
                    continue;
                }
            }
            if b == b'\n' {
                let raw = std::mem::take(&mut self.rx);
                // Einrückung bleibt erhalten: FluidNC gibt die Konfiguration ($CD) als YAML aus
                let line = String::from_utf8_lossy(&raw).trim_end().to_string();
                if !line.trim().is_empty() {
                    self.on_line(&line);
                }
            } else if b != b'\r' {
                self.rx.push(b);
            }
        }
    }

    fn pop_inflight(&mut self) -> Option<Kind> {
        let (len, kind) = self.inflight.pop_front()?;
        self.inflight_bytes -= len;
        Some(kind)
    }

    fn finish_job(&mut self) {
        let Some(j) = self.job.take() else { return };
        self.busy.store(false, Ordering::SeqCst);
        self.events.progress(j.next, j.acked, j.lines.len(), j.errors);
        let secs = j.started.elapsed().as_secs();
        let msg = if j.errors > 0 {
            format!("Fertig nach {}:{:02} min, {} Fehler", secs / 60, secs % 60, j.errors)
        } else {
            format!("Fertig nach {}:{:02} min", secs / 60, secs % 60)
        };
        self.events.done(j.errors == 0, &msg);
        self.synthetic("Idle");
    }

    fn cancel_fire(&mut self) {
        self.fire_cancelled_through = self.fire_cancelled_through.max(self.fire_seen_through);
        // An earlier non-Fire error must not release queued activation on this pump.
        // Leave ordinary commands/jobs to their established error-handling policy.
        self.queue.retain(|(_, session)| session.is_none());
    }

    fn on_line(&mut self, line: &str) {
        let lower = line.trim().to_ascii_lowercase();
        // Marlin hängt manchmal Text an („ok T:…“ oder „ok P15 B3“)
        if lower == "ok" || lower.starts_with("ok ") {
            match self.pop_inflight() {
                Some(Kind::Job) => {
                    if let Some(j) = &mut self.job {
                        j.acked += 1;
                        self.progress_dirty = true;
                    }
                }
                Some(Kind::Poll) => {}
                Some(Kind::FireOff) => {
                    if let Some(reply) = self.fire_off_replies.pop_front() { let _ = reply.send(Ok(())); }
                }
                _ => self.events.line(line),
            }
            return;
        }
        if lower.starts_with("error") {
            self.cancel_fire();
            let kind = self.pop_inflight();
            if kind == Some(Kind::FireOff) {
                if let Some(reply) = self.fire_off_replies.pop_front() { let _ = reply.send(Err(line.to_string())); }
            }
            if kind == Some(Kind::Job) {
                if let Some(j) = &mut self.job {
                    j.acked += 1;
                    j.errors += 1;
                    self.progress_dirty = true;
                }
            }
            self.events.line(line);
            return;
        }
        if line.starts_with('<') {
            self.events.line(line);
            if lower.starts_with("<alarm") {
                self.cancel_fire();
                if self.job.as_ref().is_some_and(|j| j.return_at.is_some()) {
                    if let Some(j) = &mut self.job { j.errors = j.errors.max(1); }
                    self.inflight.clear();
                    self.inflight_bytes = 0;
                    self.queue.clear();
                    self.finish_job();
                }
                return;
            }
            let idle = line.starts_with("<Idle");
            if let Some(j) = &mut self.job {
                if j.return_waiting_for_idle { j.return_idle = idle; }
            }
            if idle && self.job.as_ref().is_some_and(|j| j.finishing) {
                self.finish_job();
            }
            return;
        }
        // Begrüßung nach einem Neustart: GRBL/FluidNC „Grbl …“, Marlin „start“, Smoothieware „Smoothie“
        let mut words = lower.split_whitespace();
        let first = words.next();
        let reset = lower == "start" || first == Some("smoothie") ||
            (matches!(first, Some("grbl" | "grblhal" | "fluidnc")) && words.next().is_some());
        if lower.starts_with("alarm") || reset { self.cancel_fire(); }
        self.events.line(line);
        if lower.starts_with("alarm") || reset {
            // Alarm oder Neustart der Steuerung: Puffer ist verworfen, Job abbrechen
            self.inflight.clear();
            self.inflight_bytes = 0;
            self.fire_off_replies.clear();
            self.queue.clear();
            if self.job.take().is_some() {
                self.busy.store(false, Ordering::SeqCst);
                self.events.done(false, if reset { "Die Steuerung wurde neu gestartet" } else { "Alarm, Job abgebrochen" });
            }
            self.paused = false;
            self.synthetic("Idle");
        }
    }

    fn fits(&self, len: usize) -> bool {
        self.inflight.is_empty() || (!self.proto.sync && self.inflight_bytes + len <= self.proto.rx_buffer)
    }

    fn send_line(&mut self, l: &str, kind: Kind) -> Result<(), String> {
        let mut data = l.trim().as_bytes().to_vec();
        data.push(b'\n');
        let len = data.len();
        self.write(&data)?;
        self.inflight.push_back((len, kind));
        self.inflight_bytes += len;
        Ok(())
    }

    fn fill(&mut self) -> Result<(), String> {
        if self.job.is_none() {
            while let Some((l, _)) = self.queue.front() {
                if !self.fits(l.trim().len() + 1) {
                    break;
                }
                let Some((l, _)) = self.queue.pop_front() else { break };
                self.send_line(&l, Kind::User)?;
            }
            return Ok(());
        }
        while !self.paused {
            let live_status = self.proto.live_status();
            let job_inflight = self.inflight.iter().any(|x| x.1 == Kind::Job);
            let Some(j) = &mut self.job else { break };
            if j.next >= j.lines.len() {
                if !j.finishing && !job_inflight {
                    j.finishing = true;
                    self.progress_dirty = true;
                    // Ohne Statusbericht gilt der Job mit dem letzten „ok“ als fertig (Marlin: M400 am Ende wartet auf Stillstand)
                    if !live_status {
                        self.finish_job();
                    }
                }
                break;
            }
            // Do not queue the return until every frame command (including M5) was
            // acknowledged. A rejected frame command must not release this move.
            if j.return_at == Some(j.next) {
                if !self.inflight.is_empty() {
                    break;
                }
                if j.errors > 0 {
                    j.next += 1;
                    continue;
                }
                if live_status && !j.return_idle {
                    j.return_waiting_for_idle = true;
                    break;
                }
            }
            let line = &j.lines[j.next];
            if is_comment(line) {
                j.next += 1;
                j.acked += 1;
                continue;
            }
            let len = line.trim().len() + 1;
            let line = line.clone();
            if !self.fits(len) {
                break;
            }
            self.send_line(&line, Kind::Job)?;
            // Erst nach Annahme der ganzen Zeile einschließlich LF fortschalten.
            if let Some(j) = &mut self.job {
                j.next += 1;
            }
            self.progress_dirty = true;
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "stream_retry_tests.rs"]
mod usb_retry_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    /// Nachgebildete Steuerung: bestätigt jede Zeile, solange `auto_ok` gesetzt ist.
    #[derive(Clone, Default)]
    struct Fake {
        written: Arc<Mutex<Vec<u8>>>,
        reply: Arc<Mutex<VecDeque<u8>>>,
    }
    impl Read for Fake {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let mut r = self.reply.lock().unwrap();
            if r.is_empty() {
                return Err(std::io::Error::new(ErrorKind::TimedOut, "leer"));
            }
            let n = buf.len().min(r.len());
            for b in buf.iter_mut().take(n) {
                *b = r.pop_front().unwrap();
            }
            Ok(n)
        }
    }
    impl Write for Fake {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.written.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    #[derive(Clone, Default)]
    struct Log(Arc<Mutex<Vec<String>>>);
    impl Events for Log {
        fn line(&self, l: &str) {
            self.0.lock().unwrap().push(format!("line {l}"));
        }
        fn progress(&self, s: usize, a: usize, t: usize, e: usize) {
            self.0.lock().unwrap().push(format!("progress {s} {a} {t} {e}"));
        }
        fn done(&self, ok: bool, m: &str) {
            self.0.lock().unwrap().push(format!("done {ok} {m}"));
        }
        fn closed(&self, r: Option<String>) {
            self.0.lock().unwrap().push(format!("closed {r:?}"));
        }
    }

    fn sent_lines(f: &Fake) -> Vec<String> {
        let w = f.written.lock().unwrap();
        String::from_utf8_lossy(&w).replace('?', "").lines().map(|s| s.to_string()).collect()
    }

    #[test]
    fn frame_return_waits_for_laser_off_and_is_skipped_after_an_error_or_stop() {
        for reply in ["ok\n", "error:20\n", "stop", "alarm"] {
            let fake = Fake::default();
            let mut s = Streamer::new(fake.clone(), Log::default(), Arc::new(AtomicBool::new(false)), Protocol::grbl(false));
            s.handle(Cmd::Frame(vec!["G1 X10 S5".into(), "M5".into(), "G0 X5 Y6".into()], 2)).unwrap();
            s.fill().unwrap();
            assert_eq!(sent_lines(&fake), ["G1 X10 S5", "M5"]);
            s.on_bytes(b"ok\n");
            s.fill().unwrap();
            assert_eq!(sent_lines(&fake), ["G1 X10 S5", "M5"]);
            if reply == "stop" {
                s.handle(Cmd::Stop).unwrap();
            } else if reply == "alarm" {
                s.on_bytes(b"<Alarm|MPos:10,0,0>\n");
                assert!(s.job.is_none());
            } else {
                s.on_bytes(reply.as_bytes());
            }
            s.fill().unwrap();
            assert!(!sent_lines(&fake).iter().any(|line| line == "G0 X5 Y6"));
            s.on_bytes(b"<Run|MPos:9,0,0>\n");
            s.fill().unwrap();
            assert!(!sent_lines(&fake).iter().any(|line| line == "G0 X5 Y6"));
            s.on_bytes(b"<Idle|MPos:10,0,0>\n");
            s.fill().unwrap();
            assert_eq!(sent_lines(&fake).iter().any(|line| line == "G0 X5 Y6"), reply == "ok\n");
        }
    }

    #[test]
    fn fire_stop_cancels_waiting_and_late_activation_before_reply() {
        let fake = Fake::default();
        let proto = Protocol { sync: true, ..Protocol::grbl(false) };
        let mut s = Streamer::new(fake.clone(), Log::default(), Arc::new(AtomicBool::new(false)), proto);
        s.handle(Cmd::Line("$CD".into())).unwrap();
        s.pump().unwrap(); // A previous command has not ACKed.
        s.handle(Cmd::FireLine { session: 1, line: "fire 1".into() }).unwrap();
        s.handle(Cmd::Line("G0 X10".into())).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();

        s.handle(Cmd::FireStop { session: 1, smoothie: true, reply: tx }).unwrap();

        assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
        assert_eq!(sent_lines(&fake), ["$CD", "fire off"]);
        // Even a native invocation delivered after stop/confirmation cannot resurrect activation.
        s.handle(Cmd::FireLine { session: 1, line: "fire 1".into() }).unwrap();
        s.on_bytes(b"ok\n");
        assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
        s.on_bytes(b"ok\n");
        assert_eq!(rx.try_recv().unwrap(), Ok(()));
        s.handle(Cmd::FireLine { session: 1, line: "fire 1".into() }).unwrap();
        s.pump().unwrap();
        assert_eq!(sent_lines(&fake), ["$CD", "fire off"]);
        assert!(s.inflight.is_empty());
        assert_eq!(s.inflight_bytes, 0);
    }

    #[test]
    fn fire_stop_writes_off_before_activation_ack_and_preserves_ack_order() {
        let fake = Fake::default();
        let proto = Protocol { sync: true, ..Protocol::grbl(false) };
        let mut s = Streamer::new(fake.clone(), Log::default(), Arc::new(AtomicBool::new(false)), proto);
        s.handle(Cmd::FireLine { session: 1, line: "fire 1".into() }).unwrap();
        s.pump().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();

        s.handle(Cmd::FireStop { session: 1, smoothie: true, reply: tx }).unwrap();

        assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
        assert_eq!(sent_lines(&fake), ["fire 1", "fire off"]);
        assert_eq!(s.inflight.len(), 2);
        s.on_bytes(b"ok\n");
        assert_eq!(s.inflight.len(), 1); // Activation ACK is not mistaken for off ACK.
        assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
        s.on_bytes(b"ok\n");
        assert_eq!(rx.try_recv().unwrap(), Ok(()));
        assert!(s.inflight.is_empty());
        s.handle(Cmd::FireLine { session: 2, line: "fire 2".into() }).unwrap();
        s.pump().unwrap();
        assert_eq!(sent_lines(&fake), ["fire 1", "fire off", "fire 2"]);
    }

    #[test]
    fn fire_stop_received_first_tombstones_late_activation() {
        let fake = Fake::default();
        let mut s = Streamer::new(fake.clone(), Log::default(), Arc::new(AtomicBool::new(false)), Protocol::grbl(false));
        let (tx, rx) = std::sync::mpsc::channel();
        s.handle(Cmd::FireStop { session: 7, smoothie: false, reply: tx }).unwrap();
        assert_eq!(rx.try_recv().unwrap(), Ok(()));
        s.handle(Cmd::FireLine { session: 7, line: "M3 S10".into() }).unwrap();
        s.pump().unwrap();
        assert_eq!(fake.written.lock().unwrap().as_slice(), b"!\x18");
    }

    #[test]
    fn fire_stop_error_keeps_activation_cancelled() {
        let fake = Fake::default();
        let proto = Protocol { sync: true, ..Protocol::grbl(false) };
        let mut s = Streamer::new(fake.clone(), Log::default(), Arc::new(AtomicBool::new(false)), proto);
        s.handle(Cmd::FireLine { session: 1, line: "fire 1".into() }).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        s.handle(Cmd::FireStop { session: 1, smoothie: true, reply: tx }).unwrap();

        s.on_bytes(b"error:9\n");
        s.handle(Cmd::FireLine { session: 1, line: "fire 1".into() }).unwrap();
        s.pump().unwrap();

        assert_eq!(rx.try_recv().unwrap(), Err("error:9".into()));
        assert_eq!(sent_lines(&fake), ["fire off"]);
        assert!(s.inflight.is_empty());
    }

    #[test]
    fn fire_stop_earlier_command_error_cancels_queued_and_late_fire_before_refill() {
        let fake = Fake::default();
        let proto = Protocol { sync: true, ..Protocol::grbl(false) };
        let mut s = Streamer::new(fake.clone(), Log::default(), Arc::new(AtomicBool::new(false)), proto);
        s.handle(Cmd::Line("$CD".into())).unwrap();
        s.pump().unwrap();
        s.handle(Cmd::FireLine { session: 1, line: "fire 1".into() }).unwrap();
        s.handle(Cmd::Line("M114".into())).unwrap();

        fake.reply.lock().unwrap().extend(b"error:9\n");
        s.pump().unwrap(); // Reads the error and refills, before any frontend stop can arrive.
        s.handle(Cmd::FireLine { session: 1, line: "fire 1".into() }).unwrap();
        s.on_bytes(b"ok\n");
        s.pump().unwrap();

        assert_eq!(sent_lines(&fake), ["$CD", "M114"]);
        assert!(s.queue.is_empty());
    }

    #[test]
    fn fire_stop_reset_and_alarm_tombstone_late_fire_before_refill() {
        for banner in ["ALARM:1", "Smoothie", "Smoothie build version: edge", "Grbl 1.1h", "GrblHAL 1.1f", "FluidNC v3.9.1", "start"] {
            let fake = Fake::default();
            let mut s = Streamer::new(fake.clone(), Log::default(), Arc::new(AtomicBool::new(false)), Protocol::grbl(false));
            s.handle(Cmd::FireLine { session: 1, line: "M3 S10".into() }).unwrap();
            s.on_bytes(format!("{banner}\n").as_bytes());
            s.handle(Cmd::FireLine { session: 1, line: "M3 S10".into() }).unwrap();
            s.pump().unwrap();
            assert!(sent_lines(&fake).is_empty(), "{banner}");
        }
    }

    #[test]
    fn fire_stop_teardown_cancels_without_waiting_for_missing_off_ack() {
        let fake = Fake::default();
        let proto = Protocol { sync: true, ..Protocol::grbl(false) };
        let mut s = Streamer::new(fake.clone(), Log::default(), Arc::new(AtomicBool::new(false)), proto);
        s.handle(Cmd::FireLine { session: 1, line: "fire 1".into() }).unwrap();
        s.pump().unwrap();
        let (off_tx, off_rx) = std::sync::mpsc::channel();
        s.handle(Cmd::FireStop { session: 1, smoothie: true, reply: off_tx }).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let (close_tx, close_rx) = std::sync::mpsc::channel();
        tx.send(Cmd::FireClose { session: 1, smoothie: true, reply: close_tx }).unwrap();
        tx.send(Cmd::FireLine { session: 1, line: "fire 1".into() }).unwrap();

        s.run(rx);

        assert_eq!(close_rx.try_recv().unwrap(), Ok(()));
        assert!(matches!(off_rx.try_recv(), Err(TryRecvError::Disconnected)));
        assert_eq!(sent_lines(&fake), ["fire 1", "fire off", "fire off"]);
    }

    #[test]
    fn keeps_indentation_of_config_dump() {
        let fake = Fake::default();
        let log = Log::default();
        let mut s = Streamer::new(fake.clone(), log.clone(), Arc::new(AtomicBool::new(false)), Protocol::grbl(false));
        s.on_bytes(b"axes:\r\n  x:\r\n    max_travel_mm: 365.000\r\n   \r\nok\r\n");
        let l = log.0.lock().unwrap();
        assert_eq!(l.as_slice(), ["line axes:", "line   x:", "line     max_travel_mm: 365.000", "line ok"]);
    }

    #[test]
    fn larger_buffer_from_device_settings() {
        let fake = Fake::default();
        let log = Log::default();
        let proto = Protocol { rx_buffer: 1024, ..Protocol::grbl(false) };
        let mut s = Streamer::new(fake.clone(), log.clone(), Arc::new(AtomicBool::new(false)), proto);
        let line = "G1 X10.000 Y10.000";
        let len = line.len() + 1;
        s.handle(Cmd::Job(vec![line.to_string(); 200])).unwrap();
        s.pump().unwrap();
        assert_eq!(s.inflight.len(), 1024 / len);
        assert!(s.inflight_bytes <= 1024 && s.inflight_bytes > RX_BUFFER);
    }

    #[test]
    fn respects_buffer_and_finishes_on_idle() {
        let fake = Fake::default();
        let log = Log::default();
        let mut s = Streamer::new(fake.clone(), log.clone(), Arc::new(AtomicBool::new(false)), Protocol::grbl(false));
        let lines: Vec<String> = (0..40).map(|i| format!("G1 X{i}.123 Y{i}.456 S500 F3000")).collect();
        let len = lines[0].len() + 1;
        s.handle(Cmd::Job(lines.clone())).unwrap();
        s.handle(Cmd::Job(vec!["; zweiter Job wird ignoriert".into()])).unwrap();
        s.pump().unwrap();
        // Nur so viele Zeilen, wie in 127 Bytes passen
        let first = sent_lines(&fake).len();
        assert_eq!(first, RX_BUFFER / len);
        assert!(s.inflight_bytes <= RX_BUFFER);
        // Bestätigungen nacheinander
        for _ in 0..40 {
            fake.reply.lock().unwrap().extend(b"ok\r\n");
            s.pump().unwrap();
            assert!(s.inflight_bytes <= RX_BUFFER);
        }
        assert_eq!(sent_lines(&fake), lines);
        assert!(s.job.as_ref().unwrap().finishing);
        fake.reply.lock().unwrap().extend(b"<Run|MPos:1,2,0|FS:0,0>\n");
        s.pump().unwrap();
        assert!(s.job.is_some());
        fake.reply.lock().unwrap().extend(b"<Idle|MPos:1,2,0|FS:0,0>\n");
        s.pump().unwrap();
        assert!(s.job.is_none());
        let l = log.0.lock().unwrap();
        assert!(l.iter().any(|x| x.starts_with("done true")), "{l:?}");
        assert!(!l.iter().any(|x| x == "line ok"), "Job-ok nicht melden");
    }

    #[test]
    fn alarm_aborts_job_and_comments_are_skipped() {
        let fake = Fake::default();
        let log = Log::default();
        let busy = Arc::new(AtomicBool::new(false));
        let mut s = Streamer::new(fake.clone(), log.clone(), busy.clone(), Protocol::grbl(false));
        s.handle(Cmd::Job(vec!["; Kopf".into(), "G21".into(), "".into(), "G0 X1".into()])).unwrap();
        assert!(busy.load(Ordering::SeqCst));
        s.pump().unwrap();
        assert_eq!(sent_lines(&fake), vec!["G21", "G0 X1"]);
        fake.reply.lock().unwrap().extend(b"ok\nALARM:1\n");
        s.pump().unwrap();
        assert!(s.job.is_none());
        assert!(!busy.load(Ordering::SeqCst));
        assert_eq!(s.inflight_bytes, 0);
        assert!(log.0.lock().unwrap().iter().any(|x| x.starts_with("done false")));
    }

    #[test]
    fn console_lines_and_telnet_filter() {
        let fake = Fake::default();
        let log = Log::default();
        let mut s = Streamer::new(fake.clone(), log.clone(), Arc::new(AtomicBool::new(false)), Protocol::grbl(true));
        s.handle(Cmd::Line("$I".into())).unwrap();
        s.pump().unwrap();
        assert_eq!(sent_lines(&fake), vec!["$I"]);
        fake.reply.lock().unwrap().extend([255u8, 251, 1]);
        fake.reply.lock().unwrap().extend(b"[VER:3.7 FluidNC]\r\nok\r\n");
        s.pump().unwrap();
        let l = log.0.lock().unwrap();
        assert_eq!(l.as_slice(), ["line [VER:3.7 FluidNC]", "line ok"]);
    }

    /// Über eine echte TCP-Verbindung (wie Telnet zu FluidNC) gegen eine nachgebildete Steuerung
    #[test]
    fn tcp_roundtrip_with_fake_controller() {
        use std::io::{BufRead, BufReader};
        use std::net::{TcpListener, TcpStream};
        let srv = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = srv.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (s, _) = srv.accept().unwrap();
            let mut w = s.try_clone().unwrap();
            let mut got = Vec::new();
            let mut r = BufReader::new(s);
            let mut buf = Vec::new();
            loop {
                buf.clear();
                if r.read_until(b'\n', &mut buf).unwrap() == 0 {
                    break;
                }
                // Statusabfragen kommen ohne Zeilenende vor den Zeilen an
                let mut line = String::from_utf8_lossy(&buf).trim().to_string();
                while line.starts_with('?') {
                    line.remove(0);
                    w.write_all(b"<Idle|MPos:0.000,0.000,0.000|FS:0,0>\r\n").unwrap();
                }
                if line.is_empty() {
                    continue;
                }
                got.push(line.clone());
                w.write_all(b"ok\r\n").unwrap();
                if line == "M2" {
                    // weiter Status liefern, bis der Client trennt
                    for _ in 0..20 {
                        std::thread::sleep(Duration::from_millis(50));
                        if w.write_all(b"<Idle|MPos:0.000,0.000,0.000|FS:0,0>\r\n").is_err() {
                            break;
                        }
                    }
                    break;
                }
            }
            got
        });
        let s = TcpStream::connect(addr).unwrap();
        s.set_read_timeout(Some(Duration::from_millis(10))).unwrap();
        let log = Log::default();
        let busy = Arc::new(AtomicBool::new(false));
        let (tx, rx) = std::sync::mpsc::channel();
        let lines: Vec<String> = (0..500).map(|i| format!("G1 X{}.5 Y{} S{} F3000", i % 37, i % 11, i % 1000)).chain(["M5".into(), "M2".into()]).collect();
        tx.send(Cmd::Job(lines.clone())).unwrap();
        let st = Streamer::new(s, log.clone(), busy.clone(), Protocol::grbl(true));
        let client = std::thread::spawn(move || st.run(rx));
        let t0 = Instant::now();
        while !log.0.lock().unwrap().iter().any(|x| x.starts_with("done")) {
            assert!(t0.elapsed() < Duration::from_secs(10), "Zeitüberschreitung: {:?}", log.0.lock().unwrap());
            std::thread::sleep(Duration::from_millis(20));
        }
        tx.send(Cmd::Close).unwrap();
        client.join().unwrap();
        assert_eq!(server.join().unwrap(), lines);
        assert!(!busy.load(Ordering::SeqCst));
        assert!(log.0.lock().unwrap().iter().any(|x| x.starts_with("done true")));
    }

    #[test]
    fn marlin_sends_line_by_line_and_pauses_on_host() {
        let fake = Fake::default();
        let log = Log::default();
        let proto = Protocol { telnet: false, sync: true, realtime: false, poll: Some("M114".into()), rx_buffer: RX_BUFFER };
        let mut s = Streamer::new(fake.clone(), log.clone(), Arc::new(AtomicBool::new(false)), proto);
        // Im Leerlauf fragt Marlin die Position mit M114 ab; dessen ok wird nicht gemeldet
        s.pump().unwrap();
        assert_eq!(sent_lines(&fake), vec!["M114"]);
        fake.reply.lock().unwrap().extend(b"X:10.00 Y:20.00 Z:0.00 E:0.00 Count X:800 Y:1600 Z:0\nok\n");
        s.pump().unwrap();
        fake.written.lock().unwrap().clear();
        s.handle(Cmd::Job(vec!["G1 X1".into(), "G1 X2".into(), "G1 X3".into(), "M400".into()])).unwrap();
        s.pump().unwrap();
        assert_eq!(sent_lines(&fake), vec!["G1 X1"], "immer nur eine Zeile unterwegs");
        fake.reply.lock().unwrap().extend(b"ok\n");
        s.pump().unwrap();
        assert_eq!(sent_lines(&fake), vec!["G1 X1", "G1 X2"]);
        s.handle(Cmd::Pause).unwrap();
        fake.reply.lock().unwrap().extend(b"ok\n");
        s.pump().unwrap();
        assert_eq!(sent_lines(&fake).len(), 2, "angehalten: nichts Neues senden");
        s.handle(Cmd::Resume).unwrap();
        for _ in 0..2 {
            s.pump().unwrap();
            fake.reply.lock().unwrap().extend(b"ok P15 B3\n");
        }
        s.pump().unwrap();
        assert_eq!(sent_lines(&fake), vec!["G1 X1", "G1 X2", "G1 X3", "M400"]);
        assert!(s.job.is_none());
        let l = log.0.lock().unwrap();
        assert!(l.iter().any(|x| x == "line <Hold>"));
        assert!(l.iter().any(|x| x.starts_with("done true")), "{l:?}");
        assert!(l.iter().any(|x| x.starts_with("line X:10.00")));
        assert!(!l.iter().any(|x| x.starts_with("line ok")), "{l:?}");
    }

    #[test]
    fn xtool_polls_as_line_when_idle_and_ends_job_on_last_ok() {
        let fake = Fake::default();
        let log = Log::default();
        let proto = Protocol { telnet: false, sync: false, realtime: true, poll: Some("?".into()), rx_buffer: RX_BUFFER };
        let mut s = Streamer::new(fake.clone(), log.clone(), Arc::new(AtomicBool::new(false)), proto);
        // Idle: `?` goes out as a whole line, never as the bare real-time byte; its ok is not reported
        s.pump().unwrap();
        assert_eq!(fake.written.lock().unwrap().as_slice(), b"?\n");
        fake.reply.lock().unwrap().extend(b"<MPos:1.000,2.000,0.000,0.000>\nok\nok:IDLE\n");
        s.pump().unwrap();
        fake.written.lock().unwrap().clear();
        s.handle(Cmd::Job(vec!["G1 X1 S100".into(), "M5".into(), "M2".into()])).unwrap();
        s.pump().unwrap();
        assert_eq!(fake.written.lock().unwrap().as_slice(), b"G1 X1 S100\nM5\nM2\n", "character counting, no poll during the job");
        s.handle(Cmd::Pause).unwrap();
        s.handle(Cmd::Resume).unwrap();
        fake.reply.lock().unwrap().extend(b"ok\nok\nok\n");
        s.pump().unwrap();
        // No state word from the controller: the last ok ends the job
        assert!(s.job.is_none());
        let w = fake.written.lock().unwrap().clone();
        assert!(w.starts_with(b"G1 X1 S100\nM5\nM2\n!~"), "{:?}", String::from_utf8_lossy(&w));
        assert!(!w.windows(2).any(|p| p[0] != b'\n' && p[1] == b'?'), "no bare ? byte");
        let l = log.0.lock().unwrap();
        assert!(l.iter().any(|x| x == "line <Idle>"), "{l:?}");
        assert!(l.iter().any(|x| x == "line <Run>"));
        assert!(l.iter().any(|x| x == "line <Hold>"));
        assert!(l.iter().any(|x| x.starts_with("line <MPos:1.000")));
        assert!(l.iter().any(|x| x.starts_with("done true")), "{l:?}");
        assert!(!l.iter().any(|x| x == "line ok"), "{l:?}");
    }

    #[test]
    fn stop_sends_hold_then_reset() {
        let fake = Fake::default();
        let mut s = Streamer::new(fake.clone(), Log::default(), Arc::new(AtomicBool::new(false)), Protocol::grbl(false));
        s.handle(Cmd::Job(vec!["G1 X1 F100".into(); 5])).unwrap();
        s.pump().unwrap();
        fake.written.lock().unwrap().clear();
        s.handle(Cmd::Stop).unwrap();
        assert_eq!(fake.written.lock().unwrap().as_slice(), b"!\x18");
        assert!(s.job.is_none());
        assert_eq!(s.inflight_bytes, 0);
    }
}
