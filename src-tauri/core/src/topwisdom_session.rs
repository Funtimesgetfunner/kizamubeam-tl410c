//! Live TopWisdom TL-410C session (connect / status / position).
//!
//! Transport is injected so unit tests need no serial port. Jog is intentionally
//! unavailable until a captured AutoLaser move is approved.

use crate::topwisdom_wire::{
    decode_axis_poll_reply, decode_axis_step_ack, decode_d4_value, decode_position_reply,
    decode_status_ce, decode_version_reply, encode_axis_poll, encode_axis_step, encode_cmd6_xy,
    encode_cmd7_xy,
    encode_cmd9_d5, encode_cmd9_d5_rel_xy, encode_cmd_0x2b, encode_connect_keepalive,
    encode_cmd_0x2c, encode_connect_param_reads, encode_d4_write, encode_disconnect,
    encode_d4_read, encode_e1_04_d1_00, encode_job_pause, encode_job_resume, encode_job_stop,
    encode_read_position, encode_read_version, encode_soft_reset, encode_status_ce, xor_frame,
    AxisPollUm, Cmd9D5, PositionUm,
    SERIAL_CANCEL_CHUNK, SERIAL_RAW_CHUNK, STEP_AXIS_UNSAFE, STEP_AXIS_X, STEP_AXIS_Y,
    STEP_PARAM0_Y, XOR_KEY_DEFAULT,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// Byte pipe used by [`Session`]. Serial adapters live in the Tauri crate.
pub trait TopWisdomTransport {
    fn write_all(&mut self, data: &[u8]) -> Result<(), String>;
    /// Read into `buf`, waiting up to `timeout` for the first byte if none are ready.
    fn read_timeout(&mut self, buf: &mut [u8], timeout: Duration) -> Result<usize, String>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectInfo {
    pub param_0x26: i64,
    pub param_0x36: i64,
    pub version_fields: Vec<String>,
}

#[derive(Debug)]
pub struct Session<T: TopWisdomTransport> {
    transport: T,
    xor_key: u8,
    connected: bool,
    version_fields: Vec<String>,
    read_settle: Duration,
    exchange_timeout: Duration,
}

impl<T: TopWisdomTransport> Session<T> {
    pub fn new(transport: T) -> Self {
        Self {
            transport,
            xor_key: XOR_KEY_DEFAULT,
            connected: false,
            version_fields: Vec::new(),
            read_settle: Duration::from_millis(40),
            exchange_timeout: Duration::from_millis(800),
        }
    }

    pub fn with_xor_key(mut self, key: u8) -> Self {
        self.xor_key = key;
        self
    }

    pub fn with_timeouts(mut self, settle: Duration, exchange: Duration) -> Self {
        self.read_settle = settle;
        self.exchange_timeout = exchange;
        self
    }

    pub fn xor_key(&self) -> u8 {
        self.xor_key
    }

    pub fn set_xor_key(&mut self, key: u8) {
        self.xor_key = key;
    }

    /// TX logical bytes (session XOR) and read at least `min_rx` (0 = TX-only drain).
    pub fn exchange_logical(&mut self, logical: &[u8], min_rx: usize) -> Result<Vec<u8>, String> {
        if !self.connected {
            return Err("not connected".into());
        }
        self.exchange(logical, min_rx)
    }

    /// `CE` status (cmd 1/2). Returns (aux, 35-bit). Meaning of aux/value is live-RE.
    pub fn read_status_ce(&mut self) -> Result<(u8, i64), String> {
        if !self.connected {
            return Err("not connected".into());
        }
        let rx = self.exchange(&encode_status_ce(), 7)?;
        decode_status_ce(&rx).ok_or_else(|| {
            format!(
                "CE status: bad reply ({} bytes) {}",
                rx.len(),
                hex_preview(&rx)
            )
        })
    }

    /// `D4 00` parameter read (no write).
    pub fn d4_read(&mut self, id: u16) -> Result<(u16, i64), String> {
        if !self.connected {
            return Err("not connected".into());
        }
        let rx = self.exchange(&encode_d4_read(id), 9)?;
        decode_d4_value(&rx).ok_or_else(|| {
            format!(
                "D4 read 0x{id:X}: bad reply ({} bytes) {}",
                rx.len(),
                hex_preview(&rx)
            )
        })
    }

    pub fn is_connected(&self) -> bool {
        self.connected
    }

    pub fn version_fields(&self) -> &[String] {
        &self.version_fields
    }

    pub fn into_transport(self) -> T {
        self.transport
    }

    fn tx_logical(&mut self, logical: &[u8]) -> Result<(), String> {
        let wire = xor_frame(logical, self.xor_key);
        self.transport.write_all(&wire)
    }

    /// Write bytes already in on-wire form (e.g. on-disk `.out`, which is XOR'd).
    /// Serial raw transfer uses bare slices — do not XOR again.
    pub fn write_raw(&mut self, wire: &[u8]) -> Result<(), String> {
        self.transport.write_all(wire)
    }

    /// Brief RX drain after a raw slice (non-fatal if empty).
    pub fn settle_rx(&mut self) {
        std::thread::sleep(self.read_settle);
        let _ = self.read_for(1, Duration::from_millis(50));
    }

    /// Start-gated post-drain frame (`E1 04 D1 00`) after a serial `.out` pull.
    pub fn append_start_tail(&mut self) -> Result<(), String> {
        if !self.connected {
            return Err("not connected".into());
        }
        self.tx_logical(&encode_e1_04_d1_00())?;
        self.settle_rx();
        Ok(())
    }

    /// Send an on-disk `.out` (already XOR'd) as serial raw chunks (≤ [`SERIAL_RAW_CHUNK`]).
    ///
    /// When `post_drain_start` is true, appends Start-gated `E1 04 D1 00` after the
    /// file (AutoLaser Start sets transfer context `+0x24`). Pass `cancel` to abort
    /// between chunks (Stop / soft-cancel).
    pub fn send_out_file(&mut self, out_xor: &[u8]) -> Result<(), String> {
        self.send_out_file_ex(out_xor, true, None)
    }

    /// Like [`send_out_file`], with explicit Start-tail and cancel controls.
    pub fn send_out_file_ex(
        &mut self,
        out_xor: &[u8],
        post_drain_start: bool,
        cancel: Option<&AtomicBool>,
    ) -> Result<(), String> {
        self.send_out_file_polled(out_xor, post_drain_start, cancel, || false)
    }

    /// Serial `.out` send that also polls `should_abort` between slices (e.g. UI Stop).
    ///
    /// Uses [`SERIAL_CANCEL_CHUNK`] when `cancel` or abort-poll is live so a 430 B
    /// file is not one uninterruptible write.
    pub fn send_out_file_polled<F>(
        &mut self,
        out_xor: &[u8],
        post_drain_start: bool,
        cancel: Option<&AtomicBool>,
        mut should_abort: F,
    ) -> Result<(), String>
    where
        F: FnMut() -> bool,
    {
        if !self.connected {
            return Err("not connected".into());
        }
        if out_xor.is_empty() {
            return Err("empty .out".into());
        }
        let aborting = cancel.is_some();
        let chunk = if aborting {
            SERIAL_CANCEL_CHUNK
        } else {
            SERIAL_RAW_CHUNK
        };
        for slice in out_xor.chunks(chunk) {
            if should_abort() || cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
                return Err("transfer cancelled".into());
            }
            self.write_raw(slice)?;
            std::thread::sleep(self.read_settle);
            let _ = self.read_for(1, Duration::from_millis(50));
        }
        if post_drain_start {
            if should_abort() || cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
                return Err("transfer cancelled before start tail".into());
            }
            // Logical online frame (XOR on TX), not part of the raw .out pull.
            self.tx_logical(&encode_e1_04_d1_00())?;
            std::thread::sleep(self.read_settle);
            let _ = self.read_for(1, Duration::from_millis(50));
        }
        Ok(())
    }

    fn read_for(&mut self, min_len: usize, timeout: Duration) -> Result<Vec<u8>, String> {
        let deadline = Instant::now() + timeout;
        let mut out = Vec::with_capacity(min_len.max(64));
        let mut buf = [0u8; 256];
        while out.len() < min_len {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            match self.transport.read_timeout(&mut buf, left) {
                Ok(0) => continue,
                Ok(n) => out.extend_from_slice(&buf[..n]),
                Err(e) => {
                    if out.len() >= min_len {
                        break;
                    }
                    // Soft timeout: return what we have if the transport reports timeout-ish.
                    let soft = e.to_ascii_lowercase();
                    if soft.contains("timed") || soft.contains("timeout") {
                        break;
                    }
                    return Err(e);
                }
            }
        }
        Ok(out)
    }

    fn exchange(&mut self, logical: &[u8], min_rx: usize) -> Result<Vec<u8>, String> {
        self.tx_logical(logical)?;
        std::thread::sleep(self.read_settle);
        self.read_for(min_rx, self.exchange_timeout)
    }

    /// AutoLaser Connect sequence: keepalive → params `0x26`/`0x36` → version `0x2FF`.
    pub fn connect(&mut self) -> Result<ConnectInfo, String> {
        // Keepalive: often no reply (confirmed on wire).
        self.tx_logical(&encode_connect_keepalive())?;
        let _ = self.read_for(1, self.exchange_timeout);

        let param_rx = self.exchange(&encode_connect_param_reads(), 18)?;
        if param_rx.len() < 18 {
            return Err(format!(
                "connect params: short reply ({} bytes)",
                param_rx.len()
            ));
        }
        let (id26, v26) = decode_d4_value(&param_rx[0..9])
            .ok_or_else(|| "connect params: bad 0x26 reply".to_string())?;
        let (id36, v36) = decode_d4_value(&param_rx[9..18])
            .ok_or_else(|| "connect params: bad 0x36 reply".to_string())?;
        if id26 != 0x26 || id36 != 0x36 {
            return Err(format!(
                "connect params: unexpected ids 0x{id26:X}/0x{id36:X}"
            ));
        }

        let ver_rx = self.exchange(&encode_read_version(), 9)?;
        let fields = decode_version_reply(&ver_rx)
            .ok_or_else(|| "connect version: bad 0x2FF reply".to_string())?;
        if fields.is_empty() {
            return Err("connect version: empty fields".into());
        }

        self.version_fields = fields.clone();
        self.connected = true;
        Ok(ConnectInfo {
            param_0x26: v26,
            param_0x36: v36,
            version_fields: fields,
        })
    }

    pub fn read_position(&mut self) -> Result<PositionUm, String> {
        self.read_position_retries(1)
    }

    /// Position poll with retries — board often goes silent briefly after `.out` drain.
    pub fn read_position_retries(&mut self, attempts: u32) -> Result<PositionUm, String> {
        if !self.connected {
            return Err("not connected".into());
        }
        let attempts = attempts.max(1);
        let mut last = String::new();
        for n in 1..=attempts {
            let rx = self.exchange(&encode_read_position(), 12)?;
            match decode_position_reply(&rx) {
                Some(p) => return Ok(p),
                None => {
                    last = format!(
                        "position: bad reply ({} bytes) {}",
                        rx.len(),
                        hex_preview(&rx)
                    );
                    if n < attempts {
                        std::thread::sleep(self.read_settle.saturating_mul(n));
                    }
                }
            }
        }
        Err(last)
    }

    pub fn poll_axes(&mut self) -> Result<AxisPollUm, String> {
        if !self.connected {
            return Err("not connected".into());
        }
        let rx = self.exchange(&encode_axis_poll(), 45)?;
        decode_axis_poll_reply(&rx).ok_or_else(|| {
            format!(
                "axis poll: bad reply ({} bytes) {}",
                rx.len(),
                hex_preview(&rx)
            )
        })
    }

    pub fn disconnect(&mut self) -> Result<(), String> {
        self.tx_logical(&encode_disconnect())?;
        let _ = self.read_for(1, self.exchange_timeout);
        self.connected = false;
        Ok(())
    }

    /// RE-mapped stop (`OnlineOperate 0x0D` / `D1 01`). Clears host cancel separately.
    pub fn job_stop(&mut self) -> Result<(), String> {
        if !self.connected {
            return Err("not connected".into());
        }
        self.tx_logical(&encode_job_stop())?;
        let _ = self.read_for(1, self.exchange_timeout);
        Ok(())
    }

    /// RE-mapped pause (`OnlineOperate 0x0B` / `D1 02`).
    pub fn job_pause(&mut self) -> Result<(), String> {
        if !self.connected {
            return Err("not connected".into());
        }
        self.tx_logical(&encode_job_pause())?;
        let _ = self.read_for(1, self.exchange_timeout);
        Ok(())
    }

    /// RE-mapped resume (`OnlineOperate 0x0C` / `D1 03`).
    pub fn job_resume(&mut self) -> Result<(), String> {
        if !self.connected {
            return Err("not connected".into());
        }
        self.tx_logical(&encode_job_resume())?;
        let _ = self.read_for(1, self.exchange_timeout);
        Ok(())
    }

    /// Soft reset / 复位 (`OnlineOperate 0x4D` / `D6`+zeros). KB `$X` for TopWisdom.
    pub fn soft_reset(&mut self) -> Result<(), String> {
        if !self.connected {
            return Err("not connected".into());
        }
        self.tx_logical(&encode_soft_reset())?;
        let _ = self.read_for(1, self.exchange_timeout);
        Ok(())
    }

    /// Axis Control–style step (cmd `0x24` / `D2`). X axis byte = [`STEP_AXIS_X`].
    pub fn axis_step(&mut self, axis: u8, delta_um: i64) -> Result<(), String> {
        self.axis_step_ex(0x00, axis, delta_um)
    }

    /// Same as [`Self::axis_step`] with explicit `param0` (capture saw `0x00` and `0x01`).
    ///
    /// Retries a few times on empty/short RX — live Y D2 acks are occasionally late
    /// on COM3 while the step still lands.
    pub fn axis_step_ex(&mut self, param0: u8, axis: u8, delta_um: i64) -> Result<(), String> {
        if !self.connected {
            return Err("not connected".into());
        }
        if axis == STEP_AXIS_UNSAFE {
            return Err("axis 0x03 rejected (unsafe X adder, not Y)".into());
        }
        if STEP_AXIS_Y == Some(axis) && param0 != STEP_PARAM0_Y {
            return Err(format!(
                "Y axis 0x{axis:02X} requires param0=0x{STEP_PARAM0_Y:02X} (param0=0 yanked X)"
            ));
        }
        let frame = encode_axis_step(param0, axis, delta_um);
        let mut last_rx = Vec::new();
        for attempt in 1..=4 {
            let rx = self.exchange(&frame, 8)?;
            if decode_axis_step_ack(&rx) {
                return Ok(());
            }
            last_rx = rx;
            // Brief settle before re-TX; Y replies were flaky under load in early smoke.
            std::thread::sleep(self.read_settle.saturating_mul(attempt as u32));
        }
        Err(format!(
            "axis step: bad ack after retries ({} bytes) {}",
            last_rx.len(),
            hex_preview(&last_rx)
        ))
    }

    /// Cmd 9 / `D5` continuous-jog frame (`FUN_18000a460`). Returns raw RX (often empty).
    pub fn cmd9_d5(&mut self, msg: &Cmd9D5) -> Result<Vec<u8>, String> {
        if !self.connected {
            return Err("not connected".into());
        }
        self.exchange(&encode_cmd9_d5(msg), 1)
    }

    /// Live-RE helper: D5 with capture-like speeds; `field0`/`field1` can yank X — prefer
    /// [`Self::d5_rel_xy_um`] or D2 steps for jogging.
    pub fn d5_abs_x_um(&mut self, target_x_um: i64, aux_um: i64) -> Result<Vec<u8>, String> {
        let aux = if aux_um == 0 { 1 } else { aux_um };
        self.cmd9_d5(&Cmd9D5 {
            mode: 0,
            fields: [target_x_um as i32, aux as i32, 0, 0, 0],
            speeds: [2000, 3000, 2000, 3000],
        })
    }

    /// D5 relative XY (speeds zero): field1=ΔX µm, field3=ΔY µm. Prefer D2 for normal jog.
    pub fn d5_rel_xy_um(&mut self, dx_um: i64, dy_um: i64) -> Result<Vec<u8>, String> {
        if !self.connected {
            return Err("not connected".into());
        }
        self.exchange(&encode_cmd9_d5_rel_xy(dx_um, dy_um), 1)
    }

    /// Cmd `0x2B` composite block (embeds a trailing D2 step). Rejects unsafe axis `0x03`.
    pub fn cmd_0x2b(
        &mut self,
        lead_um: i64,
        speed_percent: i32,
        param0: u8,
        axis: u8,
        delta_um: i64,
    ) -> Result<Vec<u8>, String> {
        if !self.connected {
            return Err("not connected".into());
        }
        if axis == STEP_AXIS_UNSAFE {
            return Err("axis 0x03 rejected (unsafe X adder, not Y)".into());
        }
        self.exchange(
            &encode_cmd_0x2b(lead_um, speed_percent, param0, axis, delta_um),
            1,
        )
    }

    /// Cmd `0x2C` — `C5`/`C0` + `84`/`85` + two 35-bit coords.
    /// `abs_mode=true` → opcode `0x85` absolute work µm (Home 0,0 live-proven; Move/Frame abs).
    ///
    /// Waits for a short RX (GetMsgAnswer tags inbound `85` as id 8) then drains stragglers.
    /// Does **not** refresh the physical panel LCD — that UI only paints on panel key paths.
    pub fn cmd_0x2c(
        &mut self,
        lead_um: i64,
        speed_percent: i32,
        abs_mode: bool,
        x_um: i64,
        y_um: i64,
    ) -> Result<Vec<u8>, String> {
        if !self.connected {
            return Err("not connected".into());
        }
        // Prefer catching an `85…` completion/echo (≈1+10 B) when the board sends one.
        let rx = self.exchange(
            &encode_cmd_0x2c(lead_um, speed_percent, abs_mode, x_um, y_um),
            1,
        )?;
        self.drain_rx();
        Ok(rx)
    }

    /// Contour/Frame stream: TX `0x2C` only — no exchange settle / `drain_rx`.
    ///
    /// Per-chord `cmd_0x2c` + position wait is what made Contour look stair-stepped vs
    /// LightBurn. Caller paces by travel estimate and settles only at endpoints.
    pub fn cmd_0x2c_fire(
        &mut self,
        lead_um: i64,
        speed_percent: i32,
        abs_mode: bool,
        x_um: i64,
        y_um: i64,
    ) -> Result<(), String> {
        if !self.connected {
            return Err("not connected".into());
        }
        self.tx_logical(&encode_cmd_0x2c(
            lead_um,
            speed_percent,
            abs_mode,
            x_um,
            y_um,
        ))
    }

    /// Read leftover RX after a motion/online frame (non-fatal).
    pub fn drain_rx(&mut self) {
        std::thread::sleep(self.read_settle);
        let _ = self.read_for(1, Duration::from_millis(120));
        let _ = self.read_for(1, Duration::from_millis(40));
    }

    /// Re-read work position via `D1 12` and Axis Control poll `0x2A` (host/KB MPos).
    /// Physical panel LCD is separate and usually unchanged by host OnlineOperate.
    pub fn refresh_host_position(&mut self) -> Result<PositionUm, String> {
        let _ = self.poll_axes();
        self.drain_rx();
        self.read_position_retries(3)
    }

    /// `D4 01` parameter write (`FUN_18000af80`). Use carefully — may set absolute params.
    pub fn d4_write(&mut self, id: u16, value_um: i64) -> Result<Vec<u8>, String> {
        if !self.connected {
            return Err("not connected".into());
        }
        self.exchange(&encode_d4_write(id, value_um), 1)
    }

    /// Machine-µm X step via captured D2 axis byte.
    pub fn step_x_um(&mut self, delta_um: i64) -> Result<(), String> {
        self.axis_step(STEP_AXIS_X, delta_um)
    }

    /// Machine-µm Y step via captured D2 axis byte (`STEP_AXIS_Y` / `STEP_PARAM0_Y`).
    pub fn step_y_um(&mut self, delta_um: i64) -> Result<(), String> {
        let axis = STEP_AXIS_Y.ok_or("Y D2 axis byte unknown")?;
        self.axis_step_ex(STEP_PARAM0_Y, axis, delta_um)
    }

    /// Cmd 7 packed jog (`0x80`/`81`/`82`/`83`). Units = raw EXE ints (often µm); live scale TBD.
    pub fn cmd7_xy(&mut self, x: i32, y: i32) -> Result<Vec<u8>, String> {
        if !self.connected {
            return Err("not connected".into());
        }
        let logical = encode_cmd7_xy(x, y);
        let rx = self.exchange(&logical, 1)?;
        Ok(rx)
    }

    /// Cmd 6 — `D3 00` + two 35-bit fields (12 bytes).
    pub fn cmd6_xy(&mut self, x_um: i64, y_um: i64) -> Result<Vec<u8>, String> {
        if !self.connected {
            return Err("not connected".into());
        }
        let rx = self.exchange(&encode_cmd6_xy(x_um, y_um), 1)?;
        Ok(rx)
    }

    /// Prefer [`Self::axis_step`] / [`Self::step_x_um`] for Axis Control–compatible moves.
    pub fn jog_relative_um(&mut self, dx: i64, dy: i64) -> Result<(), String> {
        if dy != 0 && STEP_AXIS_Y.is_none() {
            return Err("Y D2 axis unknown; X-only via step_x_um, or wait for Y capture".into());
        }
        if dx != 0 {
            self.step_x_um(dx)?;
        }
        if dy != 0 {
            self.step_y_um(dy)?;
        }
        Ok(())
    }
}

fn hex_preview(b: &[u8]) -> String {
    b.iter()
        .take(24)
        .map(|x| format!("{x:02x}"))
        .collect::<Vec<_>>()
        .join(" ")
}

/// In-memory transport for tests: each write loads the next scripted RX reply.
#[derive(Default)]
pub struct ScriptedTransport {
    pub tx: Vec<Vec<u8>>,
    replies: std::collections::VecDeque<Vec<u8>>,
    rx: Vec<u8>,
}

impl ScriptedTransport {
    /// Queue the RX bytes that become available after the next `write_all`.
    pub fn on_next_write(&mut self, data: &[u8]) {
        self.replies.push_back(data.to_vec());
    }
}

impl TopWisdomTransport for ScriptedTransport {
    fn write_all(&mut self, data: &[u8]) -> Result<(), String> {
        self.tx.push(data.to_vec());
        self.rx = self.replies.pop_front().unwrap_or_default();
        Ok(())
    }

    fn read_timeout(&mut self, buf: &mut [u8], _timeout: Duration) -> Result<usize, String> {
        if self.rx.is_empty() {
            return Ok(0);
        }
        let n = buf.len().min(self.rx.len());
        buf[..n].copy_from_slice(&self.rx[..n]);
        self.rx.drain(..n);
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::topwisdom_body::encode_5x7;
    use crate::topwisdom_wire::{encode_axis_step, encode_e1_04_d1_00, XOR_KEY_DEFAULT};
    use std::sync::atomic::AtomicBool;

    fn d4_value(id: u16, val: i64) -> Vec<u8> {
        let [hi, lo] = [((id >> 7) & 0x7F) as u8, (id & 0x7F) as u8];
        let mut v = vec![0xD4, 0x01, hi, lo];
        v.extend_from_slice(&encode_5x7(val));
        v
    }

    #[test]
    fn connect_position_disconnect_scripted() {
        let mut io = ScriptedTransport::default();
        io.on_next_write(&[]); // keepalive: no reply
        let mut params = d4_value(0x26, 87_872);
        params.extend_from_slice(&d4_value(0x36, 61_984));
        io.on_next_write(&params);
        let mut ver = vec![0xD4, 0x01, 0x05, 0x7F];
        ver.extend_from_slice(b"V.L017.104");
        ver.extend_from_slice(&[0xFF; 6]);
        ver.extend_from_slice(b"TZD_L017.TFL");
        ver.extend_from_slice(&[0xFF; 4]);
        io.on_next_write(&ver);
        let mut pos = vec![0xD1, 0x12];
        pos.extend_from_slice(&encode_5x7(210_437));
        pos.extend_from_slice(&encode_5x7(187_969));
        io.on_next_write(&pos);
        let mut axis = Vec::new();
        for (id, val) in [
            (0x221u16, 210_437i64),
            (0x231, 187_970),
            (0x241, 0),
            (0x251, 50_000),
            (0x261, 0),
        ] {
            axis.extend_from_slice(&d4_value(id, val));
        }
        io.on_next_write(&axis);
        io.on_next_write(&[0xD2, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]); // X step ack
        io.on_next_write(&[0xD2, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]); // Y step ack
        io.on_next_write(&[]); // disconnect

        let mut sess = Session::new(io).with_timeouts(Duration::ZERO, Duration::from_millis(50));
        let info = sess.connect().expect("connect");
        assert!(info.version_fields.iter().any(|s| s.contains("V.L017")));
        assert_eq!(info.param_0x26, 87_872);
        assert!(sess.is_connected());

        let p = sess.read_position().expect("pos");
        assert_eq!(p.x, 210_437);
        assert_eq!(p.y, 187_969);

        let a = sess.poll_axes().expect("axes");
        assert_eq!(a.a, 210_437);
        assert_eq!(a.b, 187_970);
        assert_eq!(a.d, 50_000);

        sess.jog_relative_um(1000, 0).expect("x step");
        sess.jog_relative_um(0, 1000).expect("y step");
        sess.disconnect().expect("disc");
        assert!(!sess.is_connected());

        let io = sess.into_transport();
        // keepalive, params, version, position, axis, x-step, y-step, disconnect
        assert_eq!(io.tx.len(), 8);
        assert_eq!(io.tx[0], xor_frame(&encode_connect_keepalive(), XOR_KEY_DEFAULT));
        assert_eq!(
            io.tx[1],
            xor_frame(&encode_connect_param_reads(), XOR_KEY_DEFAULT)
        );
        assert_eq!(io.tx[2], xor_frame(&encode_read_version(), XOR_KEY_DEFAULT));
        assert_eq!(
            io.tx[3],
            xor_frame(&encode_read_position(), XOR_KEY_DEFAULT)
        );
        assert_eq!(io.tx[4], xor_frame(&encode_axis_poll(), XOR_KEY_DEFAULT));
        assert_eq!(
            io.tx[5],
            xor_frame(&encode_axis_step(0x00, STEP_AXIS_X, 1000), XOR_KEY_DEFAULT)
        );
        assert_eq!(
            io.tx[6],
            xor_frame(
                &encode_axis_step(STEP_PARAM0_Y, STEP_AXIS_Y.unwrap(), 1000),
                XOR_KEY_DEFAULT
            )
        );
        assert_eq!(io.tx[7], xor_frame(&encode_disconnect(), XOR_KEY_DEFAULT));
    }

    #[test]
    fn axis_step_retries_empty_ack() {
        let mut io = ScriptedTransport::default();
        // Minimal connect
        io.on_next_write(&[]);
        let mut params = d4_value(0x26, 700_000);
        params.extend_from_slice(&d4_value(0x36, 500_000));
        io.on_next_write(&params);
        let mut ver = vec![0xD4, 0x01, 0x05, 0x7F];
        ver.extend_from_slice(b"V.L017.104");
        ver.extend_from_slice(&[0xFF; 6]);
        ver.extend_from_slice(b"TZD_L017.TFL");
        ver.extend_from_slice(&[0xFF; 4]);
        io.on_next_write(&ver);
        // First Y step RX empty, second ok
        io.on_next_write(&[]);
        io.on_next_write(&[0xD2, STEP_PARAM0_Y, STEP_AXIS_Y.unwrap(), 0, 0, 0, 0, 0]);

        let mut sess = Session::new(io).with_timeouts(Duration::ZERO, Duration::from_millis(20));
        sess.connect().expect("connect");
        sess.step_y_um(1000).expect("y after retry");
    }

    #[test]
    fn send_out_file_appends_start_tail_and_honours_cancel() {
        let mut io = ScriptedTransport::default();
        io.on_next_write(&[]); // keepalive
        let mut params = d4_value(0x26, 700_000);
        params.extend_from_slice(&d4_value(0x36, 500_000));
        io.on_next_write(&params);
        let mut ver = vec![0xD4, 0x01, 0x05, 0x7F];
        ver.extend_from_slice(b"V.TEST");
        ver.push(0xFF);
        io.on_next_write(&ver);
        io.on_next_write(&[]); // raw .out settle
        io.on_next_write(&[]); // E1 settle

        let mut sess = Session::new(io).with_timeouts(Duration::ZERO, Duration::from_millis(50));
        sess.connect().expect("connect");
        let payload = vec![0x11, 0x22, 0x33];
        sess.send_out_file_ex(&payload, true, None)
            .expect("send+start");
        let io = sess.into_transport();
        assert_eq!(io.tx[io.tx.len() - 2], payload);
        assert_eq!(
            io.tx[io.tx.len() - 1],
            xor_frame(&encode_e1_04_d1_00(), XOR_KEY_DEFAULT)
        );

        // Cancel before any chunk.
        let mut io = ScriptedTransport::default();
        io.on_next_write(&[]);
        let mut params = d4_value(0x26, 1);
        params.extend_from_slice(&d4_value(0x36, 1));
        io.on_next_write(&params);
        let mut ver = vec![0xD4, 0x01, 0x05, 0x7F];
        ver.extend_from_slice(b"V.TEST");
        ver.push(0xFF);
        io.on_next_write(&ver);
        let mut sess = Session::new(io).with_timeouts(Duration::ZERO, Duration::from_millis(50));
        sess.connect().expect("connect2");
        let cancel = AtomicBool::new(true);
        let err = sess
            .send_out_file_ex(&[0x01], true, Some(&cancel))
            .expect_err("cancelled");
        assert!(err.contains("cancel"));
    }

    #[test]
    fn cmd_0x2c_fire_tx_only_no_drain() {
        let mut io = ScriptedTransport::default();
        io.on_next_write(&[]); // keepalive
        let mut params = d4_value(0x26, 700_000);
        params.extend_from_slice(&d4_value(0x36, 500_000));
        io.on_next_write(&params);
        let mut ver = vec![0xD4, 0x01, 0x05, 0x7F];
        ver.extend_from_slice(b"V.FIRE");
        ver.push(0xFF);
        io.on_next_write(&ver);
        // Fire: no scripted RX — would hang if exchange/drain ran.
        let mut sess = Session::new(io).with_timeouts(Duration::ZERO, Duration::from_millis(50));
        sess.connect().expect("connect");
        sess.cmd_0x2c_fire(0, 100, true, 1000, 2000)
            .expect("fire");
        let io = sess.into_transport();
        let expected = xor_frame(&encode_cmd_0x2c(0, 100, true, 1000, 2000), XOR_KEY_DEFAULT);
        assert_eq!(io.tx.last().unwrap(), &expected);
    }

    #[test]
    fn send_out_file_polled_aborts_between_slices() {
        let mut io = ScriptedTransport::default();
        io.on_next_write(&[]);
        let mut params = d4_value(0x26, 700_000);
        params.extend_from_slice(&d4_value(0x36, 500_000));
        io.on_next_write(&params);
        let mut ver = vec![0xD4, 0x01, 0x05, 0x7F];
        ver.extend_from_slice(b"V.TEST");
        ver.push(0xFF);
        io.on_next_write(&ver);
        io.on_next_write(&[]); // first slice settle

        let mut sess = Session::new(io).with_timeouts(Duration::ZERO, Duration::from_millis(50));
        sess.connect().expect("connect");
        let mut n = 0u32;
        // Payload longer than SERIAL_CANCEL_CHUNK so poll runs mid-file.
        let payload = vec![0xABu8; 400];
        let err = sess
            .send_out_file_polled(&payload, true, None, || {
                n += 1;
                n > 1
            })
            .expect_err("abort");
        assert!(err.contains("cancel"));
        assert!(n >= 2);
    }
}
