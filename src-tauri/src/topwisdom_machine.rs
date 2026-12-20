//! TopWisdom TL-410C as a KizamuBeam machine backend (serial Session + GRBL-like status).
//!
//! Laser-on test branch: connect, status, jog, move, frame, stop, Save/upload.
//! PC Start stores the LCD path `.out`. Host Start-tail stays **off by default**
//! and is sent only when the testing checkbox sets `;KB_TW_START_TAIL=1`.
//! Virtual/shop tube stays off.
//!
//! Shared Move/Frame path (Save/upload emit path layers):
//! - relative `$J=G91` → D2 Axis Control steps (`0x24`)
//! - absolute `G0` / `$J=G90` / Frame·Contour → OnlineOperate **`0x2C` / `0x85`**
//!   (Contour densifies chords + mid-stream fire without per-chord settle; endpoints settle)
//! - Upload-only `.out` (`;KB_TW_UPLOAD=1`) → [`build_out_from_gcode_lines`] (path/AABB)
//! - **Start** (when `TOPWISDOM_START_ENABLED`) uses the **same LCD path builder as Save**
//!   — **never** [`kizamubeam_core::topwisdom_body::build_centred_job_out`] (extents scaffold).
//!   Default: serial **store only**; panel Start fires. Host Start-tail only when the
//!   testing checkbox requests it (`;KB_TW_START_TAIL=1`).
//!
//! Live proof (msi COM3): relative D2 jog; abs `0x2C`/`0x85`; path `.out` transfer; panel
//! Range/LCD. Host Start-tail default off; virtual tube stays off.

use kizamubeam_link::stream::{Cmd, Events};
use kizamubeam_core::ruida::{
    from_ruida_abs, parse_feed, parse_jog_or_move, to_ruida_abs, to_ruida_rel,
};
use kizamubeam_core::topwisdom_body::build_out_from_gcode_lines;
use kizamubeam_core::topwisdom_session::{Session, TopWisdomTransport};
use kizamubeam_core::topwisdom_virtual::VirtualTl410;
use kizamubeam_core::topwisdom_wire::{vendor_mm_to_um, SERIAL_CANCEL_CHUNK, XOR_KEY_DEFAULT};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, TryRecvError};
use std::sync::Arc;
use std::time::{Duration, Instant};

const POLL_INTERVAL: Duration = Duration::from_millis(400);
/// Live Start allowed on this laser-on test branch. `run_job` builds path/AABB `.out`
/// (Save/LCD encoder) and serial-stores it — never the centred extents scaffold.
const TOPWISDOM_START_ENABLED: bool = true;
/// Job marker from the testing checkbox under Start. Default Start omits it.
const KB_TW_START_TAIL: &str = ";KB_TW_START_TAIL=1";
/// Per-command relative D2 jog clamp (50 mm).
const MAX_JOG_UM: i64 = 50_000;
/// Default bed when connect params are missing (TL-410C).
const DEFAULT_BED_X_UM: i64 = 700_000;
const DEFAULT_BED_Y_UM: i64 = 500_000;
/// Axis Control absolute speed percent (`0x2C` / FUN_18000ab30) — matches Home smoke.
const ABS_MOVE_SPEED_PCT: i32 = 100;
/// Contour/Frame densify chord (mm). Same 0.050 mm curve tolerance as circle sampling.
const FRAME_MAX_CHORD_MM: f64 = kizamubeam_core::topwisdom_geom::CURVE_TOLERANCE_MM;
/// Travel pace at 100% Axis Control for Contour stream (matches `feed_to_speed_pct`).
const FRAME_SPEED_MM_PER_MIN_AT_100: f64 = 3000.0;

struct SerialIo {
    port: Box<dyn serialport::SerialPort>,
}

impl TopWisdomTransport for SerialIo {
    fn write_all(&mut self, data: &[u8]) -> Result<(), String> {
        self.port.write_all(data).map_err(|e| e.to_string())?;
        self.port.flush().map_err(|e| e.to_string())
    }

    fn read_timeout(&mut self, buf: &mut [u8], timeout: Duration) -> Result<usize, String> {
        let deadline = Instant::now() + timeout;
        loop {
            match self.port.read(buf) {
                Ok(0) => {}
                Ok(n) => return Ok(n),
                Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {}
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(e) => return Err(e.to_string()),
            }
            if Instant::now() >= deadline {
                return Ok(0);
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

/// Real COM or the in-process virtual TL-410C (same Session path as shop hardware).
enum TwIo {
    Serial(SerialIo),
    Virtual(VirtualTl410),
}

impl TopWisdomTransport for TwIo {
    fn write_all(&mut self, data: &[u8]) -> Result<(), String> {
        match self {
            Self::Serial(s) => s.write_all(data),
            Self::Virtual(v) => v.write_all(data),
        }
    }

    fn read_timeout(&mut self, buf: &mut [u8], timeout: Duration) -> Result<usize, String> {
        match self {
            Self::Serial(s) => s.read_timeout(buf, timeout),
            Self::Virtual(v) => v.read_timeout(buf, timeout),
        }
    }
}

pub struct TopWisdomStreamer<E: Events> {
    sess: Session<TwIo>,
    events: E,
    busy: Arc<AtomicBool>,
    /// KizamuBeam bed mm (front-left origin); converted from/to wire via `origin`.
    mpos: [f64; 3],
    /// Work-area extents from connect `D4` ids `0x26`/`0x36` (µm).
    bed_x_um: i64,
    bed_y_um: i64,
    /// Panel work-origin corner (same vocabulary as Ruida): TL-410C shop default `top-right`.
    origin: String,
    state_name: &'static str,
    /// Soft-cancel for in-progress frame/job (UI Stop / 0x18), plus RE-mapped `D1 01`.
    cancel: bool,
    /// Shared with [`Session::send_out_file_ex`] so Stop aborts mid-transfer.
    cancel_flag: Arc<AtomicBool>,
    /// Default `.out` filename when the job lines omit `;KB_OUT=`.
    upload_name: String,
}

impl<E: Events> TopWisdomStreamer<E> {
    pub fn connect(
        port: Box<dyn serialport::SerialPort>,
        events: E,
        busy: Arc<AtomicBool>,
        upload_name: Option<String>,
        origin: Option<String>,
        bed_w_mm: Option<f64>,
        bed_h_mm: Option<f64>,
    ) -> Result<Self, String> {
        let mut port = port;
        let _ = port.write_request_to_send(true);
        Self::connect_io(
            TwIo::Serial(SerialIo { port }),
            events,
            busy,
            upload_name,
            origin,
            bed_w_mm,
            bed_h_mm,
        )
    }

    /// Connect the existing TopWisdom driver to the in-process virtual TL-410C.
    pub fn connect_virtual(
        events: E,
        busy: Arc<AtomicBool>,
        upload_name: Option<String>,
        origin: Option<String>,
        bed_w_mm: Option<f64>,
        bed_h_mm: Option<f64>,
    ) -> Result<Self, String> {
        Self::connect_io(
            TwIo::Virtual(VirtualTl410::new()),
            events,
            busy,
            upload_name,
            origin,
            bed_w_mm,
            bed_h_mm,
        )
    }

    fn connect_io(
        io: TwIo,
        events: E,
        busy: Arc<AtomicBool>,
        upload_name: Option<String>,
        origin: Option<String>,
        bed_w_mm: Option<f64>,
        bed_h_mm: Option<f64>,
    ) -> Result<Self, String> {
        let mut sess = Session::new(io)
            .with_xor_key(XOR_KEY_DEFAULT)
            .with_timeouts(Duration::from_millis(40), Duration::from_millis(900));
        let info = sess.connect()?;
        let ver = info.version_fields.join(" ");
        let upload_name = kizamubeam_core::topwisdom::sanitize_out_filename(
            upload_name.as_deref().unwrap_or("KIZAMU"),
        );
        // Prefer device bed (KB UI) for origin remap so corners match the drawn workspace;
        // fall back to connect D4 0x26/0x36, then TL-410C defaults.
        let bed_x_um = bed_w_mm
            .filter(|w| w.is_finite() && *w > 1.0)
            .map(|w| vendor_mm_to_um(w))
            .filter(|u| *u > 0)
            .unwrap_or_else(|| {
                if info.param_0x26 > 0 {
                    info.param_0x26
                } else {
                    DEFAULT_BED_X_UM
                }
            });
        let bed_y_um = bed_h_mm
            .filter(|h| h.is_finite() && *h > 1.0)
            .map(|h| vendor_mm_to_um(h))
            .filter(|u| *u > 0)
            .unwrap_or_else(|| {
                if info.param_0x36 > 0 {
                    info.param_0x36
                } else {
                    DEFAULT_BED_Y_UM
                }
            });
        let origin = {
            let o = origin.unwrap_or_else(|| "top-right".into());
            match o.as_str() {
                "top-left" | "bottom-left" | "bottom-right" | "top-right" => o,
                _ => "top-right".into(),
            }
        };
        events.line(&format!(
            "[TopWisdom] connected bed≈{:.0}×{:.0} mm · origin={origin} · {ver} · \
             upload={upload_name} · abs Move=0x2C/85 (bed↔wire remapped)",
            bed_x_um as f64 / 1000.0,
            bed_y_um as f64 / 1000.0
        ));
        let mut s = Self {
            sess,
            events,
            busy,
            mpos: [0.0, 0.0, 0.0],
            bed_x_um,
            bed_y_um,
            origin,
            state_name: "Idle",
            cancel: false,
            cancel_flag: Arc::new(AtomicBool::new(false)),
            upload_name,
        };
        s.poll_status();
        Ok(s)
    }

    fn bed_w_mm(&self) -> f64 {
        self.bed_x_um as f64 / 1000.0
    }

    fn bed_h_mm(&self) -> f64 {
        self.bed_y_um as f64 / 1000.0
    }

    /// Wire µm (panel frame) → KizamuBeam bed mm (front-left).
    fn wire_um_to_bed_mm(&self, x_um: i64, y_um: i64) -> [f64; 2] {
        from_ruida_abs(
            &self.origin,
            self.bed_w_mm(),
            self.bed_h_mm(),
            x_um as f64 / 1000.0,
            y_um as f64 / 1000.0,
        )
    }

    /// KizamuBeam bed mm → wire µm for `0x2C` / clamps.
    fn bed_mm_to_wire_um(&self, x: f64, y: f64) -> (i64, i64) {
        let [wx, wy] = to_ruida_abs(&self.origin, self.bed_w_mm(), self.bed_h_mm(), x, y);
        (
            vendor_mm_to_um(wx).clamp(0, self.bed_x_um),
            vendor_mm_to_um(wy).clamp(0, self.bed_y_um),
        )
    }

    pub fn run(mut self, rx: Receiver<Cmd>) {
        let mut last_poll = Instant::now();
        loop {
            let wait = POLL_INTERVAL.saturating_sub(last_poll.elapsed());
            match rx.recv_timeout(wait) {
                Ok(Cmd::Close) | Err(RecvTimeoutError::Disconnected) => {
                    let _ = self.sess.disconnect();
                    self.busy.store(false, Ordering::SeqCst);
                    self.events.closed(None);
                    return;
                }
                Ok(cmd) => {
                    if !self.handle_cmd(cmd, &rx) {
                        let _ = self.sess.disconnect();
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

    fn poll_status(&mut self) {
        match self.sess.read_position_retries(3) {
            Ok(p) => {
                let [bx, by] = self.wire_um_to_bed_mm(p.x, p.y);
                self.mpos[0] = bx;
                self.mpos[1] = by;
                if !self.busy.load(Ordering::SeqCst) {
                    self.state_name = "Idle";
                }
            }
            Err(_) => {}
        }
        self.emit_status();
    }

    /// After host motion: refresh KB/wire MPos (`D1 12` + Axis `0x2A`).
    /// Physical panel LCD does not follow host OnlineOperate (panel key UI only).
    fn sync_host_mpos_after_motion(&mut self) {
        match self.sess.refresh_host_position() {
            Ok(p) => {
                let [bx, by] = self.wire_um_to_bed_mm(p.x, p.y);
                self.mpos[0] = bx;
                self.mpos[1] = by;
            }
            Err(_) => {
                self.poll_status();
                return;
            }
        }
        self.emit_status();
    }

    fn emit_status(&self) {
        self.events.line(&format!(
            "<{}|MPos:{:.3},{:.3},{:.3}|WPos:{:.3},{:.3},{:.3}>",
            self.state_name,
            self.mpos[0],
            self.mpos[1],
            self.mpos[2],
            self.mpos[0],
            self.mpos[1],
            self.mpos[2]
        ));
    }

    fn request_cancel(&mut self) {
        self.cancel = true;
        self.cancel_flag.store(true, Ordering::SeqCst);
        self.busy.store(false, Ordering::SeqCst);
        self.state_name = "Idle";
        match self.sess.job_stop() {
            Ok(()) => self.events.line(
                "[TopWisdom] stop: D1 01 (OnlineOperate 0x0D, RE) + cancel pending moves",
            ),
            Err(e) => self.events.line(&format!(
                "[TopWisdom] stop: cancel pending moves; wire D1 01 failed: {e}"
            )),
        }
        self.emit_status();
    }

    fn handle_cmd(&mut self, cmd: Cmd, rx: &Receiver<Cmd>) -> bool {
        match cmd {
            Cmd::Close => return false,
            Cmd::Pause => {
                match self.sess.job_pause() {
                    Ok(()) => {
                        self.state_name = "Hold";
                        self.events
                            .line("[TopWisdom] pause: D1 02 (OnlineOperate 0x0B, RE)");
                    }
                    Err(e) => self
                        .events
                        .line(&format!("[TopWisdom] pause wire failed: {e}")),
                }
                self.emit_status();
            }
            Cmd::Resume => {
                match self.sess.job_resume() {
                    Ok(()) => {
                        self.state_name = "Run";
                        self.events
                            .line("[TopWisdom] resume: D1 03 (OnlineOperate 0x0C, RE)");
                    }
                    Err(e) => self
                        .events
                        .line(&format!("[TopWisdom] resume wire failed: {e}")),
                }
                self.emit_status();
            }
            Cmd::Stop => self.request_cancel(),
            Cmd::Realtime(b) => match b {
                b'?' => self.poll_status(),
                0x18 => self.request_cancel(),
                _ => {}
            },
            Cmd::Line(line) => self.handle_line(line.trim(), rx),
            Cmd::FireLine { .. } => {}
            Cmd::FireStop { reply, .. } => {
                let _ = reply.send(Err("Testfeuer nicht unterstützt".into()));
            }
            Cmd::FireClose { reply, .. } => {
                let _ = reply.send(Err("Testfeuer nicht unterstützt".into()));
                return false;
            }
            Cmd::Frame(lines, return_at) => {
                let path = &lines[..return_at.min(lines.len())];
                self.run_frame(path, rx);
            }
            Cmd::Job(lines) => self.run_job(&lines, rx), // name via ;KB_OUT= or upload_name
            Cmd::RuidaJob(_) => {
                self.events.done(
                    false,
                    "TopWisdom erwartet .out, kein Ruida-.rd. Gerät auf TopWisdom stellen.",
                );
            }
        }
        true
    }

    /// GRBL-shaped ack so macros / `query` can wait (TW has no native `ok` stream).
    fn ack_ok(&self) {
        self.events.line("ok");
    }

    fn ack_err(&self, msg: &str) {
        self.events.line(&format!("error: {msg}"));
    }

    fn handle_line(&mut self, line: &str, rx: &Receiver<Cmd>) {
        if line.is_empty()
            || matches!(
                line,
                "G21" | "G90" | "G91" | "G94" | "M5" | "M2" | "M30" | "M400"
            )
            || line.starts_with("G92")
            || line.starts_with("G10 ")
            || line.starts_with("G10L")
        {
            // M400 / G92 / G10 = GRBL fences & work-offset; TW has no equivalent — swallow + ok.
            self.ack_ok();
            return;
        }
        if line == "$X" {
            // AutoLaser 复位 — OnlineOperate 0x4D / D6+zeros (RE). Alarm-clear effect untested.
            match self.sess.soft_reset() {
                Ok(()) => {
                    self.state_name = "Idle";
                    self.events.line(
                        "[TopWisdom] soft reset: 0x4D/D6 (复位); alarm-clear untested live",
                    );
                    self.poll_status();
                    self.ack_ok();
                }
                Err(e) => self.ack_err(&format!("soft reset failed: {e}")),
            }
            return;
        }
        if line == "$H" {
            // Panel work-origin = wire (0,0), not KB front-left. Seek wire zeros directly.
            // Not machine limit-seek (机器原点 0x2B/D2 ch3 stays unwired — unsafe).
            self.cancel = false;
            self.busy.store(true, Ordering::SeqCst);
            self.state_name = "Run";
            self.emit_status();
            let r = self.goto_wire_um(0, 0, Some(rx), ABS_MOVE_SPEED_PCT);
            self.busy.store(false, Ordering::SeqCst);
            self.cancel = false;
            self.state_name = "Idle";
            self.emit_status();
            match r {
                Ok(()) => {
                    self.events.line(
                        "[TopWisdom] home: 0x2C/85 wire (0,0) work-origin (live-proven); \
                         not machine 机器原点",
                    );
                    self.ack_ok();
                }
                Err(e) => self.ack_err(&format!("home 0x2C failed: {e}")),
            }
            return;
        }
        if let Some((rel, x, y)) = parse_jog_or_move(line) {
            let speed = feed_to_speed_pct(parse_feed(line));
            if !rel {
                // AutoLaser-style absolute: 0x2C / 0x85 + work µm (Move click / selection / G0).
                let tx = x.unwrap_or(self.mpos[0]);
                let ty = y.unwrap_or(self.mpos[1]);
                self.cancel = false;
                self.busy.store(true, Ordering::SeqCst);
                self.state_name = "Run";
                self.emit_status();
                let r = self.goto_abs_mm(tx, ty, Some(rx), speed);
                self.busy.store(false, Ordering::SeqCst);
                self.cancel = false;
                self.state_name = "Idle";
                self.poll_status();
                match r {
                    Ok(()) => {
                        self.events.line(&format!(
                            "[TopWisdom] abs goto 0x2C/85 → X{tx:.3} Y{ty:.3} mm (speed {speed}%)"
                        ));
                        self.ack_ok();
                    }
                    Err(e) => self.ack_err(&format!("abs move error: {e}")),
                }
                return;
            }
            let [rdx, rdy] = to_ruida_rel(&self.origin, x.unwrap_or(0.0), y.unwrap_or(0.0));
            let dx = clamp_jog(vendor_mm_to_um(rdx));
            let dy = clamp_jog(vendor_mm_to_um(rdy));
            self.busy.store(true, Ordering::SeqCst);
            self.state_name = "Run";
            self.emit_status();
            let r = self.jog_um(dx, dy);
            self.busy.store(false, Ordering::SeqCst);
            self.state_name = "Idle";
            self.poll_status();
            match r {
                Ok(()) => self.ack_ok(),
                Err(e) => self.ack_err(&format!("jog error: {e}")),
            }
            return;
        }
        if line == "$I" || line == "$$" || line.starts_with("$I") {
            self.events.line(
                "[TopWisdom] no GRBL $$/$I — use Move jog (D2), abs G0/$J=G90 (0x2C/85), \
                 Home ($H), $X soft-reset, or Start (.out)",
            );
            self.ack_err("unsupported $$/$I on TopWisdom");
            return;
        }
        self.ack_err(&format!("ignored: {line}"));
    }

    fn run_frame(&mut self, lines: &[String], rx: &Receiver<Cmd>) {
        self.cancel = false;
        self.cancel_flag.store(false, Ordering::SeqCst);
        let Some(raw_pts) = laser_off_path_mm(lines) else {
            self.events.done(
                false,
                "TopWisdom: Rahmen nur ohne Laserleistung (S0) — Kontur mit S>0 abgelehnt.",
            );
            return;
        };
        if raw_pts.is_empty() {
            self.events.done(false, "TopWisdom: leerer Rahmen.");
            return;
        }
        // Densify hull / AABB edges so Contour curves are not sparse stop-go chords.
        let pts = densify_path_mm(&raw_pts, FRAME_MAX_CHORD_MM);
        let speed = lines
            .iter()
            .find_map(|l| parse_feed(l))
            .map(|f| feed_to_speed_pct(Some(f)))
            .unwrap_or(ABS_MOVE_SPEED_PCT);
        self.busy.store(true, Ordering::SeqCst);
        self.state_name = "Run";
        self.emit_status();
        let start = (self.mpos[0], self.mpos[1]);
        let mut ok = true;
        let mut msg = String::new();
        let last = pts.len().saturating_sub(1);
        for (i, &(x, y)) in pts.iter().enumerate() {
            if self.poll_cancel(rx) {
                ok = false;
                msg = "Abgebrochen".into();
                break;
            }
            // Settle only at first / last vertex; stream mid-chords without drain+poll wait.
            let settle = i == 0 || i == last;
            let r = if settle {
                self.goto_abs_mm(x, y, Some(rx), speed)
            } else {
                self.goto_abs_mm_stream(x, y, Some(rx), speed)
            };
            if let Err(e) = r {
                ok = false;
                msg = e;
                break;
            }
            self.events.progress(i + 1, i + 1, pts.len(), 0);
        }
        if ok && !self.cancel {
            // Return to start (shared Frame return_at path already truncated; still park).
            let _ = self.goto_abs_mm(start.0, start.1, Some(rx), speed);
        }
        self.busy.store(false, Ordering::SeqCst);
        self.state_name = "Idle";
        self.poll_status();
        if ok && !self.cancel {
            self.events.done(true, "Rahmen fertig.");
        } else {
            self.events.done(false, if msg.is_empty() { "Rahmen abgebrochen." } else { &msg });
        }
        self.cancel = false;
    }

    fn run_job(&mut self, lines: &[String], rx: &Receiver<Cmd>) {
        self.cancel = false;
        self.cancel_flag.store(false, Ordering::SeqCst);
        // `;KB_TW_UPLOAD=1` → store only (Ruida “In Steuerung speichern” parity).
        // Plain Start stores the LCD path `.out`. Host Start-tail only when the
        // testing checkbox requested it (`;KB_TW_START_TAIL=1`); default off.
        let upload_only = lines.iter().any(|l| l.trim() == ";KB_TW_UPLOAD=1");
        if !upload_only && !TOPWISDOM_START_ENABLED {
            self.events.done(
                false,
                "TopWisdom: Start disabled (no live fire). \
                 Use Frame / Range / save .out / „In Steuerung speichern“ \
                 (path layers, no Start-tail).",
            );
            self.cancel = false;
            self.cancel_flag.store(false, Ordering::SeqCst);
            return;
        }
        let host_start_tail = want_host_start_tail(lines, upload_only);
        match start_or_save_out_bytes(lines, &self.upload_name) {
            Ok(out) => {
                self.busy.store(true, Ordering::SeqCst);
                self.state_name = "Run";
                self.emit_status();
                self.events.line(&format!(
                    "[TopWisdom] sending path .out ({} bytes, serial raw){}…",
                    out.len(),
                    if host_start_tail {
                        " + Start tail E1 04 D1 00"
                    } else {
                        " (store only — panel Start to fire)"
                    }
                ));
                // Chunk + poll Cmd queue between slices so Stop mid-transfer works
                // (single-threaded streamer cannot recv while blocked in one big write).
                let total = out.len();
                let mut sent = 0usize;
                let mut result: Result<(), String> = Ok(());
                self.events.progress(0, 0, total, 0);
                for slice in out.chunks(SERIAL_CANCEL_CHUNK) {
                    if self.poll_cancel(rx) {
                        result = Err("transfer cancelled".into());
                        break;
                    }
                    if let Err(e) = self.sess.write_raw(slice) {
                        result = Err(e);
                        break;
                    }
                    sent = sent.saturating_add(slice.len());
                    self.events.progress(sent, sent, total, 0);
                    self.sess.settle_rx();
                }
                if result.is_ok() {
                    if !host_start_tail {
                        self.events.progress(total, total, total, 0);
                    } else if self.poll_cancel(rx) {
                        result = Err("transfer cancelled before start tail".into());
                    } else if let Err(e) = self.sess.append_start_tail() {
                        result = Err(e);
                    } else {
                        self.events.progress(total, total, total, 0);
                        std::thread::sleep(Duration::from_millis(400));
                    }
                }
                self.busy.store(false, Ordering::SeqCst);
                self.state_name = "Idle";
                // Skip long status settle when aborted — link may already be stopping.
                if result.is_ok() {
                    self.poll_status();
                } else {
                    self.emit_status();
                }
                match result {
                    Ok(()) if host_start_tail => self.events.done(
                        true,
                        "TopWisdom: path .out + Start-tail (E1 04 D1 00) gesendet.",
                    ),
                    Ok(()) => self.events.done(
                        true,
                        "TopWisdom: path .out gespeichert (LCD encoder, kein Host-Start-tail). \
                         Am Panel Start drücken zum Schneiden / Reading File / Range prüfen.",
                    ),
                    Err(e) if e.contains("cancel") => {
                        self.events.done(false, "TopWisdom: Transfer abgebrochen.");
                    }
                    Err(e) => self.events.done(false, &format!("TopWisdom Transfer: {e}")),
                }
            }
            Err(e) => self.events.done(false, &format!("TopWisdom: Job nicht baubar — {e}")),
        }
        self.cancel = false;
        self.cancel_flag.store(false, Ordering::SeqCst);
    }

    fn poll_cancel(&mut self, rx: &Receiver<Cmd>) -> bool {
        if self.cancel {
            return true;
        }
        loop {
            match rx.try_recv() {
                Ok(Cmd::Stop) | Ok(Cmd::Realtime(0x18)) => {
                    self.request_cancel();
                    return true;
                }
                Ok(Cmd::Close) => {
                    // Same wire stop as UI Stop so a mid-transfer Close aborts cleanly.
                    self.request_cancel();
                    return true;
                }
                Ok(Cmd::Realtime(b'?')) => self.poll_status(),
                Ok(_) => {}
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    self.cancel = true;
                    return true;
                }
            }
        }
        self.cancel
    }

    /// Absolute goto in KizamuBeam bed mm (front-left) → wire via `origin`, then `0x2C`/`0x85`.
    fn goto_abs_mm(
        &mut self,
        x: f64,
        y: f64,
        rx: Option<&Receiver<Cmd>>,
        speed_pct: i32,
    ) -> Result<(), String> {
        let (x_um, y_um) = self.bed_mm_to_wire_um(x, y);
        self.goto_wire_um(x_um, y_um, rx, speed_pct)
    }

    /// Contour mid-chord: fire `0x2C` without drain / position-wait (avoids stair-step pauses).
    fn goto_abs_mm_stream(
        &mut self,
        x: f64,
        y: f64,
        rx: Option<&Receiver<Cmd>>,
        speed_pct: i32,
    ) -> Result<(), String> {
        let (x_um, y_um) = self.bed_mm_to_wire_um(x, y);
        let x_um = x_um.clamp(0, self.bed_x_um);
        let y_um = y_um.clamp(0, self.bed_y_um);
        let [tx, ty] = self.wire_um_to_bed_mm(x_um, y_um);
        let dist = ((tx - self.mpos[0]).hypot(ty - self.mpos[1])).max(0.0);
        if dist < 0.02 {
            return Ok(());
        }
        let speed = speed_pct.clamp(1, 100);
        self.sess.cmd_0x2c_fire(0, speed, true, x_um, y_um)?;
        // Optimistic host MPos — no D1 12 poll between chords.
        self.mpos[0] = tx;
        self.mpos[1] = ty;
        self.emit_status();
        // Pace ≈ 75% of travel at commanded Axis %; keep floor tiny so densify stays fluid.
        let mm_per_s =
            (speed as f64 / 100.0) * (FRAME_SPEED_MM_PER_MIN_AT_100 / 60.0);
        let pace_ms = if mm_per_s > 1e-6 {
            ((dist / mm_per_s) * 1000.0 * 0.75).clamp(1.0, 45.0)
        } else {
            5.0
        } as u64;
        let mut left = pace_ms;
        while left > 0 {
            if let Some(rx) = rx {
                if self.poll_cancel(rx) {
                    return Err("Abgebrochen".into());
                }
            }
            let slice = left.min(15);
            std::thread::sleep(Duration::from_millis(slice));
            left = left.saturating_sub(slice);
        }
        Ok(())
    }

    /// Absolute goto in panel/wire µm (no bed↔origin remap). Used by `$H` work-origin.
    fn goto_wire_um(
        &mut self,
        x_um: i64,
        y_um: i64,
        rx: Option<&Receiver<Cmd>>,
        speed_pct: i32,
    ) -> Result<(), String> {
        let x_um = x_um.clamp(0, self.bed_x_um);
        let y_um = y_um.clamp(0, self.bed_y_um);
        let [tx, ty] = self.wire_um_to_bed_mm(x_um, y_um);
        let dist = (tx - self.mpos[0]).abs() + (ty - self.mpos[1]).abs();
        if dist < 0.05 {
            return Ok(());
        }
        let speed = speed_pct.clamp(1, 100);
        self.sess.cmd_0x2c(0, speed, true, x_um, y_um)?;
        // Rough settle: ~8 ms/mm Manhattan, capped; poll so KB MPos catches up.
        let wait_ms = ((dist * 8.0).clamp(150.0, 3_000.0)) as u64;
        let mut left = wait_ms;
        while left > 0 {
            if let Some(rx) = rx {
                if self.poll_cancel(rx) {
                    return Err("Abgebrochen".into());
                }
            }
            let slice = left.min(80);
            std::thread::sleep(Duration::from_millis(slice));
            left = left.saturating_sub(slice);
            self.poll_status();
            let err = (self.mpos[0] - tx).abs() + (self.mpos[1] - ty).abs();
            if err < 0.4 {
                break;
            }
        }
        // Final host readout. Panel LCD stays on its own UI path (no RE refresh opcode).
        self.sync_host_mpos_after_motion();
        // No-op relative 0x84+(0,0): same OnlineOperate family as abs; harmless tick after settle.
        let _ = self.sess.cmd_0x2c(0, speed, false, 0, 0);
        self.sync_host_mpos_after_motion();
        Ok(())
    }

    fn jog_um(&mut self, dx: i64, dy: i64) -> Result<(), String> {
        if dx != 0 {
            self.sess.step_x_um(dx)?;
            std::thread::sleep(Duration::from_millis(40));
        }
        if dy != 0 {
            self.sess.step_y_um(dy)?;
            std::thread::sleep(Duration::from_millis(40));
        }
        self.sess.drain_rx();
        self.sync_host_mpos_after_motion();
        Ok(())
    }
}

fn clamp_jog(um: i64) -> i64 {
    um.clamp(-MAX_JOG_UM, MAX_JOG_UM)
}

/// Map G-code `F` (mm/min) to Axis Control speed percent for `0x2C`.
/// 3000 mm/min → 100% (Move default / Home smoke). Missing F → 100%.
fn feed_to_speed_pct(feed_mm_min: Option<f64>) -> i32 {
    match feed_mm_min {
        Some(f) if f.is_finite() && f > 0.0 => ((f / 30.0).round() as i32).clamp(5, 100),
        _ => ABS_MOVE_SPEED_PCT,
    }
}

/// Insert midpoints so no segment exceeds `max_chord_mm` (Contour densify).
fn densify_path_mm(pts: &[(f64, f64)], max_chord_mm: f64) -> Vec<(f64, f64)> {
    if pts.is_empty() {
        return Vec::new();
    }
    if !(max_chord_mm.is_finite() && max_chord_mm > 0.0) {
        return pts.to_vec();
    }
    let mut out = Vec::with_capacity(pts.len() * 2);
    out.push(pts[0]);
    for w in pts.windows(2) {
        let (ax, ay) = w[0];
        let (bx, by) = w[1];
        let dx = bx - ax;
        let dy = by - ay;
        let len = dx.hypot(dy);
        if len <= max_chord_mm {
            if out
                .last()
                .is_none_or(|&(x, y)| (x - bx).abs() > 1e-9 || (y - by).abs() > 1e-9)
            {
                out.push((bx, by));
            }
            continue;
        }
        let n = (len / max_chord_mm).ceil() as usize;
        for i in 1..=n {
            let t = i as f64 / n as f64;
            let p = (ax + dx * t, ay + dy * t);
            if out
                .last()
                .is_none_or(|&(x, y)| (x - p.0).abs() > 1e-9 || (y - p.1).abs() > 1e-9)
            {
                out.push(p);
            }
        }
    }
    out
}

/// Absolute G0/G1 path with no cutting power (S missing or S0). Work = machine mm for TopWisdom.
fn laser_off_path_mm(lines: &[String]) -> Option<Vec<(f64, f64)>> {
    let mut out = Vec::new();
    let mut cx = 0.0f64;
    let mut cy = 0.0f64;
    let mut s = 0.0f64;
    for raw in lines {
        let l = raw.trim();
        if l.is_empty() || l.starts_with(';') {
            continue;
        }
        let mut is_move = false;
        for tok in l.split_whitespace() {
            if tok == "G0" || tok == "G1" {
                is_move = true;
            } else if let Some(v) = tok.strip_prefix('X').and_then(|t| t.parse().ok()) {
                cx = v;
                is_move = true;
            } else if let Some(v) = tok.strip_prefix('Y').and_then(|t| t.parse().ok()) {
                cy = v;
                is_move = true;
            } else if let Some(v) = tok.strip_prefix('S').and_then(|t| t.parse().ok()) {
                s = v;
            }
        }
        if !is_move {
            continue;
        }
        if s > 0.0 {
            return None;
        }
        if out
            .last()
            .is_some_and(|&(x, y): &(f64, f64)| (x - cx).abs() < 1e-6 && (y - cy).abs() < 1e-6)
        {
            continue;
        }
        out.push((cx, cy));
    }
    Some(out)
}

/// Path/AABB `.out` for Save, upload, **and** Start-when-ungated.
///
/// Always [`build_out_from_gcode_lines`] — never `build_centred_job_out`.
fn start_or_save_out_bytes(lines: &[String], default_name: &str) -> Result<Vec<u8>, String> {
    build_out_from_gcode_lines(lines, default_name)
}

/// Host Start-tail after store. Upload stays store-only. Default Start omits the marker.
fn want_host_start_tail(lines: &[String], upload_only: bool) -> bool {
    if upload_only || !TOPWISDOM_START_ENABLED {
        return false;
    }
    lines.iter().any(|l| l.trim() == KB_TW_START_TAIL)
}

#[cfg(test)]
mod densify_tests {
    use super::densify_path_mm;

    #[test]
    fn densify_splits_long_edge() {
        let pts = [(0.0, 0.0), (10.0, 0.0)];
        let d = densify_path_mm(&pts, super::FRAME_MAX_CHORD_MM);
        let expected = (10.0 / super::FRAME_MAX_CHORD_MM).ceil() as usize + 1;
        assert_eq!(
            d.len(),
            expected,
            "10 mm / {} mm chord",
            super::FRAME_MAX_CHORD_MM
        );
        assert!((d[0].0 - 0.0).abs() < 1e-9 && (d[0].1 - 0.0).abs() < 1e-9);
        let last = *d.last().unwrap();
        assert!((last.0 - 10.0).abs() < 1e-9 && (last.1 - 0.0).abs() < 1e-9);
        for w in d.windows(2) {
            let len = (w[1].0 - w[0].0).hypot(w[1].1 - w[0].1);
            assert!(
                len <= super::FRAME_MAX_CHORD_MM + 1e-6,
                "chord {len} > {} mm",
                super::FRAME_MAX_CHORD_MM
            );
        }
    }

    #[test]
    fn densify_keeps_short_path() {
        let pts = [(0.0, 0.0), (0.04, 0.0), (0.04, 0.04)];
        let d = densify_path_mm(&pts, super::FRAME_MAX_CHORD_MM);
        assert_eq!(d.len(), 3);
    }
}

#[cfg(test)]
mod laser_on_gates {
    #[test]
    fn start_allowed_and_host_tail_default_off() {
        assert!(super::TOPWISDOM_START_ENABLED);
        assert!(!super::want_host_start_tail(&[], false));
        assert!(!super::want_host_start_tail(&["G0 X0".into()], false));
    }

    #[test]
    fn checked_start_tail_marker_sends_after_store_only() {
        let start = [";KB_TW_START_TAIL=1".into(), "G0 X0".into()];
        assert!(super::want_host_start_tail(&start, false));
        let upload = [";KB_TW_UPLOAD=1".into(), ";KB_TW_START_TAIL=1".into()];
        assert!(!super::want_host_start_tail(&upload, true));
    }

    #[test]
    fn save_circles_and_frame_use_0050_mm_curve_tolerance() {
        assert_eq!(kizamubeam_core::topwisdom_geom::CURVE_TOLERANCE_MM, 0.050);
        assert_eq!(super::FRAME_MAX_CHORD_MM, 0.050);
        let steps = kizamubeam_core::topwisdom_geom::circle_steps_mm(36.306);
        assert!(steps >= 3);
        let sagitta = 36.306 * (1.0 - (std::f64::consts::PI / (steps as f64)).cos());
        assert!(sagitta <= 0.050 + 1e-9, "sagitta={sagitta}");
    }
}
