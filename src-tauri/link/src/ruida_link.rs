//! Direkte Anbindung von Ruida-DSP-Steuerungen über UDP (Datenport 50200, Tastenport 50207)
//! oder USB-Seriell (FT245R).
//!
//! Nimmt dieselben `stream::Cmd`-Befehle entgegen wie `stream.rs` und meldet Status, Position,
//! Fortschritt und Job-Ende über `stream::Events` an die Oberfläche.

use crate::stream::{Cmd, Events};
use kizamubeam_core::ruida::{
    self, card_name, checked_payload, frame_targets, from_ruida_abs, lines_to_ruida, mem,
    mem_read_cmd, move_cmd, move_time_limit, packet, parse_feed, parse_jog_or_move,
    parse_mem_reply, split_plain_chunks, swizzle, swizzle_byte, to_ruida_abs, to_ruida_rel, u35,
    unswizzle, unswizzle_byte, validate_target_ip, FrameTarget, ACK, DEFAULT_MOVE_SPEED, ERR, NAK,
    STATUS_JOB_RUNNING, STATUS_MOVING, STATUS_PAUSED,
};
use std::io::{ErrorKind, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, TryRecvError};
use std::sync::Arc;
use std::time::{Duration, Instant};

const MAX_UDP_PAYLOAD: usize = 1000;
const MAX_RETRIES: usize = 3;
/// Time a data packet may wait for its ACK; real controllers time out after about 4 s.
const PACKET_TIMEOUT: Duration = Duration::from_millis(4000);
const QUERY_TIMEOUT: Duration = Duration::from_millis(500);
const POLL_INTERVAL: Duration = Duration::from_millis(250);
/// How long a sent job may report Idle before it counts as finished without ever running.
const JOB_START_GRACE: Duration = Duration::from_millis(1500);
/// Local ports the controller answers to. Real controllers reply to these fixed ports, not to the
/// sender's port (as MeerK40t, LightBurn, RDWorks and BurnCraft expect), so only one program on
/// the computer can talk to a Ruida controller at a time.
pub const REPLY_PORT: u16 = 40200;
pub const KEY_REPLY_PORT: u16 = 40207;
/// Distance (mm) within which a frame corner counts as reached.
const REACHED_MM: f64 = 0.1;
/// How long the head may stand still short of its target before it's treated as stuck.
const STALL: Duration = Duration::from_secs(3);

#[derive(Clone, Debug)]
pub struct RuidaConfig {
    pub bed_w: f64,
    pub bed_h: f64,
    pub origin: String,
    pub magic: Option<u8>,
}

impl Default for RuidaConfig {
    fn default() -> Self {
        Self {
            bed_w: 600.0,
            bed_h: 400.0,
            origin: "top-right".into(),
            magic: None,
        }
    }
}

pub trait RuidaTransport: Send {
    /// Sendet ein unverwürfeltes Befehlspaket und wartet auf ACK (mit Wiederholung bei NAK/Timeout).
    fn send_cmd(&mut self, plain: &[u8], magic: u8, timeout: Duration) -> Result<(), String>;

    /// Liest eine 14-Bit-Speicheradresse (`DA 00 hi lo`) und gibt die unverwürfelten Antwort-Nutzdaten zurück.
    fn read_mem(&mut self, addr: u32, magic: u8, timeout: Duration) -> Result<Vec<u8>, String>;

    /// Sendet einen unverwürfelten Tastenbefehl (`A5 50/51 ...`) über den Tastenport (oder als `A7` über den Datenport).
    fn send_key(&mut self, key_cmd: &[u8], magic: u8) -> Result<(), String>;

    /// Hinweis für die Fehlermeldung, wenn die Steuerung nicht antwortet.
    fn no_reply_hint(&self) -> Option<&'static str> {
        None
    }
}

pub struct UdpTransport {
    data: UdpSocket,
    keys: Option<UdpSocket>,
    /// False if another program holds UDP port 40200 and a random port was used instead.
    reply_port_bound: bool,
}

impl UdpTransport {
    pub fn connect(host: &str, data_port: u16, jog_port: u16) -> Result<Self, String> {
        let host = host.trim();
        if host.is_empty() {
            return Err("Keine IP-Adresse für die Ruida-Steuerung angegeben.".into());
        }
        let target: SocketAddr = (host, data_port)
            .to_socket_addrs()
            .map_err(|e| format!("{host}:{data_port}: {e}"))?
            .next()
            .ok_or_else(|| format!("{host}:{data_port}: Adresse nicht gefunden"))?;
        validate_target_ip(target.ip())?;

        let local_ip: IpAddr = match target.ip() {
            IpAddr::V4(v4) if v4.is_loopback() => Ipv4Addr::LOCALHOST.into(),
            IpAddr::V4(_) => Ipv4Addr::UNSPECIFIED.into(),
            IpAddr::V6(v6) if v6.is_loopback() => Ipv6Addr::LOCALHOST.into(),
            IpAddr::V6(_) => Ipv6Addr::UNSPECIFIED.into(),
        };
        // Bind the fixed reply port; if another program holds it, fall back to any port so that
        // controllers (and the Virtual Machine) that answer the sender still work.
        let bind = |port: u16| -> Result<(UdpSocket, bool), String> {
            match UdpSocket::bind(SocketAddr::new(local_ip, port)) {
                Ok(s) => Ok((s, true)),
                Err(e) if e.kind() == ErrorKind::AddrInUse => UdpSocket::bind(SocketAddr::new(local_ip, 0))
                    .map(|s| (s, false))
                    .map_err(|e| format!("UDP-Socket: {e}")),
                Err(e) => Err(format!("UDP-Socket: {e}")),
            }
        };
        let (data, reply_port_bound) = bind(REPLY_PORT)?;
        data.connect(target).map_err(|e| format!("{target}: {e}"))?;

        let keys = if jog_port > 0 {
            let mut key_target = target;
            key_target.set_port(jog_port);
            bind(KEY_REPLY_PORT).ok().and_then(|(s, _)| {
                s.connect(key_target).ok()?;
                s.set_read_timeout(Some(Duration::from_millis(250))).ok();
                Some(s)
            })
        } else {
            None
        };

        Ok(Self { data, keys, reply_port_bound })
    }

    fn drain_stale(&self) {
        let _ = self.data.set_nonblocking(true);
        let mut buf = [0u8; 512];
        while self.data.recv(&mut buf).is_ok() {}
        let _ = self.data.set_nonblocking(false);
    }
}

impl RuidaTransport for UdpTransport {
    fn no_reply_hint(&self) -> Option<&'static str> {
        (!self.reply_port_bound).then_some(
            "UDP-Port 40200 ist belegt. Bitte andere Lasersoftware (z. B. LightBurn, RDWorks) schließen und erneut verbinden.",
        )
    }

    fn send_cmd(&mut self, plain: &[u8], magic: u8, timeout: Duration) -> Result<(), String> {
        self.drain_stale();
        let pkt = packet(plain, magic);
        let want_ack = swizzle_byte(ACK, magic);
        let want_nak = swizzle_byte(NAK, magic);
        let want_err = swizzle_byte(ERR, magic);
        let _ = self.data.set_read_timeout(Some(timeout));
        let mut buf = [0u8; 512];

        // Resend after a NAK only: a late ACK would otherwise leave the data twice in the
        // controller (a job chunk or relative jog run twice). Stop/pause/resume are safe to repeat.
        let repeatable = is_repeatable(plain);
        for _ in 0..MAX_RETRIES {
            self.data
                .send(&pkt)
                .map_err(|e| format!("UDP-Senden fehlgeschlagen: {e}"))?;
            let deadline = Instant::now() + timeout;
            let mut nak = false;
            while Instant::now() < deadline {
                match self.data.recv(&mut buf) {
                    Ok(1) if buf[0] == want_ack => return Ok(()),
                    Ok(1) if buf[0] == want_nak => {
                        nak = true;
                        break;
                    }
                    Ok(1) if buf[0] == want_err => {
                        return Err("Die Ruida-Steuerung hat die Daten abgelehnt (Fehlerantwort 0xCD).".into())
                    }
                    Ok(_) => continue,
                    Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                        continue;
                    }
                    Err(e) => return Err(format!("UDP-Empfang fehlgeschlagen: {e}")),
                }
            }
            if !nak && !repeatable {
                break;
            }
        }
        Err("Keine Bestätigung (ACK) von der Ruida-Steuerung.".into())
    }

    fn read_mem(&mut self, addr: u32, magic: u8, timeout: Duration) -> Result<Vec<u8>, String> {
        self.drain_stale();
        let cmd = mem_read_cmd(addr);
        let pkt = packet(&cmd, magic);
        let want_ack = swizzle_byte(ACK, magic);
        let want_nak = swizzle_byte(NAK, magic);
        let _ = self.data.set_read_timeout(Some(timeout));
        let mut buf = [0u8; 512];

        for _ in 0..2 {
            self.data
                .send(&pkt)
                .map_err(|e| format!("UDP-Abfrage fehlgeschlagen: {e}"))?;
            let deadline = Instant::now() + timeout;
            while Instant::now() < deadline {
                match self.data.recv(&mut buf) {
                    Ok(1) if buf[0] == want_ack => continue,
                    Ok(1) if buf[0] == want_nak => break,
                    Ok(n) if n >= 4 => {
                        let raw = checked_payload(&buf[..n]).unwrap_or(&buf[..n]);
                        let plain = unswizzle(raw, magic);
                        if let Some((rep_addr, payload)) = parse_mem_reply(&plain) {
                            if rep_addr == addr {
                                return Ok(payload.to_vec());
                            }
                        }
                    }
                    Ok(_) => continue,
                    Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                        break;
                    }
                    Err(e) => return Err(format!("UDP-Empfang fehlgeschlagen: {e}")),
                }
            }
        }
        Err("Keine Antwort auf Speicherabfrage.".into())
    }

    fn send_key(&mut self, key_cmd: &[u8], magic: u8) -> Result<(), String> {
        if let Some(keys) = &self.keys {
            let _ = keys.send(key_cmd);
            let mut buf = [0u8; 16];
            let _ = keys.recv(&mut buf);
            Ok(())
        } else {
            let mut cmd = key_cmd.to_vec();
            if cmd.first() == Some(&0xA5) {
                cmd[0] = 0xA7;
            }
            self.send_cmd(&cmd, magic, QUERY_TIMEOUT)
        }
    }
}

/// USB link (FTDI FT245R as a serial port). Unlike UDP, the controller sends no ACK for data over
/// USB and the data carries no packet checksum (MeerK40t `usb_transport.py`): commands are written
/// once and never repeated. Only memory reads (`DA 00`) get a reply.
pub struct SerialRuidaTransport<P: Read + Write + Send> {
    port: P,
}

impl<P: Read + Write + Send> SerialRuidaTransport<P> {
    pub fn new(port: P) -> Self {
        Self { port }
    }

    /// Discards bytes left in the input buffer (late or unexpected replies) so the next memory
    /// reply starts at the first byte read.
    fn drain_input(&mut self) {
        let mut buf = [0u8; 64];
        for _ in 0..64 {
            match self.port.read(&mut buf) {
                Ok(n) if n > 0 => continue,
                _ => return,
            }
        }
    }
}

impl<P: Read + Write + Send> RuidaTransport for SerialRuidaTransport<P> {
    fn send_cmd(&mut self, plain: &[u8], magic: u8, _timeout: Duration) -> Result<(), String> {
        self.port
            .write_all(&swizzle(plain, magic))
            .and_then(|_| self.port.flush())
            .map_err(|e| format!("USB-Senden fehlgeschlagen: {e}"))
    }

    fn read_mem(&mut self, addr: u32, magic: u8, timeout: Duration) -> Result<Vec<u8>, String> {
        self.drain_input();
        let cmd = swizzle(&mem_read_cmd(addr), magic);
        let want_ack = swizzle_byte(ACK, magic);
        self.port
            .write_all(&cmd)
            .and_then(|_| self.port.flush())
            .map_err(|e| format!("USB-Abfrage fehlgeschlagen: {e}"))?;
        let deadline = Instant::now() + timeout;
        let mut acc = Vec::with_capacity(16);
        let mut buf = [0u8; 32];
        while Instant::now() < deadline {
            match self.port.read(&mut buf) {
                Ok(n) if n > 0 => {
                    for &b in &buf[..n] {
                        if acc.is_empty() && b == want_ack {
                            continue;
                        }
                        acc.push(unswizzle_byte(b, magic));
                    }
                    if acc.len() >= 9 {
                        if let Some((rep_addr, payload)) = parse_mem_reply(&acc) {
                            if rep_addr == addr {
                                return Ok(payload.to_vec());
                            }
                        }
                    }
                }
                Ok(_) => std::thread::sleep(Duration::from_millis(5)),
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(e) => return Err(format!("USB-Lesen fehlgeschlagen: {e}")),
            }
        }
        Err("Keine Antwort auf USB-Speicherabfrage.".into())
    }

    fn send_key(&mut self, key_cmd: &[u8], magic: u8) -> Result<(), String> {
        let mut cmd = key_cmd.to_vec();
        if cmd.first() == Some(&0xA5) {
            cmd[0] = 0xA7;
        }
        self.send_cmd(&cmd, magic, QUERY_TIMEOUT)
    }
}

/// Stop, pause and resume: sending them twice does no harm, so they are repeated when no ACK comes.
fn is_repeatable(plain: &[u8]) -> bool {
    matches!(plain, [0xD8, 0x01] | [0xD8, 0x02] | [0xD8, 0x03])
}

/// Lines that need nothing on a Ruida (units, distance mode, laser off, program end).
fn is_noop_line(line: &str) -> bool {
    line.starts_with(';')
        || line.starts_with('(')
        || matches!(line, "G21" | "G90" | "G91" | "G94" | "M5" | "M2" | "M30")
}

/// A line with a laser power above zero (`S…`): single lines only move the head on a Ruida.
fn fires_laser(line: &str) -> bool {
    line.split_whitespace()
        .filter_map(|t| t.strip_prefix('S').and_then(|v| v.parse::<f64>().ok()))
        .any(|s| s > 0.0)
}

/// Console text for a connected controller; an unknown card shows its id so it can be added to
/// `card_name`.
fn connected_name(id: u32) -> String {
    match card_name(id) {
        "Ruida DSP" => format!("Ruida DSP verbunden, Karten-ID 0x{id:08X}"),
        name => format!("{name} verbunden"),
    }
}

/// The device's "Start from" setting, as far as the Ruida link needs it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum StartFrom {
    Absolute,
    User,
    Current,
}

/// Why a driven move ended without reaching its target.
enum MoveEnd {
    /// Stopped, timed out or stalled; the message is for the user.
    Failed(String),
    /// The connection was closed.
    Closed,
}

pub struct RuidaStreamer<T: RuidaTransport, E: Events> {
    transport: T,
    events: E,
    busy: Arc<AtomicBool>,
    cfg: RuidaConfig,
    magic: u8,
    card_id: Option<u32>,
    /// Letzte bekannte Maschinenposition in KizamuBeam-Bettkoordinaten (mm, vorne links = 0,0)
    mpos: [f64; 3],
    /// Benutzer-Ursprung (Work Coordinate Offset) in Bettkoordinaten
    wco: [f64; 3],
    /// Device setting "Start from": decides whether the user origin applies (`RUIDA_START_FROM`).
    start_from: StartFrom,
    /// Last head position read from the controller, in Ruida coordinates (mm).
    rpos: Option<[f64; 2]>,
    state_name: &'static str,
}

impl<T: RuidaTransport, E: Events> RuidaStreamer<T, E> {
    /// Verbindet mit der Steuerung, erkennt ggf. das Magic-Byte anhand der Karten-ID-Abfrage
    /// und liest die Bettgröße aus.
    pub fn connect(
        mut transport: T,
        events: E,
        busy: Arc<AtomicBool>,
        cfg: RuidaConfig,
    ) -> Result<Self, String> {
        let candidates: Vec<u8> = match cfg.magic {
            Some(m) => vec![m],
            None => vec![0x88, 0x11, 0x38],
        };
        let mut detected_magic = candidates[0];
        let mut detected_card = None;
        for &m in &candidates {
            if let Ok(payload) = transport.read_mem(mem::CARD_ID, m, Duration::from_millis(600)) {
                if let Some(id) = u35(&payload) {
                    detected_magic = m;
                    detected_card = Some(id as u32);
                    break;
                }
            }
        }
        if detected_card.is_none() {
            return Err(transport.no_reply_hint().map(String::from).unwrap_or_else(|| {
                "Keine Antwort von der Ruida-Steuerung (Port 50200). Bitte IP-Adresse und Verbindung prüfen."
                    .into()
            }));
        }
        Ok(Self {
            transport,
            events,
            busy,
            cfg,
            magic: detected_magic,
            card_id: detected_card,
            mpos: [0.0, 0.0, 0.0],
            wco: [0.0, 0.0, 0.0],
            start_from: StartFrom::Absolute,
            rpos: None,
            state_name: "Idle",
        })
    }

    pub fn run(mut self, rx: Receiver<Cmd>) {
        if let Some(id) = self.card_id {
            self.events.line(&format!("[Ruida] {} (Magic 0x{:02X})", connected_name(id), self.magic));
        }
        self.poll_status();
        let mut last_poll = Instant::now();

        loop {
            let wait = POLL_INTERVAL.saturating_sub(last_poll.elapsed());
            match rx.recv_timeout(wait) {
                Ok(Cmd::Close) | Err(RecvTimeoutError::Disconnected) => {
                    self.busy.store(false, Ordering::SeqCst);
                    self.events.closed(None);
                    return;
                }
                Ok(cmd) => {
                    if !self.handle_cmd(cmd, &rx) {
                        self.busy.store(false, Ordering::SeqCst);
                        self.events.closed(None);
                        return;
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
            }
            if last_poll.elapsed() >= POLL_INTERVAL {
                self.poll_status();
                last_poll = Instant::now();
            }
        }
    }

    /// Reads state and position. Stops at the first unanswered read (e.g. while the controller
    /// homes), so a queued Stop is handled after one timeout instead of three.
    fn poll_status(&mut self) {
        self.read_status();
        self.emit_status();
    }

    fn read_status(&mut self) -> bool {
        self.rpos = None;
        let Ok(st_bytes) = self.transport.read_mem(mem::STATUS, self.magic, QUERY_TIMEOUT) else {
            return false;
        };
        if let Some(bits) = u35(&st_bytes) {
            let bits = bits as u32;
            self.state_name = if (bits & STATUS_PAUSED) != 0 {
                "Hold"
            } else if (bits & (STATUS_JOB_RUNNING | STATUS_MOVING)) != 0 {
                "Run"
            } else {
                "Idle"
            };
        } else {
            return false;
        }
        let read_mm = |tr: &mut T, addr: u32, magic: u8| {
            tr.read_mem(addr, magic, QUERY_TIMEOUT).ok().and_then(|b| ruida::mm(&b))
        };
        if let Some(rx) = read_mm(&mut self.transport, mem::POS_X, self.magic) {
            if let Some(ry) = read_mm(&mut self.transport, mem::POS_Y, self.magic) {
                self.rpos = Some([rx, ry]);
                let [bx, by] = from_ruida_abs(&self.cfg.origin, self.cfg.bed_w, self.cfg.bed_h, rx, ry);
                self.mpos[0] = bx;
                self.mpos[1] = by;
            }
        }
        self.rpos.is_some()
    }

    /// The offset that work coordinates use. A Ruida job with absolute coordinates ignores the
    /// user origin, so position, frame and moves must ignore it too.
    fn origin(&self) -> [f64; 3] {
        if self.start_from == StartFrom::Absolute {
            [0.0, 0.0, 0.0]
        } else {
            self.wco
        }
    }

    fn emit_status(&self) {
        if self.rpos.is_none() {
            self.events.line(&format!("<{}>", self.state_name));
            return;
        }
        let o = self.origin();
        let wx = self.mpos[0] - o[0];
        let wy = self.mpos[1] - o[1];
        let wz = self.mpos[2] - o[2];
        self.events.line(&format!(
            "<{}|MPos:{:.3},{:.3},{:.3}|WPos:{:.3},{:.3},{:.3}>",
            self.state_name, self.mpos[0], self.mpos[1], self.mpos[2], wx, wy, wz
        ));
    }

    fn handle_cmd(&mut self, cmd: Cmd, rx: &Receiver<Cmd>) -> bool {
        match cmd {
            Cmd::Close => return false,
            Cmd::Pause => {
                let _ = self.transport.send_cmd(&[0xD8, 0x02], self.magic, QUERY_TIMEOUT);
                self.state_name = "Hold";
                self.emit_status();
            }
            Cmd::Resume => {
                let _ = self.transport.send_cmd(&[0xD8, 0x03], self.magic, QUERY_TIMEOUT);
                self.state_name = "Run";
                self.emit_status();
            }
            Cmd::Stop => {
                let _ = self.transport.send_cmd(&[0xD8, 0x01], self.magic, QUERY_TIMEOUT);
                self.busy.store(false, Ordering::SeqCst);
                self.state_name = "Idle";
                self.emit_status();
            }
            Cmd::Realtime(b) => match b {
                b'!' => {
                    let _ = self.transport.send_cmd(&[0xD8, 0x02], self.magic, QUERY_TIMEOUT);
                }
                b'~' => {
                    let _ = self.transport.send_cmd(&[0xD8, 0x03], self.magic, QUERY_TIMEOUT);
                }
                0x18 => {
                    let _ = self.transport.send_cmd(&[0xD8, 0x01], self.magic, QUERY_TIMEOUT);
                }
                0x85 => {
                    let _ = self.transport.send_cmd(&[0xD8, 0x30], self.magic, QUERY_TIMEOUT);
                }
                b'?' => self.poll_status(),
                _ => {}
            },
            Cmd::Line(line) => self.handle_line(line.trim()),
            Cmd::FireLine { .. } => {} // Fire is never supported on Ruida.
            Cmd::FireStop { reply, .. } => { let _ = reply.send(Err("Testfeuer nicht unterstützt".into())); }
            Cmd::FireClose { reply, .. } => { let _ = reply.send(Err("Testfeuer nicht unterstützt".into())); return false; }
            Cmd::Frame(lines, return_at) => {
                let start = if self.read_status() && self.state_name == "Idle" { self.rpos } else { None };
                let Some(mut targets) = frame_targets(
                    &lines[..return_at], &self.cfg.origin, self.cfg.bed_w, self.cfg.bed_h, self.mpos, self.origin(),
                ) else {
                    self.events.done(false, "Rückfahrt mit diesem Rahmen nicht möglich.");
                    return true;
                };
                if let Some([x, y]) = start {
                    targets.push(FrameTarget { x, y, speed: DEFAULT_MOVE_SPEED });
                }
                return self.run_moves(&targets, rx);
            }
            Cmd::Job(lines) => {
                let targets = frame_targets(
                    &lines,
                    &self.cfg.origin,
                    self.cfg.bed_w,
                    self.cfg.bed_h,
                    self.mpos,
                    self.origin(),
                );
                match targets {
                    // Laser-off frames: one move at a time, each waited for (as BurnCraft does on
                    // real controllers) instead of a job without a header.
                    Some(t) if !t.is_empty() => {
                        if !self.run_moves(&t, rx) {
                            return false;
                        }
                    }
                    _ => {
                        let plain = self.lines_to_ruida(&lines);
                        self.execute_ruida_plain(&plain, rx);
                    }
                }
            }
            Cmd::RuidaJob(raw) => {
                let file_magic = ruida::magic_for_file(&raw);
                let plain = unswizzle(&raw, file_magic);
                // "Start from user origin": the job is relative to where the head stands, so the
                // head goes to the origin first. Uploads to the controller memory do not move.
                if self.start_from == StartFrom::User && ruida::upload_filename(&plain).is_none() {
                    let [x, y] = to_ruida_abs(&self.cfg.origin, self.cfg.bed_w, self.cfg.bed_h, self.wco[0], self.wco[1]);
                    let target = FrameTarget { x, y, speed: DEFAULT_MOVE_SPEED };
                    self.busy.store(true, Ordering::SeqCst);
                    match self.drive(&[target], rx, false) {
                        Ok(()) => {}
                        Err(MoveEnd::Closed) => return false,
                        Err(MoveEnd::Failed(msg)) => {
                            self.busy.store(false, Ordering::SeqCst);
                            self.state_name = "Idle";
                            self.emit_status();
                            self.events.done(false, &format!("Ursprung nicht erreicht: {msg}"));
                            return true;
                        }
                    }
                }
                self.execute_ruida_plain(&plain, rx);
            }
        }
        true
    }

    fn handle_line(&mut self, line: &str) {
        if line.is_empty() {
            return;
        }
        if line == "$$" {
            if let Ok(bx) = self.transport.read_mem(mem::BED_X, self.magic, QUERY_TIMEOUT) {
                if let Some(w) = ruida::mm(&bx) {
                    self.cfg.bed_w = w;
                    self.events.line(&format!("$130={w:.3}"));
                }
            }
            if let Ok(by) = self.transport.read_mem(mem::BED_Y, self.magic, QUERY_TIMEOUT) {
                if let Some(h) = ruida::mm(&by) {
                    self.cfg.bed_h = h;
                    self.events.line(&format!("$131={h:.3}"));
                }
            }
            self.events.line("ok");
            return;
        }
        if line == "$H" {
            let _ = self.transport.send_cmd(&[0xD8, 0x2A], self.magic, PACKET_TIMEOUT);
            self.poll_status();
            self.events.line("ok");
            return;
        }
        if line == "G92 X0 Y0" || line == "G10 L20 P1 X0 Y0" {
            self.wco[0] = self.mpos[0];
            self.wco[1] = self.mpos[1];
            let _ = self.transport.send_cmd(&[0xD8, 0x12], self.magic, QUERY_TIMEOUT);
            self.emit_status();
            if self.start_from == StartFrom::Absolute {
                self.events.line(
                    "[Ruida] Ursprung gespeichert. Er gilt bei „Starten ab: Benutzer-Ursprung“; mit „Absolute Koordinaten“ läuft der Job dort, wo er auf der Arbeitsfläche liegt.",
                );
            }
            self.events.line("ok");
            return;
        }
        if let Some(mode) = line.strip_prefix("RUIDA_START_FROM ") {
            // Sent by the app on connect and before jobs; no "ok", nothing waits for it.
            self.start_from = match mode.trim() {
                "user" => StartFrom::User,
                "current" => StartFrom::Current,
                _ => StartFrom::Absolute,
            };
            self.emit_status();
            return;
        }
        if line == "G92.1" || line.starts_with("G10 L20 P1 X") {
            self.wco = [0.0, 0.0, 0.0];
            self.emit_status();
            self.events.line("ok");
            return;
        }
        if let Some(rest) = line.strip_prefix("RUIDA_START_FILE ") {
            if let Ok(num) = rest.trim().parse::<u16>() {
                let cmd = ruida::select_and_start_file_cmd(num);
                let _ = self.transport.send_cmd(&cmd, self.magic, PACKET_TIMEOUT);
                self.poll_status();
            }
            self.events.line("ok");
            return;
        }
        if line == "RUIDA_DELETE_FILES" {
            let cmd = ruida::delete_all_files_cmd();
            let _ = self.transport.send_cmd(&cmd, self.magic, PACKET_TIMEOUT);
            self.events.line("ok");
            return;
        }
        if let Some(rest) = line.strip_prefix("RUIDA_KEY ") {
            let bytes: Vec<u8> = rest
                .split_whitespace()
                .filter_map(|s| u8::from_str_radix(s.trim_start_matches("0x"), 16).ok())
                .collect();
            if !bytes.is_empty() {
                let _ = self.transport.send_key(&bytes, self.magic);
            }
            self.events.line("ok");
            return;
        }
        if is_noop_line(line) {
            self.events.line("ok");
            return;
        }
        if let Some((rel, x, y)) = parse_jog_or_move(line).filter(|_| !fires_laser(line)) {
            let speed = parse_feed(line).map(|f| f / 60.0).unwrap_or(DEFAULT_MOVE_SPEED);
            let cmd = if rel {
                let [rdx, rdy] = to_ruida_rel(&self.cfg.origin, x.unwrap_or(0.0), y.unwrap_or(0.0));
                move_cmd(true, rdx, rdy, speed)
            } else {
                let o = self.origin();
                let tx = x.map(|v| v + o[0]).unwrap_or(self.mpos[0]);
                let ty = y.map(|v| v + o[1]).unwrap_or(self.mpos[1]);
                let [rx, ry] = to_ruida_abs(&self.cfg.origin, self.cfg.bed_w, self.cfg.bed_h, tx, ty);
                move_cmd(false, rx, ry, speed)
            };
            let _ = self.transport.send_cmd(&cmd, self.magic, PACKET_TIMEOUT);
            self.poll_status();
            self.events.line("ok");
            return;
        }
        // Answer like GRBL so the console and macros show that nothing happened
        self.events.line(&format!("error: Ruida unterstützt diesen Befehl nicht: {line}"));
    }

    /// Übersetzt einfache G0/G1-Zeilen (z. B. aus `frameGCode`) in unverwürfelte Ruida-Befehle.
    fn lines_to_ruida(&self, lines: &[String]) -> Vec<u8> {
        lines_to_ruida(
            lines,
            &self.cfg.origin,
            self.cfg.bed_w,
            self.cfg.bed_h,
            self.mpos,
            self.wco,
        )
    }

    /// Drives laser-off moves one at a time, waiting for each target before sending the next.
    /// Stops the machine if the user stops, if a move takes too long or if the head stalls short
    /// of its target. Returns false if the connection was closed meanwhile.
    fn run_moves(&mut self, targets: &[FrameTarget], rx: &Receiver<Cmd>) -> bool {
        let total = targets.len();
        self.busy.store(true, Ordering::SeqCst);
        self.events.progress(0, 0, total, 0);
        let result = self.drive(targets, rx, true);
        match result {
            Err(MoveEnd::Closed) => false,
            Err(MoveEnd::Failed(msg)) => {
                self.busy.store(false, Ordering::SeqCst);
                self.state_name = "Idle";
                self.emit_status();
                self.events.done(false, &msg);
                true
            }
            Ok(()) => {
                self.busy.store(false, Ordering::SeqCst);
                self.state_name = "Idle";
                self.emit_status();
                self.events.done(true, "");
                true
            }
        }
    }

    /// Drives the head through `targets`, waiting for each. On failure or close the head is stopped.
    fn drive(&mut self, targets: &[FrameTarget], rx: &Receiver<Cmd>, progress: bool) -> Result<(), MoveEnd> {
        self.state_name = "Run";
        self.emit_status();
        for (i, t) in targets.iter().enumerate() {
            let from = self.rpos;
            let result = pending_move_stop(rx)
                .and_then(|_| self.transport.send_cmd(&move_cmd(false, t.x, t.y, t.speed), self.magic, PACKET_TIMEOUT)
                    .map_err(MoveEnd::Failed))
                .and_then(|_| {
                    // Unknown start: assume the longest move on the bed.
                    let distance = from.map_or(self.cfg.bed_w.hypot(self.cfg.bed_h), |[x, y]| {
                        (t.x - x).hypot(t.y - y)
                    });
                    self.wait_until_at(t, move_time_limit(distance, t.speed), rx)
                });
            if let Err(e) = result {
                let _ = self.transport.send_cmd(&[0xD8, 0x01], self.magic, QUERY_TIMEOUT);
                if matches!(e, MoveEnd::Closed) {
                    self.busy.store(false, Ordering::SeqCst);
                }
                return Err(e);
            }
            if progress {
                self.events.progress(i + 1, i + 1, targets.len(), 0);
            }
        }
        Ok(())
    }

    /// Polls the head position until it is within [`REACHED_MM`] of `t`.
    fn wait_until_at(&mut self, t: &FrameTarget, limit: Duration, rx: &Receiver<Cmd>) -> Result<(), MoveEnd> {
        let started = Instant::now();
        let mut still: Option<([f64; 2], Instant)> = None;
        loop {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(Cmd::Stop) | Ok(Cmd::Realtime(0x18)) => return Err(MoveEnd::Failed("Abgebrochen".into())),
                Ok(Cmd::Close) | Err(RecvTimeoutError::Disconnected) => return Err(MoveEnd::Closed),
                _ => {}
            }
            self.rpos = None;
            self.poll_status();
            // A slow reply while the head moves is normal; only the overall limit counts then.
            if let Some(pos) = self.rpos {
                if (pos[0] - t.x).abs() < REACHED_MM && (pos[1] - t.y).abs() < REACHED_MM {
                    return pending_move_stop(rx);
                }
                match still {
                    Some((p, since)) if (p[0] - pos[0]).abs() < 0.01 && (p[1] - pos[1]).abs() < 0.01 => {
                        if since.elapsed() > STALL {
                            return Err(MoveEnd::Failed(
                                "Der Kopf ist vor dem Ziel stehen geblieben (außerhalb der Maschinengrenzen?).".into(),
                            ));
                        }
                    }
                    _ => still = Some((pos, Instant::now())),
                }
            }
            if started.elapsed() > limit {
                return Err(MoveEnd::Failed("Die Fahrt hat zu lange gedauert und wurde gestoppt.".into()));
            }
        }
    }

    fn execute_ruida_plain(&mut self, plain: &[u8], rx: &Receiver<Cmd>) {
        let upload_name = ruida::upload_filename(plain);
        let chunks = split_plain_chunks(plain, MAX_UDP_PAYLOAD);
        let total = chunks.len().max(1);
        self.busy.store(true, Ordering::SeqCst);
        if upload_name.is_none() {
            self.state_name = "Run";
            self.emit_status();
        }
        self.events.progress(0, 0, total, 0);

        for (i, chunk) in chunks.iter().enumerate() {
            while let Ok(cmd) = rx.try_recv() {
                match cmd {
                    Cmd::Stop => {
                        let _ = self.transport.send_cmd(&[0xD8, 0x01], self.magic, QUERY_TIMEOUT);
                        self.busy.store(false, Ordering::SeqCst);
                        self.state_name = "Idle";
                        self.emit_status();
                        self.events.done(false, "Abgebrochen");
                        return;
                    }
                    Cmd::Close => {
                        self.busy.store(false, Ordering::SeqCst);
                        return;
                    }
                    Cmd::Pause => {
                        let _ = self.transport.send_cmd(&[0xD8, 0x02], self.magic, QUERY_TIMEOUT);
                    }
                    Cmd::Resume => {
                        let _ = self.transport.send_cmd(&[0xD8, 0x03], self.magic, QUERY_TIMEOUT);
                    }
                    _ => {}
                }
            }
            if let Err(err) = self.transport.send_cmd(chunk, self.magic, PACKET_TIMEOUT) {
                self.busy.store(false, Ordering::SeqCst);
                self.state_name = "Idle";
                self.emit_status();
                self.events.done(false, &err);
                return;
            }
            self.events.progress(i + 1, i + 1, total, 0);
        }

        if let Some(fname) = upload_name {
            self.busy.store(false, Ordering::SeqCst);
            self.state_name = "Idle";
            self.emit_status();
            self.events
                .line(&format!("[Ruida] Datei {fname} im Controller-Speicher abgelegt."));
            self.events.done(true, "");
            return;
        }

        // Warten, bis die Steuerung den Auftrag abgearbeitet hat. Über USB gibt es kein ACK, daher
        // zählt „Idle“ erst, nachdem der Auftrag lief oder die Anlaufzeit vorbei ist.
        let started = Instant::now();
        let mut seen_running = false;
        loop {
            match rx.recv_timeout(Duration::from_millis(120)) {
                Ok(Cmd::Stop) => {
                    let _ = self.transport.send_cmd(&[0xD8, 0x01], self.magic, QUERY_TIMEOUT);
                    self.busy.store(false, Ordering::SeqCst);
                    self.state_name = "Idle";
                    self.emit_status();
                    self.events.done(false, "Abgebrochen");
                    return;
                }
                Ok(Cmd::Pause) => {
                    let _ = self.transport.send_cmd(&[0xD8, 0x02], self.magic, QUERY_TIMEOUT);
                    self.state_name = "Hold";
                    self.emit_status();
                }
                Ok(Cmd::Resume) => {
                    let _ = self.transport.send_cmd(&[0xD8, 0x03], self.magic, QUERY_TIMEOUT);
                    self.state_name = "Run";
                    self.emit_status();
                }
                Ok(Cmd::Close) | Err(RecvTimeoutError::Disconnected) => {
                    self.busy.store(false, Ordering::SeqCst);
                    return;
                }
                _ => {}
            }
            self.poll_status();
            if self.state_name != "Idle" {
                seen_running = true;
            } else if (seen_running && started.elapsed() >= Duration::from_millis(80))
                || started.elapsed() >= JOB_START_GRACE
            {
                break;
            }
        }

        self.busy.store(false, Ordering::SeqCst);
        self.state_name = "Idle";
        self.emit_status();
        self.events.done(true, "");
    }
}

/// Stop queued during a position poll must win over the next target, including the return.
fn pending_move_stop(rx: &Receiver<Cmd>) -> Result<(), MoveEnd> {
    loop {
        match rx.try_recv() {
            Ok(Cmd::Stop) | Ok(Cmd::Realtime(0x18)) => return Err(MoveEnd::Failed("Abgebrochen".into())),
            Ok(Cmd::Close) | Err(TryRecvError::Disconnected) => return Err(MoveEnd::Closed),
            Ok(_) => {}
            Err(TryRecvError::Empty) => return Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_broadcast_and_unspecified_ips() {
        assert!(validate_target_ip("0.0.0.0".parse().unwrap()).is_err());
        assert!(validate_target_ip("255.255.255.255".parse().unwrap()).is_err());
        assert!(validate_target_ip("192.168.1.255".parse().unwrap()).is_err());
        assert!(validate_target_ip("127.0.0.1".parse().unwrap()).is_ok());
        assert!(validate_target_ip("192.168.1.100".parse().unwrap()).is_ok());
    }

    #[test]
    fn parses_jog_and_move_commands() {
        assert_eq!(
            parse_jog_or_move("$J=G91 G21 X10 Y-5 F3000"),
            Some((true, Some(10.0), Some(-5.0)))
        );
        assert_eq!(
            parse_jog_or_move("$J=G90 G21 X120 Y80 F3000"),
            Some((false, Some(120.0), Some(80.0)))
        );
        assert_eq!(
            parse_jog_or_move("G0 X0 Y0"),
            Some((false, Some(0.0), Some(0.0)))
        );
    }

    use std::sync::mpsc::channel;
    use std::sync::Mutex;

    /// Serial port double: records writes and answers reads from a queue (empty = timeout).
    struct FakePort {
        writes: Arc<Mutex<Vec<Vec<u8>>>>,
        input: std::collections::VecDeque<u8>,
    }

    impl Read for FakePort {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.input.is_empty() {
                return Err(std::io::Error::new(ErrorKind::TimedOut, "timeout"));
            }
            let n = buf.len().min(self.input.len());
            for b in buf.iter_mut().take(n) {
                *b = self.input.pop_front().unwrap();
            }
            Ok(n)
        }
    }

    impl Write for FakePort {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.writes.lock().unwrap().push(buf.to_vec());
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn usb_sends_each_command_once_without_waiting_for_ack() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        let port = FakePort { writes: writes.clone(), input: Default::default() };
        let mut tr = SerialRuidaTransport::new(port);
        let started = Instant::now();
        let cmd = move_cmd(true, 10.0, 0.0, 50.0);
        tr.send_cmd(&cmd, 0x88, PACKET_TIMEOUT).unwrap();
        assert!(started.elapsed() < Duration::from_millis(100), "must not wait for an ACK");
        let w = writes.lock().unwrap();
        assert_eq!(w.len(), 1, "a jog must be written exactly once");
        assert_eq!(w[0], swizzle(&cmd, 0x88), "USB data has no checksum prefix");
    }

    /// UDP transport talking to a local socket that plays the controller.
    fn udp_pair() -> (UdpTransport, UdpSocket) {
        let ctrl = UdpSocket::bind("127.0.0.1:0").unwrap();
        ctrl.set_read_timeout(Some(Duration::from_millis(100))).unwrap();
        let data = UdpSocket::bind("127.0.0.1:0").unwrap();
        data.connect(ctrl.local_addr().unwrap()).unwrap();
        (UdpTransport { data, keys: None, reply_port_bound: true }, ctrl)
    }

    fn packets(ctrl: &UdpSocket) -> usize {
        let mut buf = [0u8; 2048];
        let mut n = 0;
        while ctrl.recv_from(&mut buf).is_ok() {
            n += 1;
        }
        n
    }

    #[test]
    fn udp_does_not_resend_data_after_a_timeout() {
        let (mut tr, ctrl) = udp_pair();
        let jog = move_cmd(true, 10.0, 0.0, 50.0);
        assert!(tr.send_cmd(&jog, 0x88, Duration::from_millis(150)).is_err());
        assert_eq!(packets(&ctrl), 1, "a late ACK must not leave the jog twice in the controller");
    }

    #[test]
    fn udp_resends_after_nak_and_repeats_stop() {
        let (mut tr, ctrl) = udp_pair();
        let peer = tr.data.local_addr().unwrap();
        let answer = std::thread::spawn(move || {
            let mut buf = [0u8; 2048];
            ctrl.recv_from(&mut buf).unwrap();
            ctrl.send_to(&[swizzle_byte(NAK, 0x88)], peer).unwrap();
            ctrl.recv_from(&mut buf).unwrap();
            ctrl.send_to(&[swizzle_byte(ACK, 0x88)], peer).unwrap();
            ctrl
        });
        tr.send_cmd(&[0xCC, 0x00], 0x88, Duration::from_millis(500)).unwrap();
        let ctrl = answer.join().unwrap();
        assert_eq!(packets(&ctrl), 0);
        assert!(tr.send_cmd(&[0xD8, 0x01], 0x88, Duration::from_millis(100)).is_err());
        assert_eq!(packets(&ctrl), MAX_RETRIES, "stop is repeated when no ACK comes");
    }

    #[test]
    fn unsupported_lines_report_an_error() {
        let log = Lines::default();
        let cfg = RuidaConfig { origin: "bottom-left".into(), magic: Some(0x88), ..Default::default() };
        let transport = FakeTransport { sent: Default::default(), pos: [0.0, 0.0], stuck: false };
        let mut st = RuidaStreamer::connect(transport, log.clone(), Arc::new(AtomicBool::new(false)), cfg).unwrap();
        for l in ["M5", "G21", "M3 S500", "G1 X10 Y10 S80 F600", "$J=G91 G21 Z5 F600", "$J=G91 G21 X5 F600"] {
            st.handle_line(l);
        }
        let out = log.0.lock().unwrap().clone();
        let tag = |l: &String| if l.starts_with("error") { "error" } else { "ok" };
        assert_eq!(out.iter().filter(|l| !l.starts_with('<')).map(tag).collect::<Vec<_>>(), ["ok", "ok", "error", "error", "error", "ok"]);
    }

    fn streamer_at(pos: [f64; 2]) -> (RuidaStreamer<FakeTransport, Lines>, Arc<Mutex<Vec<Vec<u8>>>>, Lines) {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let log = Lines::default();
        let cfg = RuidaConfig { origin: "bottom-left".into(), magic: Some(0x88), ..Default::default() };
        let transport = FakeTransport { sent: sent.clone(), pos, stuck: false };
        let mut st = RuidaStreamer::connect(transport, log.clone(), Arc::new(AtomicBool::new(false)), cfg).unwrap();
        st.poll_status();
        (st, sent, log)
    }

    #[test]
    fn absolute_start_ignores_the_user_origin() {
        let (mut st, _, log) = streamer_at([100.0, 50.0]);
        st.handle_line("G92 X0 Y0");
        let last = log.0.lock().unwrap().iter().rev().find(|l| l.starts_with('<')).cloned().unwrap();
        assert!(last.contains("WPos:100.000,50.000"), "{last}");
        st.handle_line("RUIDA_START_FROM user");
        let last = log.0.lock().unwrap().iter().rev().find(|l| l.starts_with('<')).cloned().unwrap();
        assert!(last.contains("WPos:0.000,0.000"), "{last}");
    }

    #[test]
    fn user_origin_job_moves_to_the_origin_first() {
        let (mut st, sent, _) = streamer_at([30.0, 40.0]);
        st.handle_line("G92 X0 Y0");
        st.handle_line("RUIDA_START_FROM user");
        st.transport.pos = [200.0, 100.0];
        st.poll_status();
        sent.lock().unwrap().clear();
        let (_tx, rx) = channel();
        let job = swizzle(&[0xD8, 0x00], 0x88);
        assert!(st.handle_cmd(Cmd::RuidaJob(job), &rx));
        let sent = sent.lock().unwrap();
        let mv = sent.iter().position(|c| c.windows(3).any(|w| w == [0xD9, 0x10, 0x00])).expect("move to origin");
        assert_eq!(st.transport.pos, [30.0, 40.0]);
        assert_eq!(mv, 0, "origin move comes first");
        assert!(sent.len() > 1, "then the job is sent");
    }

    #[derive(Clone, Default)]
    struct Lines(Arc<Mutex<Vec<String>>>);

    impl Events for Lines {
        fn line(&self, line: &str) {
            self.0.lock().unwrap().push(line.to_string());
        }
        fn progress(&self, _sent: usize, _acked: usize, _total: usize, _errors: usize) {}
        fn done(&self, _ok: bool, _message: &str) {}
        fn closed(&self, _reason: Option<String>) {}
    }

    #[test]
    fn usb_memory_read_skips_stale_input() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        // A stale byte sits in the buffer; the reply to the read arrives after it is drained.
        let port = FakePort { writes: writes.clone(), input: [0x42u8].into_iter().collect() };
        let mut tr = SerialRuidaTransport::new(port);
        tr.drain_input();
        assert!(tr.port.input.is_empty());
    }

    /// Simulated controller: the head jumps to each absolute move target unless `stuck`.
    struct FakeTransport {
        sent: Arc<Mutex<Vec<Vec<u8>>>>,
        pos: [f64; 2],
        stuck: bool,
    }

    impl RuidaTransport for FakeTransport {
        fn send_cmd(&mut self, plain: &[u8], _magic: u8, _timeout: Duration) -> Result<(), String> {
            self.sent.lock().unwrap().push(plain.to_vec());
            if let Some(i) = plain.windows(3).position(|w| w == [0xD9, 0x10, 0x00]) {
                if !self.stuck {
                    let x = ruida::mm(&plain[i + 3..i + 8]).unwrap();
                    let y = ruida::mm(&plain[i + 8..i + 13]).unwrap();
                    self.pos = [x, y];
                }
            }
            Ok(())
        }

        fn read_mem(&mut self, addr: u32, _magic: u8, _timeout: Duration) -> Result<Vec<u8>, String> {
            let um = |mm: f64| ruida::encode_i35((mm * 1000.0).round() as i64).to_vec();
            Ok(match addr {
                mem::CARD_ID => ruida::encode_u35(0x6445_0000 & 0x7FFF_FFFF).to_vec(),
                mem::POS_X => um(self.pos[0]),
                mem::POS_Y => um(self.pos[1]),
                _ => ruida::encode_u35(0).to_vec(),
            })
        }

        fn send_key(&mut self, _key_cmd: &[u8], _magic: u8) -> Result<(), String> {
            Ok(())
        }
    }

    #[derive(Clone, Default)]
    struct Log(Arc<Mutex<Vec<String>>>, Option<std::sync::mpsc::Sender<Cmd>>);

    impl Events for Log {
        fn line(&self, line: &str) {
            if line.contains("MPos:10.000,20.000,") {
                if let Some(tx) = &self.1 { let _ = tx.send(Cmd::Stop); }
            }
        }
        fn progress(&self, _sent: usize, _acked: usize, _total: usize, _errors: usize) {}
        fn done(&self, ok: bool, message: &str) {
            self.0.lock().unwrap().push(format!("done {ok} {message}"));
        }
        fn closed(&self, _reason: Option<String>) {}
    }

    fn frame(stuck: bool) -> (Vec<Vec<u8>>, Vec<String>) {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let log = Log::default();
        let transport = FakeTransport { sent: sent.clone(), pos: [0.0, 0.0], stuck };
        let cfg = RuidaConfig { origin: "bottom-left".into(), magic: Some(0x88), ..Default::default() };
        let streamer =
            RuidaStreamer::connect(transport, log.clone(), Arc::new(AtomicBool::new(false)), cfg).unwrap();
        let (tx, rx) = channel();
        let lines = ["G21", "G90", "G0 X10 Y20", "G1 X30 Y20 S0 F1200", "G1 X30 Y40", "G1 X10 Y20"];
        tx.send(Cmd::Job(lines.iter().map(|s| s.to_string()).collect())).unwrap();
        let worker = std::thread::spawn(move || streamer.run(rx));
        let deadline = Instant::now() + Duration::from_secs(20);
        while log.0.lock().unwrap().is_empty() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        tx.send(Cmd::Close).unwrap();
        worker.join().unwrap();
        let sent = sent.lock().unwrap().clone();
        let log = log.0.lock().unwrap().clone();
        (sent, log)
    }

    #[test]
    fn frame_moves_corner_by_corner_with_speed() {
        let (sent, log) = frame(false);
        assert_eq!(log, vec!["done true ".to_string()]);
        let moves: Vec<&Vec<u8>> = sent.iter().filter(|c| c.starts_with(&[0xC9, 0x02])).collect();
        assert_eq!(moves.len(), 4, "start corner and three frame corners");
        assert!(moves.iter().all(|c| c[7..10] == [0xD9, 0x10, 0x00]));
        assert!(!sent.iter().any(|c| c.last() == Some(&0xD7)), "no header-less mini job");
    }

    #[test]
    fn frame_stops_when_the_head_stalls() {
        let (sent, log) = frame(true);
        assert_eq!(log.len(), 1);
        assert!(log[0].starts_with("done false"), "{log:?}");
        assert_eq!(sent.last().unwrap(), &vec![0xD8, 0x01]);
    }

    #[test]
    fn frame_returns_to_native_position_unless_stopped_during_final_poll() {
        for cancel in [false, true] {
            let (tx, rx) = channel();
            let log = Log(Arc::default(), if cancel { Some(tx.clone()) } else { None });
            let sent = Arc::new(Mutex::new(Vec::new()));
            let transport = FakeTransport { sent: sent.clone(), pos: [5.0, 6.0], stuck: false };
            let cfg = RuidaConfig { origin: "bottom-left".into(), magic: Some(0x88), ..Default::default() };
            let mut streamer = RuidaStreamer::connect(transport, log.clone(), Arc::new(AtomicBool::new(false)), cfg).unwrap();
            let lines = ["G90", "G0 X30 Y20", "G1 X10 Y20 S0", "G0"].map(String::from).to_vec();
            streamer.handle_cmd(Cmd::Frame(lines, 3), &rx);
            assert_eq!(streamer.rpos, Some(if cancel { [10.0, 20.0] } else { [5.0, 6.0] }));
            assert_eq!(sent.lock().unwrap().iter().filter(|c| c.starts_with(&[0xC9, 0x02])).count(), if cancel { 2 } else { 3 });
            assert_eq!(log.0.lock().unwrap()[0].starts_with("done true"), !cancel);
        }
    }
}
