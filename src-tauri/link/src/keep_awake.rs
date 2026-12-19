//! Prevents automatic OS sleep/hibernation (and optionally display sleep) while a laser job is
//! running or the controller reports active motion.
//!
//! Opt-in via user settings (`KeepAwakeMode::Off` by default). On Windows this uses
//! `PowerCreateRequest`/`PowerSetRequest`/`PowerClearRequest` from `kernel32` (process-wide,
//! thread-safe, zero extra crates). On macOS it spawns `caffeinate -w <pid>`, and on Linux it
//! uses `systemd-inhibit` on a best-effort basis.

use std::sync::Mutex;

/// User preference for preventing system/display sleep during active laser operation.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum KeepAwakeMode {
    #[default]
    Off,
    /// Prevent automatic system sleep and hibernation; allow the display to turn off.
    System,
    /// Prevent both system sleep/hibernation and display sleep.
    Display,
}

impl KeepAwakeMode {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "off" | "" => Ok(Self::Off),
            "system" => Ok(Self::System),
            "display" => Ok(Self::Display),
            other => Err(format!("Unbekannter Wachhalte-Modus „{other}“")),
        }
    }
}

/// Abstract OS backend so the state machine can be tested without touching host power policy.
pub trait KeepAwakeBackend: Send {
    fn apply(&mut self, mode: KeepAwakeMode);
}

struct State<B: KeepAwakeBackend> {
    mode: KeepAwakeMode,
    conn_id: u64,
    job_active: bool,
    motion_active: bool,
    applied: KeepAwakeMode,
    backend: B,
}

impl<B: KeepAwakeBackend> State<B> {
    fn refresh(&mut self) {
        let want = if self.job_active || self.motion_active {
            self.mode
        } else {
            KeepAwakeMode::Off
        };
        if want != self.applied {
            self.backend.apply(want);
            self.applied = want;
        }
    }
}

/// Thread-safe coordinator between user settings and the active machine streamer.
pub struct KeepAwake<B: KeepAwakeBackend = PlatformBackend> {
    inner: Mutex<State<B>>,
}

impl Default for KeepAwake<PlatformBackend> {
    fn default() -> Self {
        Self::with_backend(PlatformBackend::default())
    }
}

impl<B: KeepAwakeBackend> KeepAwake<B> {
    pub fn with_backend(backend: B) -> Self {
        Self {
            inner: Mutex::new(State {
                mode: KeepAwakeMode::Off,
                conn_id: 0,
                job_active: false,
                motion_active: false,
                applied: KeepAwakeMode::Off,
                backend,
            }),
        }
    }

    /// Update the user-configured mode. Takes effect immediately if a job or motion is active.
    pub fn set_mode(&self, mode: KeepAwakeMode) {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        st.mode = mode;
        st.refresh();
    }

    /// Start a new machine connection generation and clear any stale activity from the previous one.
    pub fn begin_connection(&self) -> u64 {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        st.conn_id = st.conn_id.wrapping_add(1).max(1);
        st.job_active = false;
        st.motion_active = false;
        st.refresh();
        st.conn_id
    }

    /// Mark whether a job is currently active for `conn_id`.
    pub fn set_job_active(&self, conn_id: u64, active: bool) {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if st.conn_id != conn_id {
            return;
        }
        st.job_active = active;
        if !active {
            // A finished/aborted job also clears synthetic motion until a live status report says otherwise.
            st.motion_active = false;
        }
        st.refresh();
    }

    /// Inspect a status/console line from the streamer and update motion state when it is a
    /// `<State|...>` report.
    pub fn on_line(&self, conn_id: u64, line: &str) {
        let Some(moving) = parse_motion_status(line) else {
            return;
        };
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if st.conn_id != conn_id {
            return;
        }
        st.motion_active = moving;
        st.refresh();
    }

    /// Clear activity when `conn_id` closes or its event sink is dropped.
    pub fn end_connection(&self, conn_id: u64) {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if st.conn_id != conn_id {
            return;
        }
        st.job_active = false;
        st.motion_active = false;
        st.refresh();
    }
}

/// Extract whether the controller is actively moving from a GRBL/FluidNC/Ruida/synthetic status
/// line (`<Run|...>`, `<Jog|...>`, `<Home|...>`, `<Idle|...>`, ...).
/// Returns `None` for non-status lines or stateless reports like xTool's `<MPos:...>`.
pub fn parse_motion_status(line: &str) -> Option<bool> {
    let trimmed = line.trim();
    if !trimmed.starts_with('<') || !trimmed.ends_with('>') {
        return None;
    }
    let body = &trimmed[1..trimmed.len() - 1];
    let first = body.split('|').next()?.trim();
    if first.is_empty() {
        return None;
    }
    // xTool stateless position reports: `<MPos:x,y,z>` / `<WPos:x,y,z>`
    if first.starts_with("MPos:") || first.starts_with("WPos:") {
        return None;
    }
    let state = first.split(':').next()?.trim().to_ascii_lowercase();
    match state.as_str() {
        "run" | "jog" | "home" => Some(true),
        "idle" | "alarm" | "door" | "check" | "sleep" | "hold" => Some(false),
        _ => None,
    }
}

// ---------- Platform backend ----------

#[cfg(target_os = "windows")]
mod platform {
    use super::{KeepAwakeBackend, KeepAwakeMode};
    use std::ffi::c_void;

    const POWER_REQUEST_CONTEXT_VERSION: u32 = 0;
    const POWER_REQUEST_CONTEXT_SIMPLE_STRING: u32 = 1;
    const POWER_REQUEST_DISPLAY_REQUIRED: u32 = 0;
    const POWER_REQUEST_SYSTEM_REQUIRED: u32 = 1;

    #[repr(C)]
    struct ReasonContext {
        version: u32,
        flags: u32,
        simple_reason_string: *const u16,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn PowerCreateRequest(context: *const ReasonContext) -> *mut c_void;
        fn PowerSetRequest(power_request: *mut c_void, request_type: u32) -> i32;
        fn PowerClearRequest(power_request: *mut c_void, request_type: u32) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    #[derive(Default)]
    pub struct PlatformBackend {
        handle: Option<usize>,
        system_held: bool,
        display_held: bool,
    }

    impl PlatformBackend {
        fn ensure_handle(&mut self) -> Option<*mut c_void> {
            if let Some(h) = self.handle {
                return Some(h as *mut c_void);
            }
            let reason: Vec<u16> = "KizamuBeam: Laser job running"
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
            let ctx = ReasonContext {
                version: POWER_REQUEST_CONTEXT_VERSION,
                flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
                simple_reason_string: reason.as_ptr(),
            };
            // SAFETY: `ctx` and `reason` live for the duration of `PowerCreateRequest`, which
            // copies the reason string into the kernel power request object.
            let handle = unsafe { PowerCreateRequest(&ctx) };
            let invalid = handle.is_null() || handle == (-1isize as *mut c_void);
            if invalid {
                return None;
            }
            self.handle = Some(handle as usize);
            Some(handle)
        }
    }

    impl KeepAwakeBackend for PlatformBackend {
        fn apply(&mut self, mode: KeepAwakeMode) {
            let want_system = matches!(mode, KeepAwakeMode::System | KeepAwakeMode::Display);
            let want_display = matches!(mode, KeepAwakeMode::Display);

            if !want_system && !want_display && self.handle.is_none() {
                return;
            }
            let Some(handle) = self.ensure_handle() else {
                return;
            };

            if want_system && !self.system_held {
                // SAFETY: `handle` is a valid PowerRequest handle owned by `self`.
                if unsafe { PowerSetRequest(handle, POWER_REQUEST_SYSTEM_REQUIRED) } != 0 {
                    self.system_held = true;
                }
            } else if !want_system && self.system_held {
                if unsafe { PowerClearRequest(handle, POWER_REQUEST_SYSTEM_REQUIRED) } != 0 {
                    self.system_held = false;
                }
            }

            if want_display && !self.display_held {
                if unsafe { PowerSetRequest(handle, POWER_REQUEST_DISPLAY_REQUIRED) } != 0 {
                    self.display_held = true;
                }
            } else if !want_display && self.display_held {
                if unsafe { PowerClearRequest(handle, POWER_REQUEST_DISPLAY_REQUIRED) } != 0 {
                    self.display_held = false;
                }
            }
        }
    }

    impl Drop for PlatformBackend {
        fn drop(&mut self) {
            self.apply(KeepAwakeMode::Off);
            if let Some(h) = self.handle.take() {
                // SAFETY: `h` was returned by `PowerCreateRequest` and has not been closed yet.
                unsafe {
                    CloseHandle(h as *mut c_void);
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{KeepAwakeBackend, KeepAwakeMode};
    use std::process::{Child, Command, Stdio};

    #[derive(Default)]
    pub struct PlatformBackend {
        child: Option<Child>,
    }

    impl PlatformBackend {
        fn stop(&mut self) {
            if let Some(mut child) = self.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    impl KeepAwakeBackend for PlatformBackend {
        fn apply(&mut self, mode: KeepAwakeMode) {
            self.stop();
            let pid = std::process::id().to_string();
            let args: &[&str] = match mode {
                KeepAwakeMode::Off => return,
                KeepAwakeMode::System => &["-i", "-w", &pid],
                KeepAwakeMode::Display => &["-d", "-i", "-w", &pid],
            };
            self.child = Command::new("caffeinate")
                .args(args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .ok();
        }
    }

    impl Drop for PlatformBackend {
        fn drop(&mut self) {
            self.stop();
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::{KeepAwakeBackend, KeepAwakeMode};
    use std::process::{Child, Command, Stdio};

    #[derive(Default)]
    pub struct PlatformBackend {
        child: Option<Child>,
    }

    impl PlatformBackend {
        fn stop(&mut self) {
            if let Some(mut child) = self.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    impl KeepAwakeBackend for PlatformBackend {
        fn apply(&mut self, mode: KeepAwakeMode) {
            self.stop();
            if mode == KeepAwakeMode::Off {
                return;
            }
            self.child = Command::new("systemd-inhibit")
                .args([
                    "--what=idle",
                    "--who=KizamuBeam",
                    "--why=Laser job running",
                    "--mode=block",
                    "sh",
                    "-c",
                    "while true; do sleep 3600; done",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .ok();
        }
    }

    impl Drop for PlatformBackend {
        fn drop(&mut self) {
            self.stop();
        }
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
mod platform {
    use super::{KeepAwakeBackend, KeepAwakeMode};

    #[derive(Default)]
    pub struct PlatformBackend;

    impl KeepAwakeBackend for PlatformBackend {
        fn apply(&mut self, _mode: KeepAwakeMode) {}
    }
}

pub use platform::PlatformBackend;

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    struct MockBackend {
        log: Arc<Mutex<Vec<KeepAwakeMode>>>,
    }

    impl KeepAwakeBackend for MockBackend {
        fn apply(&mut self, mode: KeepAwakeMode) {
            self.log.lock().unwrap().push(mode);
        }
    }

    #[test]
    fn parse_mode_values() {
        assert_eq!(KeepAwakeMode::parse("off").unwrap(), KeepAwakeMode::Off);
        assert_eq!(KeepAwakeMode::parse("").unwrap(), KeepAwakeMode::Off);
        assert_eq!(KeepAwakeMode::parse("system").unwrap(), KeepAwakeMode::System);
        assert_eq!(KeepAwakeMode::parse("DISPLAY").unwrap(), KeepAwakeMode::Display);
        assert!(KeepAwakeMode::parse("invalid").is_err());
    }

    #[test]
    fn parse_motion_status_lines() {
        assert_eq!(parse_motion_status("<Run|MPos:0,0,0>"), Some(true));
        assert_eq!(parse_motion_status("<Jog|MPos:10,5,0>"), Some(true));
        assert_eq!(parse_motion_status("<Home|MPos:0,0,0>"), Some(true));
        assert_eq!(parse_motion_status("<Run>"), Some(true));
        assert_eq!(parse_motion_status("<Idle|MPos:0,0,0>"), Some(false));
        assert_eq!(parse_motion_status("<Hold:0|MPos:0,0,0>"), Some(false));
        assert_eq!(parse_motion_status("<Alarm|MPos:0,0,0>"), Some(false));
        assert_eq!(parse_motion_status("<MPos:10.0,20.0,0.0>"), None);
        assert_eq!(parse_motion_status("ok"), None);
        assert_eq!(parse_motion_status("[MSG:Reset]"), None);
    }

    #[test]
    fn stays_off_by_default_even_during_job_and_motion() {
        let mock = MockBackend::default();
        let ka = KeepAwake::with_backend(mock.clone());
        let conn = ka.begin_connection();
        ka.set_job_active(conn, true);
        ka.on_line(conn, "<Run|MPos:1,2,0>");
        ka.set_job_active(conn, false);
        ka.end_connection(conn);
        assert!(mock.log.lock().unwrap().is_empty());
    }

    #[test]
    fn activates_on_job_and_releases_on_done_or_disconnect() {
        let mock = MockBackend::default();
        let ka = KeepAwake::with_backend(mock.clone());
        ka.set_mode(KeepAwakeMode::System);

        // Idle connection should not hold wake lock
        let conn = ka.begin_connection();
        ka.on_line(conn, "<Idle|MPos:0,0,0>");
        assert!(mock.log.lock().unwrap().is_empty());

        // Job starts -> System
        ka.set_job_active(conn, true);
        // Paused job (<Hold>) keeps wake lock active so COM doesn't drop mid-pause
        ka.on_line(conn, "<Hold:0|MPos:0,0,0>");
        // Job finishes -> Off
        ka.set_job_active(conn, false);

        // Jogging outside a job -> System, then Idle -> Off
        ka.on_line(conn, "<Jog|MPos:5,0,0>");
        ka.on_line(conn, "<Idle|MPos:5,0,0>");

        // Disconnecting mid-job releases wake lock
        ka.set_job_active(conn, true);
        ka.end_connection(conn);

        assert_eq!(
            *mock.log.lock().unwrap(),
            vec![
                KeepAwakeMode::System,
                KeepAwakeMode::Off,
                KeepAwakeMode::System,
                KeepAwakeMode::Off,
                KeepAwakeMode::System,
                KeepAwakeMode::Off,
            ]
        );
    }

    #[test]
    fn mode_change_mid_job_applies_immediately() {
        let mock = MockBackend::default();
        let ka = KeepAwake::with_backend(mock.clone());
        let conn = ka.begin_connection();
        ka.set_job_active(conn, true);
        assert!(mock.log.lock().unwrap().is_empty());

        ka.set_mode(KeepAwakeMode::System);
        ka.set_mode(KeepAwakeMode::Display);
        ka.set_mode(KeepAwakeMode::Off);
        assert_eq!(
            *mock.log.lock().unwrap(),
            vec![KeepAwakeMode::System, KeepAwakeMode::Display, KeepAwakeMode::Off]
        );
    }

    #[test]
    fn stale_connection_cannot_clear_newer_connection() {
        let mock = MockBackend::default();
        let ka = KeepAwake::with_backend(mock.clone());
        ka.set_mode(KeepAwakeMode::Display);

        let old_conn = ka.begin_connection();
        let new_conn = ka.begin_connection();
        ka.set_job_active(new_conn, true);
        // Late cleanup from old connection must be ignored
        ka.end_connection(old_conn);
        ka.on_line(old_conn, "<Idle|MPos:0,0,0>");
        assert_eq!(*mock.log.lock().unwrap(), vec![KeepAwakeMode::Display]);

        ka.end_connection(new_conn);
        assert_eq!(*mock.log.lock().unwrap(), vec![KeepAwakeMode::Display, KeepAwakeMode::Off]);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_power_request_smoke_test() {
        let mut backend = PlatformBackend::default();
        backend.apply(KeepAwakeMode::System);
        backend.apply(KeepAwakeMode::Display);
        backend.apply(KeepAwakeMode::Off);
        drop(backend);
    }
}
