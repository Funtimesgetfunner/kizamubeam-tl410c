//! Serielle Leseabfragen kurz halten, ohne denselben kurzen Schreibtimeout zu verwenden.
use std::time::Duration;

pub const READ_TIMEOUT_MS: u64 = 10;
pub const WRITE_ATTEMPT_MS: u64 = 50;

/// Fixed name of the KizamuBeam Virtual Machine's virtual serial port (a link to a pseudo terminal)
#[cfg(unix)]
pub const VM_PORT: &str = "/tmp/kizamubeam-vm.serial";

/// The virtual serial port of a running KizamuBeam Virtual Machine, if there is one
#[cfg(unix)]
pub fn vm_port() -> Option<String> {
    // the link points to /dev/pts/N or /dev/ttysNNN; a stale link of a VM that was closed fails here
    std::fs::metadata(VM_PORT).ok().map(|_| VM_PORT.to_string())
}

#[cfg(not(unix))]
pub fn vm_port() -> Option<String> {
    None
}

/// macOS cannot set a baud rate on a pseudo terminal (the ioctl fails with ENOTTY), so the
/// virtual machine's port is opened without one
#[cfg(target_os = "macos")]
fn pty_baud(name: &str, baud: u32) -> u32 {
    let is_pty = std::fs::canonicalize(name)
        .is_ok_and(|p| p.to_string_lossy().starts_with("/dev/ttys"));
    if is_pty {
        0
    } else {
        baud
    }
}

#[cfg(not(target_os = "macos"))]
fn pty_baud(_name: &str, baud: u32) -> u32 {
    baud
}

pub fn open(name: &str, baud: u32, dtr: Option<bool>) -> Result<Box<dyn serialport::SerialPort>, String> {
    let builder = serialport::new(name, pty_baud(name, baud)).timeout(Duration::from_millis(READ_TIMEOUT_MS));
    #[cfg(windows)]
    let mut port = {
        use std::os::windows::io::AsRawHandle;
        let port = builder.open_native().map_err(|e| e.to_string())?;
        windows_timeouts(port.as_raw_handle())?;
        Box::new(port) as Box<dyn serialport::SerialPort>
    };
    #[cfg(not(windows))]
    let mut port = {
        // POSIX behält den kurzen Timeout; der Streamer begrenzt serielle
        // Schreibwiederholungen insgesamt auf zwei Sekunden.
        builder.open().map_err(|e| e.to_string())?
    };
    // None = unverändert (heutiges Verhalten); Some setzt DTR explizit (z. B. für GRBL-Boards mit Auto-Reset).
    if let Some(level) = dtr {
        port.write_data_terminal_ready(level).map_err(|e| e.to_string())?;
    }
    Ok(port)
}

#[cfg(windows)]
fn windows_timeouts(handle: std::os::windows::io::RawHandle) -> Result<(), String> {
    use std::ffi::c_void;
    #[repr(C)]
    #[derive(Default)]
    struct CommTimeouts {
        read_interval: u32,
        read_multiplier: u32,
        read_constant: u32,
        write_multiplier: u32,
        write_constant: u32,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCommTimeouts(handle: *mut c_void, timeouts: *mut CommTimeouts) -> i32;
        fn SetCommTimeouts(handle: *mut c_void, timeouts: *const CommTimeouts) -> i32;
    }
    let mut timeouts = CommTimeouts::default();
    // SAFETY: COMPort owns a live Windows handle; the repr(C) structure matches
    // the five DWORD fields of COMMTIMEOUTS. Neither API retains this pointer.
    if unsafe { GetCommTimeouts(handle, &mut timeouts) } == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    timeouts.write_multiplier = 0;
    timeouts.write_constant = WRITE_ATTEMPT_MS as u32;
    // Preserve the serialport library's read-interval/multiplier convention.
    if unsafe { SetCommTimeouts(handle, &timeouts) } == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(())
}
