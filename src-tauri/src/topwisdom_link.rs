//! TopWisdom TL-410C serial link for KizamuBeam (connect / position / axes / clamped step).
//!
//! UI steps are clamped to ±5000 µm. D2 axis `0x03` is rejected. Y D2 is not
//! invented. Uses [`kizamubeam_core::topwisdom_session`] over the shared serial
//! transport helper.

use kizamubeam_core::topwisdom_session::{Session, TopWisdomTransport};
use kizamubeam_core::topwisdom_virtual::{VirtualTl410, VIRTUAL_TL410C_PORT};
use kizamubeam_core::topwisdom_wire::{Cmd9D5, STEP_AXIS_UNSAFE, XOR_KEY_DEFAULT};
use serde::Serialize;
use std::io::{Read, Write};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::State;

const BAUD: u32 = 19200;
/// UI safety cap on a single step/cmd6/cmd7 axis argument (5 mm).
const MAX_STEP_UM: i64 = 5000;

pub struct TopWisdomState {
    session: Mutex<Option<Session<LinkIo>>>,
}

impl Default for TopWisdomState {
    fn default() -> Self {
        Self {
            session: Mutex::new(None),
        }
    }
}

struct SerialIo {
    port: Box<dyn serialport::SerialPort>,
}

enum LinkIo {
    Serial(SerialIo),
    Virtual(VirtualTl410),
}

impl TopWisdomTransport for LinkIo {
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

#[derive(Serialize)]
pub struct TopWisdomConnectResult {
    pub version: Vec<String>,
    pub param_0x26: i64,
    pub param_0x36: i64,
}

#[derive(Serialize)]
pub struct TopWisdomPosition {
    pub x_mm: f64,
    pub y_mm: f64,
    pub x_um: i64,
    pub y_um: i64,
}

#[derive(Serialize)]
pub struct TopWisdomAxes {
    pub x_mm: f64,
    pub y_mm: f64,
    pub c_mm: f64,
    pub d_mm: f64,
    pub e_mm: f64,
}

/// Open COM port, run Connect handshake, keep session.
#[tauri::command]
pub async fn topwisdom_connect(
    state: State<'_, TopWisdomState>,
    port: String,
) -> Result<TopWisdomConnectResult, String> {
    let name = port.trim();
    if name.is_empty() {
        return Err("No serial port".into());
    }
    // Drop any prior session first so the port can reopen.
    {
        let mut slot = state.session.lock().map_err(|e| e.to_string())?;
        if let Some(mut old) = slot.take() {
            let _ = old.disconnect();
        }
    }

    let io = if name == VIRTUAL_TL410C_PORT {
        LinkIo::Virtual(VirtualTl410::new())
    } else {
        let port = kizamubeam_link::serial_transport::open(name, BAUD, Some(true))?;
        // AutoLaser also asserts RTS.
        let mut port = port;
        let _ = port.write_request_to_send(true);
        LinkIo::Serial(SerialIo { port })
    };
    let mut sess = Session::new(io)
        .with_xor_key(XOR_KEY_DEFAULT)
        .with_timeouts(Duration::from_millis(40), Duration::from_millis(800));
    let info = sess.connect()?;
    let result = TopWisdomConnectResult {
        version: info.version_fields.clone(),
        param_0x26: info.param_0x26,
        param_0x36: info.param_0x36,
    };
    *state.session.lock().map_err(|e| e.to_string())? = Some(sess);
    Ok(result)
}

#[tauri::command]
pub async fn topwisdom_position(
    state: State<'_, TopWisdomState>,
) -> Result<TopWisdomPosition, String> {
    let mut slot = state.session.lock().map_err(|e| e.to_string())?;
    let sess = slot.as_mut().ok_or("Not connected")?;
    let p = sess.read_position()?;
    Ok(TopWisdomPosition {
        x_mm: p.x as f64 / 1000.0,
        y_mm: p.y as f64 / 1000.0,
        x_um: p.x,
        y_um: p.y,
    })
}

#[tauri::command]
pub async fn topwisdom_axes(state: State<'_, TopWisdomState>) -> Result<TopWisdomAxes, String> {
    let mut slot = state.session.lock().map_err(|e| e.to_string())?;
    let sess = slot.as_mut().ok_or("Not connected")?;
    let a = sess.poll_axes()?;
    Ok(TopWisdomAxes {
        x_mm: a.a as f64 / 1000.0,
        y_mm: a.b as f64 / 1000.0,
        c_mm: a.c as f64 / 1000.0,
        d_mm: a.d as f64 / 1000.0,
        e_mm: a.e as f64 / 1000.0,
    })
}

#[tauri::command]
pub async fn topwisdom_disconnect(state: State<'_, TopWisdomState>) -> Result<(), String> {
    let mut slot = state.session.lock().map_err(|e| e.to_string())?;
    if let Some(mut sess) = slot.take() {
        sess.disconnect()?;
    }
    Ok(())
}

fn clamp_delta_um(delta_um: i64) -> i64 {
    delta_um.clamp(-MAX_STEP_UM, MAX_STEP_UM)
}

fn hex_preview(b: &[u8]) -> String {
    b.iter()
        .take(24)
        .map(|x| format!("{x:02x}"))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Clamped X step via captured D2 axis byte (`Session::step_x_um`).
#[tauri::command]
pub async fn topwisdom_step_x(
    state: State<'_, TopWisdomState>,
    delta_um: i64,
) -> Result<i64, String> {
    let delta = clamp_delta_um(delta_um);
    let mut slot = state.session.lock().map_err(|e| e.to_string())?;
    let sess = slot.as_mut().ok_or("Not connected")?;
    sess.step_x_um(delta)?;
    Ok(delta)
}

/// Clamped Y step (`param0=0x01`, axis `0x01`). Near home, soft-limits may no-op.
#[tauri::command]
pub async fn topwisdom_step_y(
    state: State<'_, TopWisdomState>,
    delta_um: i64,
) -> Result<i64, String> {
    let delta = clamp_delta_um(delta_um);
    let mut slot = state.session.lock().map_err(|e| e.to_string())?;
    let sess = slot.as_mut().ok_or("Not connected")?;
    sess.step_y_um(delta)?;
    Ok(delta)
}

/// Thin Axis Control step wrapper. Same ±5000 µm clamp; axis `0x03` is rejected.
#[tauri::command]
pub async fn topwisdom_step(
    state: State<'_, TopWisdomState>,
    param0: u8,
    axis: u8,
    delta_um: i64,
) -> Result<i64, String> {
    if axis == STEP_AXIS_UNSAFE {
        return Err("axis 0x03 is unsafe (large unexpected X travel); not exposed".into());
    }
    let delta = clamp_delta_um(delta_um);
    let mut slot = state.session.lock().map_err(|e| e.to_string())?;
    let sess = slot.as_mut().ok_or("Not connected")?;
    sess.axis_step_ex(param0, axis, delta)?;
    Ok(delta)
}

/// Cmd 6 probe (`D3 00` + two 35-bit fields). Magnitudes clamped; hex RX preview.
#[tauri::command]
pub async fn topwisdom_cmd6(
    state: State<'_, TopWisdomState>,
    x_um: i64,
    y_um: i64,
) -> Result<String, String> {
    let x = clamp_delta_um(x_um);
    let y = clamp_delta_um(y_um);
    let mut slot = state.session.lock().map_err(|e| e.to_string())?;
    let sess = slot.as_mut().ok_or("Not connected")?;
    let rx = sess.cmd6_xy(x, y)?;
    Ok(hex_preview(&rx))
}

/// Cmd 7 packed-jog probe. Magnitudes clamped; hex RX preview.
#[tauri::command]
pub async fn topwisdom_cmd7(
    state: State<'_, TopWisdomState>,
    x: i32,
    y: i32,
) -> Result<String, String> {
    let x = clamp_delta_um(x as i64) as i32;
    let y = clamp_delta_um(y as i64) as i32;
    let mut slot = state.session.lock().map_err(|e| e.to_string())?;
    let sess = slot.as_mut().ok_or("Not connected")?;
    let rx = sess.cmd7_xy(x, y)?;
    Ok(hex_preview(&rx))
}

/// Offline path `.out` (N layers). No serial I/O — Save / panel USB. Not Start.
#[tauri::command]
pub fn topwisdom_build_out(lines: Vec<String>, filename: Option<String>) -> Result<Vec<u8>, String> {
    let name = filename.as_deref().unwrap_or("KIZAMU");
    kizamubeam_core::topwisdom_body::build_out_from_gcode_lines(&lines, name)
}

/// Inspect on-disk `.out`: filename + extent width/height mm (import / tooling).
#[tauri::command]
pub fn topwisdom_inspect_out(data: Vec<u8>) -> Result<(String, f64, f64), String> {
    kizamubeam_core::topwisdom_body::inspect_out_file(&data)
}

/// Cmd 9 / `D5` frame. Speeds default to capture-like 2000/3000 if `speeds` empty/short.
/// Live RE: can move X; Y path still unknown — use with care.
#[tauri::command]
pub async fn topwisdom_d5(
    state: State<'_, TopWisdomState>,
    mode: u8,
    fields: [i32; 5],
    speeds: Option<[i32; 4]>,
) -> Result<String, String> {
    let speeds = speeds.unwrap_or([2000, 3000, 2000, 3000]);
    let mut slot = state.session.lock().map_err(|e| e.to_string())?;
    let sess = slot.as_mut().ok_or("Not connected")?;
    let rx = sess.cmd9_d5(&Cmd9D5 {
        mode,
        fields,
        speeds,
    })?;
    Ok(hex_preview(&rx))
}
