//! TopWisdom TL-410C live serial wire codec (logical + XOR framing).
//!
//! Grounded in SendData.dll decompile + 2026-12-12 AutoLaser proxy captures.
//! Units on the wire for positions/steps are micrometres (mm × 1000), same as `.out`.

use crate::topwisdom_body::{decode_2x7, decode_5x7, encode_2x7, encode_5x7};

/// Default AutoLaser serial XOR key (`DAT_1800171e8`).
pub const XOR_KEY_DEFAULT: u8 = 0x63;

/// Alternate key when `SetMainFramWnd(..., 1)` was used.
pub const XOR_KEY_ALT: u8 = 0xAA;

/// Axis Control poll parameter ids (`TZ_OnlineOperate` cmd `0x2A` / `FUN_18000a9a0`).
pub const AXIS_ID_A: u16 = 0x221;
pub const AXIS_ID_B: u16 = 0x231;
pub const AXIS_ID_C: u16 = 0x241;
pub const AXIS_ID_D: u16 = 0x251;
pub const AXIS_ID_E: u16 = 0x261;

/// D2 step axis byte for UI X (live capture).
pub const STEP_AXIS_X: u8 = 0x02;

/// D2 step axis byte for UI Y — live RE 2026-12-12: `param0=1`, axis `0x01`, +300 µm → Δy≈+294 off corner.
/// Near top-right home (wire ≈0,0) Y steps may soft-limit to no motion — jog into bed first.
pub const STEP_AXIS_Y: Option<u8> = Some(0x01);

/// Axis Control `param0` observed for the successful Y step (X captures used `0x00` and `0x01`).
pub const STEP_PARAM0_Y: u8 = 0x01;

/// Axis byte that must never be used for jog probes (relative X adder; large travel).
pub const STEP_AXIS_UNSAFE: u8 = 0x03;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PositionUm {
    pub x: i64,
    pub y: i64,
}

/// Cmd 9 / `D5` continuous-jog payload (`FUN_18000a460`). Values are raw EXE ints (µm for
/// the five 35-bit fields in captures; speed fields are “percent” before 14-bit scale).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cmd9D5 {
    pub mode: u8,
    pub fields: [i32; 5],
    /// Four speed-like ints; encoded as `((v/100)*16384)/100` clamped to `0x3FFF`.
    pub speeds: [i32; 4],
}

impl PositionUm {
    pub fn to_mm(self) -> (f64, f64) {
        (self.x as f64 / 1000.0, self.y as f64 / 1000.0)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AxisPollUm {
    pub a: i64,
    pub b: i64,
    pub c: i64,
    pub d: i64,
    pub e: i64,
}

/// Vendor `(int)(mm * 1000.0 + 0.5)` toward-zero cast — matches Axis Control −1 mm → −999.
pub fn vendor_mm_to_um(mm: f64) -> i64 {
    (mm * 1000.0 + 0.5) as i64
}

/// XOR every byte (serial TX path). RX in captures is already plaintext.
pub fn xor_frame(data: &[u8], key: u8) -> Vec<u8> {
    data.iter().map(|b| b ^ key).collect()
}

fn pack_param_id(id: u16) -> [u8; 2] {
    [((id >> 7) & 0x7F) as u8, (id & 0x7F) as u8]
}

fn unpack_param_id(hi: u8, lo: u8) -> u16 {
    (((hi as u16) & 0x7F) << 7) | ((lo as u16) & 0x7F)
}

/// Connect / keepalive — `TZ_OnlineOperate` cmd `0x45` → logical `D1 09`.
pub fn encode_connect_keepalive() -> [u8; 2] {
    [0xD1, 0x09]
}

/// Teardown — cmd `0x46` → logical `D1 0A`.
pub fn encode_disconnect() -> [u8; 2] {
    [0xD1, 0x0A]
}

/// Read absolute position — cmd `5` → logical `D1 12`.
pub fn encode_read_position() -> [u8; 2] {
    [0xD1, 0x12]
}

/// Job/motion stop — `TZ_OnlineOperate` cmd `0x0D` → logical `D1 01`
/// (`FUN_18000a6b0`). AutoLaser clears the work flag and KillTimer before this.
/// RE-mapped from EXE call graph; not live-proven on the DSP yet.
pub fn encode_job_stop() -> [u8; 2] {
    [0xD1, 0x01]
}

/// Pause — cmd `0x0B` → logical `D1 02` (`FUN_18000a6c0`).
/// Paired with [`encode_job_resume`]; AutoLaser stores local paused=1 after send.
pub fn encode_job_pause() -> [u8; 2] {
    [0xD1, 0x02]
}

/// Resume — cmd `0x0C` → logical `D1 03` (`FUN_18000a6d0`).
/// Paired with [`encode_job_pause`]; AutoLaser stores local paused=0 after send.
pub fn encode_job_resume() -> [u8; 2] {
    [0xD1, 0x03]
}

/// Soft reset / 复位 — OnlineOperate `0x4D` → `D6` + five zero bytes (`FUN_18000ae30`).
/// KizamuBeam maps GRBL-style `$X` here for TopWisdom (TX packing RE-confirmed; alarm-clear effect untested live).
pub fn encode_soft_reset() -> [u8; 6] {
    [0xD6, 0, 0, 0, 0, 0]
}

/// Single `D4 00` parameter read (4 bytes).
pub fn encode_d4_read(id: u16) -> [u8; 4] {
    let [hi, lo] = pack_param_id(id);
    [0xD4, 0x00, hi, lo]
}

/// Parameter write — `FUN_18000af80`: `D4 01` + id + value digits duplicated (14 bytes).
pub fn encode_d4_write(id: u16, value_um: i64) -> [u8; 14] {
    let [hi, lo] = pack_param_id(id);
    let d = encode_5x7(value_um);
    let mut out = [0u8; 14];
    out[0] = 0xD4;
    out[1] = 0x01;
    out[2] = hi;
    out[3] = lo;
    out[4..9].copy_from_slice(&d);
    out[9..14].copy_from_slice(&d);
    out
}

/// Scale used by cmd 9 / 0x2B speed fields: `((v/100)*16384)/100`, clamp `0..=0x3FFF`.
pub fn encode_speed_14(v: i32) -> [u8; 2] {
    let mut i = ((((v as f64) / 100.0) * 16384.0) / 100.0) as i32;
    if i < 0 {
        i = 0;
    }
    if i > 0x3FFF {
        i = 0x3FFF;
    }
    [(i >> 7) as u8 & 0x7F, (i as u8) & 0x7F]
}

fn decode_speed_14(b: &[u8]) -> Option<u16> {
    if b.len() < 2 {
        return None;
    }
    Some((((b[0] as u16) & 0x7F) << 7) | ((b[1] as u16) & 0x7F))
}

/// Cmd 9 continuous jog — `D5` + mode + 5×35-bit + 4×14-bit (`FUN_18000a460`). 35 bytes.
pub fn encode_cmd9_d5(msg: &Cmd9D5) -> [u8; 35] {
    let mut out = [0u8; 35];
    out[0] = 0xD5;
    out[1] = msg.mode;
    for (i, &f) in msg.fields.iter().enumerate() {
        out[2 + i * 5..7 + i * 5].copy_from_slice(&encode_5x7(f as i64));
    }
    for (i, &s) in msg.speeds.iter().enumerate() {
        out[27 + i * 2..29 + i * 2].copy_from_slice(&encode_speed_14(s));
    }
    out
}

/// Live RE: with **speeds all zero**, field1 = relative X µm, field3 = relative Y µm.
/// Do not put absolute position in field1 — it is added. `field4` kept as capture `200000`.
pub fn encode_cmd9_d5_rel_xy(dx_um: i64, dy_um: i64) -> [u8; 35] {
    encode_cmd9_d5(&Cmd9D5 {
        mode: 0,
        fields: [0, dx_um as i32, 0, dy_um as i32, 200_000],
        speeds: [0, 0, 0, 0],
    })
}

/// Decode cmd 9 logical frame. Speed fields returned as raw 14-bit wire values (not percent).
pub fn decode_cmd9_d5(plain: &[u8]) -> Option<(u8, [i64; 5], [u16; 4])> {
    if plain.len() < 35 || plain[0] != 0xD5 {
        return None;
    }
    let mut fields = [0i64; 5];
    for i in 0..5 {
        fields[i] = decode_5x7(&plain[2 + i * 5..7 + i * 5])?;
    }
    let mut speeds = [0u16; 4];
    for i in 0..4 {
        speeds[i] = decode_speed_14(&plain[27 + i * 2..29 + i * 2])?;
    }
    Some((plain[1], fields, speeds))
}

/// Shared `C5 02` + lead + four `C0` speed tags prefix used by cmds `0x2B` / `0x2C`
/// (`FUN_18000aa20` / `FUN_18000ab30`). Writes 23 bytes at `out[0..0x17]`.
fn encode_c5_speed_prefix(out: &mut [u8], lead_um: i64, speed_percent: i32) {
    out[0] = 0xC5;
    out[1] = 0x02;
    out[2..7].copy_from_slice(&encode_5x7(lead_um));
    // LE stores of 0x01C0 / 0x02C0 / 0x08C0 / 0x03C0 → C0 01, C0 02, C0 08, C0 03.
    let tags: [[u8; 2]; 4] = [[0xC0, 0x01], [0xC0, 0x02], [0xC0, 0x08], [0xC0, 0x03]];
    let sp = encode_speed_14_0x2b(speed_percent);
    let mut o = 7;
    for tag in tags {
        out[o] = tag[0];
        out[o + 1] = tag[1];
        out[o + 2] = sp[0];
        out[o + 3] = sp[1];
        o += 4;
    }
}

/// Cmd `0x2B` block — `C5 02` + lead 35-bit + four `C0` speed tags + trailing `D2` step
/// (`FUN_18000aa20`). 31 bytes.
///
/// AutoLaser Axis Control: continuous jog and per-axis/机器原点 use this cmd.
/// `机器原点` packs first D2 byte `3` + config flag + UI distance — do not treat as
/// safe `$H` (live probes already mark D2 channel `0x03` unsafe).
pub fn encode_cmd_0x2b(
    lead_um: i64,
    speed_percent: i32,
    param0: u8,
    axis: u8,
    delta_um: i64,
) -> [u8; 31] {
    let mut out = [0u8; 31];
    encode_c5_speed_prefix(&mut out, lead_um, speed_percent);
    out[0x17] = 0xD2;
    out[0x18] = param0;
    out[0x19] = axis;
    out[0x1a..0x1f].copy_from_slice(&encode_5x7(delta_um));
    out
}

/// Cmd `0x2C` block — same `C5`/`C0` prefix as `0x2B`, then `84`/`85` + two 35-bit
/// coords (`FUN_18000ab30`). 34 bytes.
///
/// `param_2[0]==0` → opcode **`0x85` absolute** work µm (`param_2[1]`/`[2]`);
/// nonzero → **`0x84` relative**. Axis Control plane `原点` uses `0x85`+(0,0)
/// (live-proven →≈0,0). KizamuBeam Move abs / Frame corners use the same `0x85`
/// path with arbitrary clamped XY (software; confirm non-zero on msi when free).
pub fn encode_cmd_0x2c(
    lead_um: i64,
    speed_percent: i32,
    abs_mode: bool,
    x_um: i64,
    y_um: i64,
) -> [u8; 34] {
    let mut out = [0u8; 34];
    encode_c5_speed_prefix(&mut out, lead_um, speed_percent);
    out[0x17] = if abs_mode { 0x85 } else { 0x84 };
    out[0x18..0x1d].copy_from_slice(&encode_5x7(x_um));
    out[0x1d..0x22].copy_from_slice(&encode_5x7(y_um));
    out
}

/// 0x2B uses `(v << 14) / 100` (not the double `/100` twice path of cmd 9).
fn encode_speed_14_0x2b(v: i32) -> [u8; 2] {
    let mut i = (v << 14) / 100;
    if i < 0 {
        i = 0;
    }
    if i > 0x3FFF {
        i = 0x3FFF;
    }
    [(i >> 7) as u8 & 0x7F, (i as u8) & 0x7F]
}

// --- File transfer (`TZ_TransFileOperate` / FUN_180003e20) ---
//
// KizamuBeam's live driver uses **serial raw** pull only (`Session::send_out_file`
// / `SERIAL_*_CHUNK`). The ethernet helpers below (`encode_eth_*`,
// `eth_transfer_chunk_plan`, `parse_eth_file_ack`) decode the DLL eth path for
// RE/docs and unit tests — they are **not** wired into Session or the Tauri
// streamer. Do not call them from the COM3 job path until an eth transport exists.

/// Ethernet / upgrade slice size used by the transfer thread.
/// Unused on the live serial driver (see module note above).
pub const FILE_CHUNK: usize = 0x400;
/// Serial raw pull max per WIRE-transfer (`context+0x38 == 0` path).
pub const SERIAL_RAW_CHUNK: usize = 0x2800;
/// Smaller serial slices when a cancel flag/poll is active so Stop can land mid-file.
pub const SERIAL_CANCEL_CHUNK: usize = 0x100;
/// Eth frame header length — unused on serial driver.
pub const ETH_HEADER_LEN: usize = 0x32;
/// Unused on serial driver.
pub const ETH_SEQ_START: u32 = 1;
/// Unused on serial driver.
pub const ETH_COUNTER_START: u16 = 0x0070;

/// Post-drain payload when transfer context `+0x24 != 0` (`FUN_18000a690` flag=1).
///
/// AutoLaser **Start** (control `0x404` → `0x140102f50`) stores `1` at object
/// `+0x98629`, which the TransFile wrapper copies to EXE `rdi+0x3c` = DLL
/// context `+0x24`, gating this frame after the `.out` drain. Other download
/// paths pass `0` (file only). DSP effect still uncaptured — treat as the
/// Start-gated post-transfer tail, not a freestanding "run" opcode.
pub fn encode_e1_04_d1_00() -> [u8; 4] {
    [0xE1, 0x04, 0xD1, 0x00]
}

/// OnlineOperate cmd 10 / `FUN_18000a690` flag 0 — `D1 00` only (not Start).
pub fn encode_d1_00() -> [u8; 2] {
    [0xD1, 0x00]
}

/// Status query — OnlineOperate cmd 1/2 → logical `CE` (`FUN` status layout).
pub fn encode_status_ce() -> [u8; 1] {
    [0xCE]
}

/// Decode `CE` | aux u8 | 35-bit. No Idle/Running enum in the DLL.
pub fn decode_status_ce(plain: &[u8]) -> Option<(u8, i64)> {
    if plain.len() < 7 || plain[0] != 0xCE {
        return None;
    }
    Some((plain[1], decode_5x7(&plain[2..7])?))
}

/// Two 7-bit digits for short `E1` args (clamp to 14-bit unsigned).
pub fn encode_14bit_u16(v: u16) -> [u8; 2] {
    let v = v.min(0x3FFF);
    [((v >> 7) as u8) & 0x7F, (v as u8) & 0x7F]
}

/// OnlineOperate `0x3F` — `E1 00` + 14-bit duplicated (`FUN_18000a3f0`, 6 B).
/// **Do not send on a live controller.** COM3 smoke 2026-12-13 (second run, no E1 01):
/// after this frame, `D1 12` went 0-byte and later Connects failed. Session/KB never TX this.
pub fn encode_e1_00(arg: u16) -> [u8; 6] {
    let d = encode_14bit_u16(arg);
    [0xE1, 0x00, d[0], d[1], d[0], d[1]]
}

/// OnlineOperate `0x3E` — `E1 01` + 14-bit (`FUN_18000a3d0`, 4 B).
/// **Do not send on a live controller.** COM3 smoke 2026-12-13: after this frame,
/// `D1 12` went 0-byte and later writes failed (probe hung). Session/KB never TX this.
pub fn encode_e1_01(arg: u16) -> [u8; 4] {
    let d = encode_14bit_u16(arg);
    [0xE1, 0x01, d[0], d[1]]
}

/// OnlineOperate `0x40` — `E1 03` + 14-bit (`FUN_18000a440`, 4 B).
pub fn encode_e1_03(arg: u16) -> [u8; 4] {
    let d = encode_14bit_u16(arg);
    [0xE1, 0x03, d[0], d[1]]
}

/// OnlineOperate `0x33` — `E1 08 CE` (`FUN_18000ad10`). Reply may include a bitmap.
pub fn encode_e1_08_ce() -> [u8; 3] {
    [0xE1, 0x08, 0xCE]
}

/// OnlineOperate `0x44` — `E1 09` (`FUN_18000a430`, 2 B).
pub fn encode_e1_09() -> [u8; 2] {
    [0xE1, 0x09]
}

/// OnlineOperate `0x4F` — `E1 0F` + 14-bit (`FUN_18000de10`, 4 B).
pub fn encode_e1_0f(arg: u16) -> [u8; 4] {
    let d = encode_14bit_u16(arg);
    [0xE1, 0x0F, d[0], d[1]]
}

/// `D1 71`–`74` — OnlineOperate cmds `0x2E`–`0x31` (not Axis 原点).
pub fn encode_d1_71_74(sub: u8) -> [u8; 2] {
    [0xD1, sub]
}

/// Clear 50-byte ethernet file-frame header. Payload XOR is separate ([`encode_file_slice`]).
///
/// **Unused** on the live COM3 driver — serial sends bare `.out` slices.
pub fn encode_eth_file_header(
    total_out_len: u32,
    seq: u32,
    remaining_before: u32,
    filename_stem: &[u8],
    slice_len: u16,
    counter: u16,
) -> [u8; 50] {
    let mut h = [0u8; 50];
    h[4..8].copy_from_slice(&total_out_len.to_be_bytes());
    h[8..12].copy_from_slice(&seq.to_be_bytes());
    h[12] = if remaining_before <= FILE_CHUNK as u32 {
        1
    } else {
        0
    };
    let n = filename_stem.len().min(8);
    h[13..13 + n].copy_from_slice(&filename_stem[..n]);
    h[21..24].copy_from_slice(b"OUT");
    h[29..31].copy_from_slice(&slice_len.to_be_bytes());
    h[31..33].copy_from_slice(&counter.to_be_bytes());
    h
}

/// XOR a `.out` slice for TX (ethernet: payload only; serial raw: entire pull).
pub fn encode_file_slice(plain_out: &[u8], xor_key: u8) -> Vec<u8> {
    xor_frame(plain_out, xor_key)
}

/// Max resends of the same eth file frame after `select` timeout (DLL: 2, then drop).
pub const ETH_FILE_ACK_RETRIES: u32 = 2;
/// Eth `recv` budget per frame (`0x432`).
pub const ETH_FILE_RECV_MAX: usize = 0x432;

/// Result of parsing a 50/51-byte ethernet file-transfer reply.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EthFileAck {
    /// Type `00 04` and seq bytes 8–11 match the last sent frame → advance.
    SeqMatch,
    /// Type `00 04` but seq mismatch → immediate resend (no counter bump).
    SeqMismatch,
    /// Type `00 01` → end wait, no seq check.
    Type01Done,
    /// Other / too short — not a transfer ack.
    Other,
}

/// Parse an ethernet file-transfer ack (WIRE-transfer.md).
///
/// **Unused** on the live COM3 driver.
pub fn parse_eth_file_ack(rx: &[u8], expected_seq: u32) -> EthFileAck {
    if rx.len() < 50 {
        return EthFileAck::Other;
    }
    let typ = u16::from_be_bytes([rx[0], rx[1]]);
    match typ {
        0x0004 => {
            let seq = u32::from_be_bytes([rx[8], rx[9], rx[10], rx[11]]);
            if seq == expected_seq {
                EthFileAck::SeqMatch
            } else {
                EthFileAck::SeqMismatch
            }
        }
        0x0001 => EthFileAck::Type01Done,
        _ => EthFileAck::Other,
    }
}

/// One ethernet file frame: clear 50-byte header + transport-XOR'd payload.
///
/// `out_file` is the on-disk `.out` (container already XOR'd). Transport XOR of
/// the slice is involutive → wire payload is plaintext container bytes.
///
/// **Unused** on the live COM3 driver — kept for RE parity tests only.
pub fn encode_eth_file_frame(
    out_file: &[u8],
    offset: usize,
    seq: u32,
    counter: u16,
    filename_stem: &[u8],
    xor_key: u8,
) -> Option<Vec<u8>> {
    if offset >= out_file.len() {
        return None;
    }
    let total = out_file.len() as u32;
    let remaining = total - offset as u32;
    let slice_len = remaining.min(FILE_CHUNK as u32) as usize;
    let slice = &out_file[offset..offset + slice_len];
    let mut frame = Vec::with_capacity(ETH_HEADER_LEN + slice_len);
    frame.extend_from_slice(&encode_eth_file_header(
        total,
        seq,
        remaining,
        filename_stem,
        slice_len as u16,
        counter,
    ));
    frame.extend(encode_file_slice(slice, xor_key));
    Some(frame)
}

/// Plan of (offset, seq, counter) for an ethernet transfer of `out_file`.
///
/// **Unused** on the live COM3 driver.
pub fn eth_transfer_chunk_plan(out_len: usize) -> Vec<(usize, u32, u16)> {
    let mut plan = Vec::new();
    let mut offset = 0usize;
    let mut seq = ETH_SEQ_START;
    let mut counter = ETH_COUNTER_START;
    while offset < out_len {
        plan.push((offset, seq, counter));
        offset += FILE_CHUNK.min(out_len - offset);
        seq = seq.wrapping_add(1);
        counter = counter.wrapping_add(1);
    }
    plan
}

/// Axis Control poll — cmd `0x2A`: five stacked `D4 00` reads (20 bytes).
pub fn encode_axis_poll() -> [u8; 20] {
    let mut out = [0u8; 20];
    for (i, id) in [AXIS_ID_A, AXIS_ID_B, AXIS_ID_C, AXIS_ID_D, AXIS_ID_E]
        .into_iter()
        .enumerate()
    {
        out[i * 4..(i + 1) * 4].copy_from_slice(&encode_d4_read(id));
    }
    out
}

/// Version string read — cmd `4` → `D4 00` id `0x2FF`.
pub fn encode_read_version() -> [u8; 4] {
    encode_d4_read(0x2FF)
}

/// Post-connect param pair seen in live Connect capture (ids `0x26`, `0x36`).
pub fn encode_connect_param_reads() -> [u8; 8] {
    let mut out = [0u8; 8];
    out[0..4].copy_from_slice(&encode_d4_read(0x26));
    out[4..8].copy_from_slice(&encode_d4_read(0x36));
    out
}

/// Decode `D1 12` + two 35-bit fields (12 bytes plaintext RX).
pub fn decode_position_reply(plain: &[u8]) -> Option<PositionUm> {
    if plain.len() < 12 || plain[0] != 0xD1 || plain[1] != 0x12 {
        return None;
    }
    Some(PositionUm {
        x: decode_5x7(&plain[2..7])?,
        y: decode_5x7(&plain[7..12])?,
    })
}

/// Decode one `D4 01 hi lo` + 5 digits (9 bytes).
pub fn decode_d4_value(plain: &[u8]) -> Option<(u16, i64)> {
    if plain.len() < 9 || plain[0] != 0xD4 || plain[1] != 0x01 {
        return None;
    }
    let id = unpack_param_id(plain[2], plain[3]);
    let val = decode_5x7(&plain[4..9])?;
    Some((id, val))
}

/// Decode Axis Control 5×`D4 01` reply (45 bytes).
pub fn decode_axis_poll_reply(plain: &[u8]) -> Option<AxisPollUm> {
    if plain.len() < 45 {
        return None;
    }
    let mut vals = [0i64; 5];
    let expect = [AXIS_ID_A, AXIS_ID_B, AXIS_ID_C, AXIS_ID_D, AXIS_ID_E];
    for i in 0..5 {
        let chunk = &plain[i * 9..(i + 1) * 9];
        let (id, val) = decode_d4_value(chunk)?;
        if id != expect[i] {
            return None;
        }
        vals[i] = val;
    }
    Some(AxisPollUm {
        a: vals[0],
        b: vals[1],
        c: vals[2],
        d: vals[3],
        e: vals[4],
    })
}

/// Encode a position as the five-digit payload used on the wire (µm).
pub fn encode_position_um(x_mm: f64, y_mm: f64) -> [u8; 10] {
    let mut out = [0u8; 10];
    out[0..5].copy_from_slice(&encode_5x7(vendor_mm_to_um(x_mm)));
    out[5..10].copy_from_slice(&encode_5x7(vendor_mm_to_um(y_mm)));
    out
}

/// Axis Control relative step — cmd `0x24` / `FUN_18000a950`.
pub fn encode_axis_step(param0: u8, axis: u8, delta_um: i64) -> [u8; 8] {
    let digits = encode_5x7(delta_um);
    [
        0xD2, param0, axis, digits[0], digits[1], digits[2], digits[3], digits[4],
    ]
}

/// Decode Axis Control step reply / echo (`D2` + 7 bytes).
pub fn decode_axis_step_ack(plain: &[u8]) -> bool {
    plain.len() >= 8 && plain[0] == 0xD2
}

/// Parse a D2 step frame into (param0, axis, delta_um).
pub fn decode_axis_step(plain: &[u8]) -> Option<(u8, u8, i64)> {
    if plain.len() < 8 || plain[0] != 0xD2 {
        return None;
    }
    Some((plain[1], plain[2], decode_5x7(&plain[3..8])?))
}

/// Cmd 6 — `D3 00` + two 35-bit ints (`FUN_18000a820`). Always 12 bytes.
pub fn encode_cmd6_xy(x_um: i64, y_um: i64) -> [u8; 12] {
    let mut out = [0u8; 12];
    out[0] = 0xD3;
    out[1] = 0x00;
    out[2..7].copy_from_slice(&encode_5x7(x_um));
    out[7..12].copy_from_slice(&encode_5x7(y_um));
    out
}

/// Cmd 7 jog/move packing (`FUN_18000ae70`). Returns 3, 5, or 11 logical bytes.
pub fn encode_cmd7_xy(x: i32, y: i32) -> Vec<u8> {
    let ax = x.wrapping_abs() as u32;
    let ay = y.wrapping_abs() as u32;
    if ax > 0x1FFF || ay > 0x1FFF {
        let mut out = vec![0x80];
        out.extend_from_slice(&encode_5x7(x as i64));
        out.extend_from_slice(&encode_5x7(y as i64));
        return out;
    }
    if x == 0 {
        if y != 0 {
            let d = encode_2x7(y as i64);
            return vec![0x83, d[0], d[1]];
        }
        // both zero — DLL still emits 0x80 path only for wide; short zero is unused.
        // Emit X-only zero as 0x82 00 00 for determinism.
        return vec![0x82, 0x00, 0x00];
    }
    if y == 0 {
        let d = encode_2x7(x as i64);
        return vec![0x82, d[0], d[1]];
    }
    let dx = encode_2x7(x as i64);
    let dy = encode_2x7(y as i64);
    vec![0x81, dx[0], dx[1], dy[0], dy[1]]
}

/// Decode cmd 7 logical frame back to (x, y) integers (same units the EXE passed in).
pub fn decode_cmd7_xy(plain: &[u8]) -> Option<(i32, i32)> {
    if plain.is_empty() {
        return None;
    }
    match plain[0] {
        0x82 if plain.len() >= 3 => Some((decode_2x7(&plain[1..3])? as i32, 0)),
        0x83 if plain.len() >= 3 => Some((0, decode_2x7(&plain[1..3])? as i32)),
        0x81 if plain.len() >= 5 => Some((
            decode_2x7(&plain[1..3])? as i32,
            decode_2x7(&plain[3..5])? as i32,
        )),
        0x80 if plain.len() >= 11 => Some((
            decode_5x7(&plain[1..6])? as i32,
            decode_5x7(&plain[6..11])? as i32,
        )),
        _ => None,
    }
}

/// Decode version reply: `D4 01` id `0x2FF` + FF/NUL-padded ASCII fields.
pub fn decode_version_reply(plain: &[u8]) -> Option<Vec<String>> {
    if plain.len() < 9 || plain[0] != 0xD4 || plain[1] != 0x01 {
        return None;
    }
    if unpack_param_id(plain[2], plain[3]) != 0x2FF {
        return None;
    }
    let mut fields = Vec::new();
    let mut cur = String::new();
    for &b in &plain[4..] {
        if b == 0x00 || b == 0xFF {
            if !cur.is_empty() {
                fields.push(std::mem::take(&mut cur));
            }
            continue;
        }
        if (32..127).contains(&b) {
            cur.push(b as char);
        } else if !cur.is_empty() {
            fields.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        fields.push(cur);
    }
    Some(fields)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connect_xor_matches_capture() {
        let logical = encode_connect_keepalive();
        assert_eq!(logical, [0xD1, 0x09]);
        assert_eq!(xor_frame(&logical, XOR_KEY_DEFAULT), vec![0xB2, 0x6A]);
    }

    #[test]
    fn disconnect_xor() {
        assert_eq!(
            xor_frame(&encode_disconnect(), XOR_KEY_DEFAULT),
            vec![0xB2, 0x69]
        );
    }

    #[test]
    fn stop_pause_resume_d1_mapping() {
        // OnlineOperate 0x0D/0x0B/0x0C → D1 01/02/03 (not sequential id==subtype).
        assert_eq!(encode_job_stop(), [0xD1, 0x01]);
        assert_eq!(encode_job_pause(), [0xD1, 0x02]);
        assert_eq!(encode_job_resume(), [0xD1, 0x03]);
        assert_eq!(encode_soft_reset(), [0xD6, 0, 0, 0, 0, 0]);
        assert_eq!(
            xor_frame(&encode_job_stop(), XOR_KEY_DEFAULT),
            vec![0xB2, 0x62]
        );
    }

    #[test]
    fn axis_poll_tx_matches_capture() {
        let logical = encode_axis_poll();
        assert_eq!(
            &logical[..],
            &[
                0xD4, 0x00, 0x04, 0x21, 0xD4, 0x00, 0x04, 0x31, 0xD4, 0x00, 0x04, 0x41, 0xD4, 0x00,
                0x04, 0x51, 0xD4, 0x00, 0x04, 0x61,
            ]
        );
    }

    #[test]
    fn axis_poll_rx_latest_capture() {
        let rx: [u8; 45] = [
            0xD4, 0x01, 0x04, 0x21, 0x00, 0x00, 0x06, 0x75, 0x01, 0xD4, 0x01, 0x04, 0x31, 0x00,
            0x00, 0x02, 0x60, 0x63, 0xD4, 0x01, 0x04, 0x41, 0x00, 0x00, 0x00, 0x00, 0x00, 0xD4,
            0x01, 0x04, 0x51, 0x00, 0x00, 0x03, 0x06, 0x50, 0xD4, 0x01, 0x04, 0x61, 0x00, 0x00,
            0x00, 0x00, 0x00,
        ];
        let poll = decode_axis_poll_reply(&rx).expect("poll");
        assert_eq!(poll.a, 113_281);
        assert_eq!(poll.b, 45_155);
    }

    #[test]
    fn position_reply_from_capture() {
        let mut rx = vec![0xD1, 0x12];
        rx.extend_from_slice(&encode_5x7(569_050));
        rx.extend_from_slice(&encode_5x7(68_202));
        let pos = decode_position_reply(&rx).expect("pos");
        assert_eq!(pos.to_mm(), (569.050, 68.202));
    }

    #[test]
    fn version_read_id() {
        assert_eq!(encode_read_version(), [0xD4, 0x00, 0x05, 0x7F]);
    }

    #[test]
    fn axis_step_matches_1mm_capture() {
        let logical = encode_axis_step(0x00, STEP_AXIS_X, -999);
        assert_eq!(logical, [0xD2, 0x00, 0x02, 0x7F, 0x7F, 0x7F, 0x78, 0x19]);
        assert_eq!(
            xor_frame(&logical, XOR_KEY_DEFAULT),
            vec![0xB1, 0x63, 0x61, 0x1C, 0x1C, 0x1C, 0x1B, 0x7A]
        );
        assert_eq!(decode_axis_step(&logical), Some((0x00, 0x02, -999)));
    }

    #[test]
    fn vendor_rounding_minus_one_mm() {
        assert_eq!(vendor_mm_to_um(-1.0), -999);
        assert_eq!(vendor_mm_to_um(1.0), 1000);
        assert_eq!(vendor_mm_to_um(-10.0), -9999);
    }

    #[test]
    fn cmd7_matches_wire_table() {
        assert_eq!(encode_cmd7_xy(500, 0), vec![0x82, 0x03, 0x74]);
        assert_eq!(encode_cmd7_xy(0, -1), vec![0x83, 0x7F, 0x7F]);
        assert_eq!(encode_cmd7_xy(1000, -1000), vec![0x81, 0x07, 0x68, 0x78, 0x18]);
        let wide = encode_cmd7_xy(10_000, 0);
        assert_eq!(wide[0], 0x80);
        assert_eq!(wide.len(), 11);
        assert_eq!(decode_cmd7_xy(&encode_cmd7_xy(500, 0)), Some((500, 0)));
        assert_eq!(decode_cmd7_xy(&encode_cmd7_xy(0, -1)), Some((0, -1)));
        assert_eq!(decode_cmd7_xy(&encode_cmd7_xy(1000, -1000)), Some((1000, -1000)));
    }

    #[test]
    fn cmd6_roundtrip() {
        let f = encode_cmd6_xy(210_437, 187_969);
        assert_eq!(f[0], 0xD3);
        assert_eq!(f[1], 0x00);
        assert_eq!(decode_5x7(&f[2..7]), Some(210_437));
        assert_eq!(decode_5x7(&f[7..12]), Some(187_969));
    }

    #[test]
    fn cmd9_d5_matches_capture() {
        let msg = Cmd9D5 {
            mode: 0,
            fields: [0, 310_295, 0, 115_068, 200_000],
            speeds: [2000, 3000, 2000, 3000],
        };
        let frame = encode_cmd9_d5(&msg);
        assert_eq!(frame.len(), 35);
        assert_eq!(frame[0], 0xD5);
        assert_eq!(
            &frame[..],
            &[
                0xd5, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x12, 0x78, 0x17, 0x00,
                0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07, 0x02, 0x7c, 0x00, 0x00, 0x0c, 0x1a,
                0x40, 0x19, 0x4c, 0x26, 0x33, 0x19, 0x4c, 0x26, 0x33,
            ]
        );
        let (mode, fields, speeds) = decode_cmd9_d5(&frame).expect("decode");
        assert_eq!(mode, 0);
        assert_eq!(fields, [0, 310_295, 0, 115_068, 200_000]);
        assert_eq!(speeds, [3276, 4915, 3276, 4915]);
    }

    #[test]
    fn d4_write_duplicates_digits() {
        let w = encode_d4_write(0x231, 171_777);
        assert_eq!(w[0], 0xD4);
        assert_eq!(w[1], 0x01);
        assert_eq!(&w[4..9], &w[9..14]);
        assert_eq!(decode_5x7(&w[4..9]), Some(171_777));
    }

    #[test]
    fn cmd_0x2b_embeds_d2() {
        let f = encode_cmd_0x2b(0, 100, 0x00, STEP_AXIS_X, -999);
        assert_eq!(f.len(), 31);
        assert_eq!(f[0], 0xC5);
        assert_eq!(f[1], 0x02);
        assert_eq!(f[7], 0xC0);
        assert_eq!(f[8], 0x01);
        assert_eq!(f[0x17], 0xD2);
        assert_eq!(f[0x18], 0x00);
        assert_eq!(f[0x19], STEP_AXIS_X);
        assert_eq!(decode_5x7(&f[0x1a..0x1f]), Some(-999));
    }

    #[test]
    fn cmd_0x2c_work_origin_zeros() {
        // Axis Control plane 原点: abs_mode → 0x85, coords 0,0.
        let f = encode_cmd_0x2c(0, 100, true, 0, 0);
        assert_eq!(f.len(), 34);
        assert_eq!(f[0], 0xC5);
        assert_eq!(f[0x17], 0x85);
        assert_eq!(decode_5x7(&f[0x18..0x1d]), Some(0));
        assert_eq!(decode_5x7(&f[0x1d..0x22]), Some(0));
        let rel = encode_cmd_0x2c(0, 100, false, 1000, -500);
        assert_eq!(rel[0x17], 0x84);
        assert_eq!(decode_5x7(&rel[0x18..0x1d]), Some(1000));
        assert_eq!(decode_5x7(&rel[0x1d..0x22]), Some(-500));
    }

    #[test]
    fn cmd_0x2c_abs_nonzero_xy_um() {
        // Move abs / Frame: same 0x85 packing with work-coordinate µm.
        let f = encode_cmd_0x2c(0, 100, true, 100_000, 50_000);
        assert_eq!(f[0x17], 0x85);
        assert_eq!(decode_5x7(&f[0x18..0x1d]), Some(100_000));
        assert_eq!(decode_5x7(&f[0x1d..0x22]), Some(50_000));
        assert_eq!(vendor_mm_to_um(100.0), 100_000);
    }

    #[test]
    fn eth_file_header_last_flag() {
        let h = encode_eth_file_header(500, 1, 500, b"TEST", 500, ETH_COUNTER_START);
        assert_eq!(h.len(), ETH_HEADER_LEN);
        assert_eq!(h[12], 1);
        assert_eq!(&h[21..24], b"OUT");
        assert_eq!(encode_e1_04_d1_00(), [0xE1, 0x04, 0xD1, 0x00]);
        assert_eq!(encode_d1_00(), [0xD1, 0x00]);
        assert_eq!(encode_status_ce(), [0xCE]);
        assert_eq!(encode_e1_00(0), [0xE1, 0x00, 0, 0, 0, 0]);
        assert_eq!(encode_e1_01(1), [0xE1, 0x01, 0, 1]);
        assert_eq!(encode_e1_03(0), [0xE1, 0x03, 0, 0]);
        assert_eq!(encode_e1_08_ce(), [0xE1, 0x08, 0xCE]);
        assert_eq!(encode_e1_09(), [0xE1, 0x09]);
        assert_eq!(encode_e1_0f(0), [0xE1, 0x0F, 0, 0]);
        assert_eq!(encode_d1_71_74(0x71), [0xD1, 0x71]);
        let mut ce = vec![0xCE, 0x02];
        ce.extend_from_slice(&encode_5x7(42));
        assert_eq!(decode_status_ce(&ce), Some((2, 42)));
        assert_eq!(SERIAL_RAW_CHUNK, 0x2800);
        assert_eq!(FILE_CHUNK, 0x400);
    }

    #[test]
    fn cmd9_d5_rel_xy_zero_speeds() {
        let f = encode_cmd9_d5_rel_xy(1000, -300);
        let (mode, fields, speeds) = decode_cmd9_d5(&f).expect("decode");
        assert_eq!(mode, 0);
        assert_eq!(fields[1], 1000);
        assert_eq!(fields[3], -300);
        assert_eq!(fields[4], 200_000);
        assert_eq!(speeds, [0, 0, 0, 0]);
    }
}
