//! In-process TopWisdom TL-410C controller for the KizamuBeam virtual-device preset.
//!
//! Same role as the existing KizamuBeam Virtual Machine presets: the real driver
//! talks to a local stand-in with no shop hardware. TL-410C stays USB-serial, so
//! this appears as a named serial port instead of the VM's TCP/UDP ports.
//! Replies are plaintext (live RX); host TX is XOR `0x63`.

use crate::topwisdom_body::{decode_5x7, encode_5x7};
use crate::topwisdom_session::TopWisdomTransport;
use crate::topwisdom_wire::{
    xor_frame, AXIS_ID_A, AXIS_ID_B, AXIS_ID_C, AXIS_ID_D, AXIS_ID_E, STEP_AXIS_X, STEP_AXIS_Y,
    XOR_KEY_DEFAULT,
};
use std::collections::VecDeque;
use std::time::Duration;

/// Serial port name listed beside the existing VM port injection.
pub const VIRTUAL_TL410C_PORT: &str = "kizamubeam-tl410c-virtual";

const BED_X_UM: i64 = 700_000;
const BED_Y_UM: i64 = 500_000;

/// Stateful TL-410C stand-in: connect, status, jog, move, frame, stop. Never fires.
pub struct VirtualTl410 {
    xor_key: u8,
    x_um: i64,
    y_um: i64,
    rx: VecDeque<u8>,
    stored_out: Vec<u8>,
    laser_on: bool,
}

impl Default for VirtualTl410 {
    fn default() -> Self {
        Self::new()
    }
}

impl VirtualTl410 {
    pub fn new() -> Self {
        Self {
            xor_key: XOR_KEY_DEFAULT,
            x_um: 0,
            y_um: 0,
            rx: VecDeque::new(),
            stored_out: Vec::new(),
            laser_on: false,
        }
    }

    pub fn position_um(&self) -> (i64, i64) {
        (self.x_um, self.y_um)
    }

    pub fn stored_out_len(&self) -> usize {
        self.stored_out.len()
    }

    /// Virtual tube stays off even if a Start-tail arrives.
    pub fn laser_on(&self) -> bool {
        self.laser_on
    }

    fn push_rx(&mut self, plain: &[u8]) {
        self.rx.extend(plain.iter().copied());
    }

    fn clamp_xy(&mut self) {
        self.x_um = self.x_um.clamp(0, BED_X_UM);
        self.y_um = self.y_um.clamp(0, BED_Y_UM);
    }

    fn handle_write(&mut self, wire: &[u8]) {
        if wire.is_empty() {
            return;
        }
        // Contour `cmd_0x2c_fire` is TX-only. Drop an unread 0x84/0x85 echo so the
        // next status/position poll is not poisoned (settled `cmd_0x2c` still reads it).
        if !self.rx.is_empty() && self.rx.iter().all(|&b| b == 0x84 || b == 0x85) {
            self.rx.clear();
        }
        let logical = xor_frame(wire, self.xor_key);
        if looks_like_command(&logical) {
            self.handle_logical(&logical);
        } else {
            // Serial raw `.out` pull (already XOR'd on disk / in Session::write_raw).
            self.stored_out.extend_from_slice(wire);
        }
    }

    fn handle_logical(&mut self, logical: &[u8]) {
        let mut i = 0;
        while i < logical.len() {
            let rest = &logical[i..];
            if rest.starts_with(&[0xD1, 0x09]) {
                i += 2; // keepalive: live board often silent
                continue;
            }
            if rest.starts_with(&[0xD1, 0x0A]) {
                i += 2;
                continue;
            }
            if rest.starts_with(&[0xD1, 0x12]) {
                let mut reply = vec![0xD1, 0x12];
                reply.extend_from_slice(&encode_5x7(self.x_um));
                reply.extend_from_slice(&encode_5x7(self.y_um));
                self.push_rx(&reply);
                i += 2;
                continue;
            }
            if rest.starts_with(&[0xD1, 0x01])
                || rest.starts_with(&[0xD1, 0x02])
                || rest.starts_with(&[0xD1, 0x03])
                || rest.starts_with(&[0xD1, 0x00])
            {
                i += 2; // stop / pause / resume / D1 00
                continue;
            }
            if rest.starts_with(&[0xE1, 0x04, 0xD1, 0x00]) {
                // Start-tail: record only. Tube stays off.
                self.laser_on = false;
                i += 4;
                continue;
            }
            if rest.first() == Some(&0xE1) {
                self.laser_on = false;
                i += rest.len().min(6);
                continue;
            }
            if rest.first() == Some(&0xCE) {
                let mut reply = vec![0xCE, 0x00];
                reply.extend_from_slice(&encode_5x7(0));
                self.push_rx(&reply);
                i += 1;
                continue;
            }
            if rest.starts_with(&[0xD6, 0, 0, 0, 0, 0]) {
                i += 6;
                continue;
            }
            if rest.len() >= 4 && rest[0] == 0xD4 && rest[1] == 0x00 {
                let id = unpack_id(rest[2], rest[3]);
                self.push_rx(&self.d4_reply(id));
                i += 4;
                continue;
            }
            if rest.len() >= 8 && rest[0] == 0xD2 {
                if let Some(delta) = decode_5x7(&rest[3..8]) {
                    self.apply_step(rest[2], delta);
                }
                self.push_rx(&rest[..8]);
                i += 8;
                continue;
            }
            if rest.len() >= 34 && rest[0] == 0xC5 && rest[1] == 0x02 && (rest[0x17] == 0x85 || rest[0x17] == 0x84)
            {
                let x = decode_5x7(&rest[0x18..0x1d]).unwrap_or(self.x_um);
                let y = decode_5x7(&rest[0x1d..0x22]).unwrap_or(self.y_um);
                if rest[0x17] == 0x85 {
                    self.x_um = x;
                    self.y_um = y;
                } else {
                    self.x_um += x;
                    self.y_um += y;
                }
                self.clamp_xy();
                self.push_rx(&[rest[0x17]]);
                i += 34;
                continue;
            }
            if rest.len() >= 31 && rest[0] == 0xC5 && rest[1] == 0x02 && rest[0x17] == 0xD2 {
                if let Some(delta) = decode_5x7(&rest[0x1a..0x1f]) {
                    self.apply_step(rest[0x19], delta);
                }
                i += 31;
                continue;
            }
            if rest.len() >= 35 && rest[0] == 0xD5 {
                i += 35;
                continue;
            }
            if rest.len() >= 12 && rest[0] == 0xD3 && rest[1] == 0x00 {
                i += 12;
                continue;
            }
            // Unknown logical opcode: drop the rest of this write.
            break;
        }
    }

    fn apply_step(&mut self, axis: u8, delta: i64) {
        if axis == STEP_AXIS_X {
            self.x_um += delta;
        } else if STEP_AXIS_Y == Some(axis) {
            self.y_um += delta;
        }
        self.clamp_xy();
    }

    fn d4_reply(&self, id: u16) -> Vec<u8> {
        if id == 0x2FF {
            let mut v = vec![0xD4, 0x01, pack_id(0x2FF)[0], pack_id(0x2FF)[1]];
            v.extend_from_slice(b"V.L017.104");
            v.extend_from_slice(&[0xFF; 6]);
            v.extend_from_slice(b"TZD_L017.TFL");
            v.extend_from_slice(&[0xFF; 4]);
            return v;
        }
        let val = match id {
            0x26 => BED_X_UM,
            0x36 => BED_Y_UM,
            AXIS_ID_A => self.x_um,
            AXIS_ID_B => self.y_um,
            AXIS_ID_C => 0,
            AXIS_ID_D => 50_000,
            AXIS_ID_E => 0,
            _ => 0,
        };
        let [hi, lo] = pack_id(id);
        let mut v = vec![0xD4, 0x01, hi, lo];
        v.extend_from_slice(&encode_5x7(val));
        v
    }
}

impl TopWisdomTransport for VirtualTl410 {
    fn write_all(&mut self, data: &[u8]) -> Result<(), String> {
        self.handle_write(data);
        Ok(())
    }

    fn read_timeout(&mut self, buf: &mut [u8], _timeout: Duration) -> Result<usize, String> {
        if self.rx.is_empty() {
            return Ok(0);
        }
        let n = buf.len().min(self.rx.len());
        for slot in buf.iter_mut().take(n) {
            *slot = self.rx.pop_front().unwrap();
        }
        Ok(n)
    }
}

fn pack_id(id: u16) -> [u8; 2] {
    [((id >> 7) & 0x7F) as u8, (id & 0x7F) as u8]
}

fn unpack_id(hi: u8, lo: u8) -> u16 {
    (((hi as u16) & 0x7F) << 7) | ((lo as u16) & 0x7F)
}

fn looks_like_command(logical: &[u8]) -> bool {
    if logical.is_empty() || logical.len() > 40 {
        return false;
    }
    matches!(
        logical[0],
        0xD1 | 0xD2 | 0xD3 | 0xD4 | 0xD5 | 0xD6 | 0xC5 | 0xCE | 0xE1 | 0x80 | 0x81 | 0x82 | 0x83
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::topwisdom_session::Session;
    use crate::topwisdom_wire::{encode_cmd_0x2c, encode_e1_04_d1_00};
    use std::time::Duration;

    fn sess() -> Session<VirtualTl410> {
        Session::new(VirtualTl410::new()).with_timeouts(Duration::ZERO, Duration::from_millis(50))
    }

    #[test]
    fn virtual_connect_status_jog_move_stop() {
        let mut s = sess();
        let info = s.connect().expect("connect");
        assert_eq!(info.param_0x26, BED_X_UM);
        assert_eq!(info.param_0x36, BED_Y_UM);
        assert!(info.version_fields.iter().any(|f| f.contains("V.L017")));

        let p0 = s.read_position().expect("status");
        assert_eq!((p0.x, p0.y), (0, 0));

        s.jog_relative_um(1000, 0).expect("jog x");
        s.jog_relative_um(0, 2000).expect("jog y");
        let p1 = s.read_position().expect("after jog");
        assert_eq!((p1.x, p1.y), (1000, 2000));

        s.cmd_0x2c(0, 100, true, 10_000, 20_000).expect("abs move");
        let p2 = s.refresh_host_position().expect("after move");
        assert_eq!((p2.x, p2.y), (10_000, 20_000));

        s.cmd_0x2c_fire(0, 100, true, 12_000, 22_000)
            .expect("frame chord");
        let p3 = s.read_position().expect("after frame");
        assert_eq!((p3.x, p3.y), (12_000, 22_000));

        s.job_stop().expect("stop");
        s.disconnect().expect("disconnect");
        assert!(!s.is_connected());
    }

    #[test]
    fn virtual_store_out_never_fires() {
        let mut s = sess();
        s.connect().expect("connect");
        let payload = xor_frame(&[0x11, 0x22, 0x33, 0x44], XOR_KEY_DEFAULT);
        s.send_out_file_ex(&payload, false, None)
            .expect("store");
        s.send_out_file_ex(&payload, true, None)
            .expect("store+tail ignored");
        let io = s.into_transport();
        assert_eq!(io.stored_out_len(), payload.len() * 2);
        assert!(!io.laser_on());
        let _ = encode_cmd_0x2c(0, 100, true, 0, 0);
        let _ = encode_e1_04_d1_00();
    }
}
