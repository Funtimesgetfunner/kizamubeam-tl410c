//! Machine link without UI: the streaming thread (`stream`), WebSocket transport (`ws`), Ruida over UDP and USB
//! (`ruida_link`) and USB serial ports (`serial_transport`). Shared by the desktop app and KizamuBeam Mobile;
//! the Tauri commands that drive it live in the app (src-tauri/src/machine.rs).

pub mod keep_awake;
pub mod ruida_link;
#[cfg(feature = "serial")]
pub mod serial_transport;
pub mod stream;
pub mod ws;
