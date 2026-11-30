//! Lightweight XInput gamepad watcher for DIY-Cat.
//!
//! Polls `xinput1_4.dll` (falling back to `xinput9_1_0.dll` / `xinput1_3.dll`) once the system
//! reports a connected controller, and emits a `kuro-gamepad` event with normalized stick axes,
//! triggers and a button bitmask. This covers Xbox controllers and any controller exposed through
//! Steam Input / DS4Windows as a virtual Xbox pad. The frontend maps these to virtual key/mouse
//! input so the pet reacts on both the 2D and 3D engines without engine-internal changes.
//!
//! Non-Windows builds compile to a no-op so the same module name is always available.

#[cfg(windows)]
pub fn start_gamepad_watcher(app: tauri::AppHandle, paused: std::sync::Arc<std::sync::atomic::AtomicBool>) {
    win_impl::start(app, paused);
}

#[cfg(not(windows))]
pub fn start_gamepad_watcher(_app: tauri::AppHandle, _paused: std::sync::Arc<std::sync::atomic::AtomicBool>) {}

/// Normalizes an XInput thumbstick axis (i16, range -32768..32767) with a deadzone.
pub fn normalize_stick_axis(raw: i16, deadzone: f32) -> f32 {
    let v = (raw as f32) / 32767.0;
    if v.abs() < deadzone {
        0.0
    } else {
        let sign = if v < 0.0 { -1.0 } else { 1.0 };
        sign * ((v.abs() - deadzone) / (1.0 - deadzone)).clamp(0.0, 1.0)
    }
}

/// Normalizes an XInput trigger (0..255) to 0.0..1.0.
pub fn normalize_trigger(raw: u8) -> f32 {
    (raw as f32) / 255.0
}

#[cfg(windows)]
mod win_impl {
    use super::{normalize_stick_axis, normalize_trigger};
    use serde::Serialize;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Duration;
    use tauri::{AppHandle, Emitter};

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    struct XInputGamepad {
        buttons: u16,
        left_trigger: u8,
        right_trigger: u8,
        thumb_lx: i16,
        thumb_ly: i16,
        thumb_rx: i16,
        thumb_ry: i16,
    }

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    struct XInputState {
        packet_number: u32,
        gamepad: XInputGamepad,
    }

    type XInputGetStateFn = unsafe extern "system" fn(u32, *mut XInputState) -> u32;

    /// Bit layout mirrors `src/gamepadTypes.ts` GAMEPAD_BTN.
    const BTN_DPAD_UP: u16 = 1 << 0; // XINPUT_GAMEPAD_DPAD_UP
    const BTN_DPAD_DOWN: u16 = 1 << 1;
    const BTN_DPAD_LEFT: u16 = 1 << 2;
    const BTN_DPAD_RIGHT: u16 = 1 << 3;
    const BTN_START: u16 = 1 << 4;
    const BTN_BACK: u16 = 1 << 5;
    const BTN_LB: u16 = 1 << 8;
    const BTN_RB: u16 = 1 << 9;
    const BTN_A: u16 = 1 << 12;
    const BTN_B: u16 = 1 << 13;
    const BTN_X: u16 = 1 << 14;
    const BTN_Y: u16 = 1 << 15;

    #[derive(Serialize, Clone)]
    #[serde(rename_all = "camelCase")]
    struct GamepadState {
        active: bool,
        lx: f32,
        ly: f32,
        rx: f32,
        ry: f32,
        lt: f32,
        rt: f32,
        buttons: u16,
    }

    fn load_get_state() -> Option<XInputGetStateFn> {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
        for dll in ["xinput1_4.dll", "xinput9_1_0.dll", "xinput1_3.dll"] {
            let wide: Vec<u16> = std::ffi::OsStr::new(dll)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            unsafe {
                let handle = LoadLibraryW(wide.as_ptr());
                if handle.is_null() {
                    continue;
                }
                let proc = GetProcAddress(handle, b"XInputGetState\0".as_ptr());
                if let Some(f) = proc {
                    return Some(std::mem::transmute::<_, XInputGetStateFn>(f));
                }
            }
        }
        None
    }

    /// Remaps raw XInput button bits to the frontend GAMEPAD_BTN layout.
    fn remap_buttons(raw: u16) -> u16 {
        // XINPUT_GAMEPAD_* uses a different bit layout than our frontend mask.
        const X_UP: u16 = 0x0001;
        const X_DOWN: u16 = 0x0002;
        const X_LEFT: u16 = 0x0004;
        const X_RIGHT: u16 = 0x0008;
        const X_START: u16 = 0x0010;
        const X_BACK: u16 = 0x0020;
        const X_LB: u16 = 0x0100;
        const X_RB: u16 = 0x0200;
        const X_A: u16 = 0x1000;
        const X_B: u16 = 0x2000;
        const X_X: u16 = 0x4000;
        const X_Y: u16 = 0x8000;
        let mut out = 0u16;
        if raw & X_UP != 0 { out |= BTN_DPAD_UP; }
        if raw & X_DOWN != 0 { out |= BTN_DPAD_DOWN; }
        if raw & X_LEFT != 0 { out |= BTN_DPAD_LEFT; }
        if raw & X_RIGHT != 0 { out |= BTN_DPAD_RIGHT; }
        if raw & X_START != 0 { out |= BTN_START; }
        if raw & X_BACK != 0 { out |= BTN_BACK; }
        if raw & X_LB != 0 { out |= BTN_LB; }
        if raw & X_RB != 0 { out |= BTN_RB; }
        if raw & X_A != 0 { out |= BTN_A; }
        if raw & X_B != 0 { out |= BTN_B; }
        if raw & X_X != 0 { out |= BTN_X; }
        if raw & X_Y != 0 { out |= BTN_Y; }
        out
    }

    pub(super) fn start(app: AppHandle, paused: Arc<AtomicBool>) {
        std::thread::spawn(move || {
            let Some(get_state) = load_get_state() else {
                return; // No XInput runtime available; silently stay off.
            };
            let mut last_emit = String::new();
            loop {
                std::thread::sleep(Duration::from_millis(33)); // ~30 Hz
                if paused.load(Ordering::Relaxed) {
                    continue;
                }
                let mut connected = false;
                let mut state = XInputState::default();
                for pad in 0..4u32 {
                    let rc = unsafe { get_state(pad, &mut state) };
                    if rc == 0 {
                        connected = true;
                        break;
                    }
                }
                if !connected {
                    if last_emit != "inactive" {
                        last_emit = "inactive".to_string();
                        let _ = app.emit("kuro-gamepad", GamepadState {
                            active: false, lx: 0.0, ly: 0.0, rx: 0.0, ry: 0.0, lt: 0.0, rt: 0.0, buttons: 0,
                        });
                    }
                    continue;
                }
                let gp = state.gamepad;
                let payload = GamepadState {
                    active: true,
                    lx: normalize_stick_axis(gp.thumb_lx, 0.18),
                    ly: normalize_stick_axis(gp.thumb_ly, 0.18),
                    rx: normalize_stick_axis(gp.thumb_rx, 0.18),
                    ry: normalize_stick_axis(gp.thumb_ry, 0.18),
                    lt: normalize_trigger(gp.left_trigger),
                    rt: normalize_trigger(gp.right_trigger),
                    buttons: remap_buttons(gp.buttons),
                };
                // Throttle: only emit when something meaningful changed.
                let key = format!(
                    "{}|{:.2}|{:.2}|{:.2}|{:.2}|{:.2}|{:.2}|{}",
                    payload.active, payload.lx, payload.ly, payload.rx, payload.ry,
                    payload.lt, payload.rt, payload.buttons
                );
                if key != last_emit {
                    last_emit = key;
                    let _ = app.emit("kuro-gamepad", payload);
                }
            }
        });
    }
}
