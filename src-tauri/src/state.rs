use crate::types::{AppInfo, IntRect, SystemCommand};
use std::collections::HashMap;
use std::sync::mpsc::Sender;
use std::sync::{
    atomic::{AtomicBool, AtomicI32, AtomicI64, AtomicIsize, AtomicU32},
    Mutex, OnceLock,
};
use tauri::{AppHandle, PhysicalPosition, PhysicalSize};

pub static COMMAND_SENDER: OnceLock<Sender<SystemCommand>> = OnceLock::new();
pub static MAIN_APPBAR_REGISTERED: AtomicBool = AtomicBool::new(false);
pub static DOCK_APPBAR_REGISTERED: AtomicBool = AtomicBool::new(false);
pub static CURRENT_DOCK_OVERLAP: AtomicI32 = AtomicI32::new(-1);
pub static CURRENT_NOTCH_OVERLAP: AtomicI32 = AtomicI32::new(-1);
pub static NATIVE_TASKBAR_HIDDEN: AtomicBool = AtomicBool::new(false);
/// A scoped native tray operation temporarily exposes Explorer's UI to UIA.
pub static TRAY_INTERACTION_ACTIVE: AtomicBool = AtomicBool::new(false);
/// Set first on every quit/restart path. While windows and webviews are torn
/// down, Tauri's window table is mutably borrowed; a window call arriving then
/// (from the mouse hook or a background loop) panics with "RefCell already
/// mutably borrowed", so those callers stand down once this is set.
pub static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

pub static DOCK_RECT: Mutex<Option<IntRect>> = Mutex::new(None);
/// Expanded bar geometry, independent of the animated hit area and previews.
pub static DOCK_OVERLAP_RECT: Mutex<Option<IntRect>> = Mutex::new(None);
pub static NOTCH_RECT: Mutex<Option<IntRect>> = Mutex::new(None);
pub static DOCK_IS_HOVERED: AtomicBool = AtomicBool::new(false);
/// True while an external OS drag (OLE `DoDragDrop`) is over the dock window.
/// Keeps Smart/Peek docks revealed and prevents click-through flicker across previews.
pub static DOCK_DRAG_ACTIVE: AtomicBool = AtomicBool::new(false);
/// Bounds (CSS px, bridged down to the dock bar) of an open window preview tooltip
/// while an external drag is active, so dragging up onto a preview stays interactive.
pub static DOCK_DRAG_PREVIEW_RECT: Mutex<Option<IntRect>> = Mutex::new(None);
pub static NOTCH_IS_HOVERED: AtomicBool = AtomicBool::new(false);
/// Frontend-reported whether the notch is actually on screen. While false in
/// smart/peek mode the notch must stay click-through even over its footprint.
pub static NOTCH_IS_VISIBLE: AtomicBool = AtomicBool::new(true);
pub static MENU_IS_OPEN: AtomicBool = AtomicBool::new(false);
/// A dock popup deliberately dismissed Start. Keep only this interaction usable
/// if dismissing the shell reveals a fullscreen app underneath it.
pub static DOCK_SHELL_INTERACTION: AtomicBool = AtomicBool::new(false);
/// Start may dismiss itself on right-button down before the webview opens its menu.
pub static DOCK_START_PRESS_MS: AtomicI64 = AtomicI64::new(0);
// The dock window's handle, for the mouse hook to tell whether a press lands
// on the dock (which closes its own menus) or outside it.
pub static DOCK_HWND: AtomicIsize = AtomicIsize::new(0);
/// Foreground window before the Add App popup activated the dock, restored
/// when the popup closes without another app taking focus.
pub static DOCK_PREVIOUS_FOREGROUND: AtomicIsize = AtomicIsize::new(0);
/// True while the Add App popup needs the dock to stay activatable so its
/// text field receives keyboard input.
pub static DOCK_KEYBOARD_FOCUS: AtomicBool = AtomicBool::new(false);
pub static MENU_RECT: Mutex<Option<IntRect>> = Mutex::new(None);
pub static ICON_CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

/// WebView2 device pixel ratios reported by each window. They include Windows
/// text scaling, unlike `Window::scale_factor`, so CSS-pixel rectangles must be
/// converted to physical pixels with these ratios.
static WEBVIEW_SCALES: OnceLock<Mutex<HashMap<String, f64>>> = OnceLock::new();

pub fn store_webview_scale(label: &str, scale: Option<f64>) {
    let Some(scale) = scale.filter(|s| s.is_finite() && *s > 0.0) else {
        return;
    };
    if let Ok(mut scales) = WEBVIEW_SCALES
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
    {
        scales.insert(label.to_string(), scale.clamp(0.5, 4.0));
    }
}

/// The ratio reported by `label`, or `fallback` before the window reports one.
pub fn webview_scale(label: &str, fallback: f64) -> f64 {
    WEBVIEW_SCALES
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .ok()
        .and_then(|scales| scales.get(label).copied())
        .unwrap_or(fallback)
}

pub static INSTALLED_APPS_CACHE: OnceLock<Mutex<Vec<AppInfo>>> = OnceLock::new();
pub static IS_SCANNING: AtomicBool = AtomicBool::new(false);

pub static BRIGHTNESS_SENDER: OnceLock<Sender<u32>> = OnceLock::new();
pub static CURRENT_BRIGHTNESS: AtomicU32 = AtomicU32::new(50);
pub static CURRENT_VOLUME: AtomicU32 = AtomicU32::new(50);
pub static LAST_BRIGHTNESS_CHANGE: AtomicI64 = AtomicI64::new(0);
/// Suppresses waking/showing the left volume overlay until this timestamp (Unix ms)
/// when volume is adjusted directly from the notch UI.
pub static SUPPRESS_VOLUME_OVERLAY_UNTIL_MS: AtomicI64 = AtomicI64::new(0);
pub static ANY_MEDIA_PLAYING: AtomicBool = AtomicBool::new(false);
// Whether the Start menu was open when the left button last went down,
// recorded by the mouse hook before Start can react to the press.
pub static START_OPEN_AT_PRESS: AtomicBool = AtomicBool::new(false);
pub static OVERLAY_IN_SPLASH: AtomicBool = AtomicBool::new(false);
pub static ONBOARDING_ACTIVE: AtomicBool = AtomicBool::new(false);
pub static CURRENT_FOREGROUND_FULLSCREEN: AtomicBool = AtomicBool::new(false);
pub static CURRENT_FOREGROUND_MAXIMIZED: AtomicBool = AtomicBool::new(false);

pub static SINGLE_INSTANCE_MUTEX_HANDLE: OnceLock<isize> = OnceLock::new();
pub static SINGLE_INSTANCE_EVENT_HANDLE: OnceLock<isize> = OnceLock::new();

pub fn close_single_instance_handles() {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Foundation::HANDLE;
    if let Some(&h) = SINGLE_INSTANCE_MUTEX_HANDLE.get() {
        if h != 0 {
            unsafe {
                let _ = CloseHandle(HANDLE(h as *mut _));
            }
        }
    }
    if let Some(&h) = SINGLE_INSTANCE_EVENT_HANDLE.get() {
        if h != 0 {
            unsafe {
                let _ = CloseHandle(HANDLE(h as *mut _));
            }
        }
    }
}

pub static MAIN_WINDOW_RECT: Mutex<Option<(PhysicalPosition<i32>, PhysicalSize<u32>)>> =
    Mutex::new(None);
pub static DOCK_WINDOW_RECT: Mutex<Option<(PhysicalPosition<i32>, PhysicalSize<u32>)>> =
    Mutex::new(None);

pub static DISPLAY_MONITOR_HANDLE: OnceLock<AppHandle> = OnceLock::new();
pub static LAST_DISPLAY_CHANGE_MS: AtomicI64 = AtomicI64::new(0);

/// Bounds (x, y, width, height) of the expanded per-app volume mixer panel in
/// overlay CSS pixels. `None` while the mixer is collapsed. The mouse hook
/// unions this with the notch rect so the panel can receive cursor events.
pub static VOLUME_MIXER_RECT: Mutex<Option<(f64, f64, f64, f64)>> = Mutex::new(None);

/// Process executable path → friendly display name (version-info
/// `FileDescription`). Cached because the mixer polls sessions every 2s and
/// reading version info hits the filesystem.
pub static PROCESS_NAME_CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

pub static THUMBNAIL_CACHE: OnceLock<Mutex<HashMap<isize, (String, i64)>>> = OnceLock::new();
pub static FOCUS_TIMESTAMPS: OnceLock<Mutex<HashMap<isize, i64>>> = OnceLock::new();
pub static SETTINGS_CACHE: OnceLock<Mutex<HashMap<String, serde_json::Value>>> = OnceLock::new();
/// Serialize read/modify/write settings commands from all four webviews.
pub static SETTINGS_FILE_LOCK: Mutex<()> = Mutex::new(());
pub static PINNED_FILE_LOCK: Mutex<()> = Mutex::new(());

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webview_scale_uses_the_reported_value_and_ignores_invalid_ones() {
        store_webview_scale("test-webview", Some(1.425));
        assert_eq!(webview_scale("test-webview", 1.0), 1.425);
        store_webview_scale("test-webview", Some(f64::NAN));
        store_webview_scale("test-webview", Some(0.0));
        assert_eq!(webview_scale("test-webview", 1.0), 1.425);
        assert_eq!(webview_scale("test-missing", 1.25), 1.25);
    }

    #[test]
    fn webview_scale_clamps_absurd_ratios() {
        store_webview_scale("test-clamp-high", Some(99.0));
        assert_eq!(webview_scale("test-clamp-high", 1.0), 4.0);
        store_webview_scale("test-clamp-low", Some(0.01));
        assert_eq!(webview_scale("test-clamp-low", 1.0), 0.5);
    }
}
