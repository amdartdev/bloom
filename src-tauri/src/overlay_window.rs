//! Destroys the full-screen overlay WebView2 while idle so it does not keep a
//! dedicated Chromium renderer and 1920x1080 swapchain alive 24/7, and lazily
//! recreates it on demand when a HUD, edge-hover, onboarding, or update event arrives.
use serde::Serialize;
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewWindowBuilder};

static CREATION_LOCK: Mutex<()> = Mutex::new(());
static PENDING_EVENT: Mutex<Option<PendingOverlayEvent>> = Mutex::new(None);
static RECREATING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum PendingOverlayEvent {
    VolumeChange {
        volume: f32,
        is_muted: bool,
    },
    BrightnessChange {
        brightness: u32,
    },
    VolumeEdgeHover {
        hovered: bool,
    },
    BrightnessEdgeHover {
        hovered: bool,
    },
    OpenOnboarding,
    AutoUpdateStatus {
        status: String,
        progress: Option<u32>,
    },
}

/// Returns and clears any event that woke the overlay while it was being
/// recreated. Called once by `Overlay.tsx` right after mounting its listeners.
#[tauri::command]
pub fn take_pending_overlay_event() -> Option<PendingOverlayEvent> {
    let event = PENDING_EVENT.lock().ok().and_then(|mut slot| slot.take())?;
    // Drop stale edge-hover wakes if the cursor already left the edge while the
    // overlay was recreating; otherwise the overlay would open with no hide timer.
    match event {
        PendingOverlayEvent::VolumeEdgeHover { hovered: true }
            if !crate::services::is_left_edge_hovered() =>
        {
            None
        }
        PendingOverlayEvent::BrightnessEdgeHover { hovered: true }
            if !crate::services::is_right_edge_hovered() =>
        {
            None
        }
        other => Some(other),
    }
}

/// Ensures the overlay window exists when an overlay-targeted event arrives.
/// If the overlay was destroyed while idle, stores the latest event for the
/// recreated webview to consume on mount and spawns a background task to
/// rebuild the window without blocking the caller (e.g. mouse hook).
pub fn wake_for_event(app: &AppHandle, event: PendingOverlayEvent) {
    if crate::state::SHUTTING_DOWN.load(Ordering::Relaxed) {
        return;
    }
    crate::services::wake_overlay_webview(app);
    if app.get_webview_window("overlay").is_some() {
        return;
    }
    if let Ok(mut slot) = PENDING_EVENT.lock() {
        *slot = Some(event);
    }
    if RECREATING.swap(true, Ordering::SeqCst) {
        return;
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        let _ = recreate_overlay(&handle);
        RECREATING.store(false, Ordering::SeqCst);
    });
}

fn recreate_overlay(app: &AppHandle) -> Result<(), String> {
    let _guard = CREATION_LOCK.lock().map_err(|e| e.to_string())?;
    if crate::state::SHUTTING_DOWN.load(Ordering::Relaxed) {
        return Err("Bloom is shutting down".into());
    }
    if app.get_webview_window("overlay").is_some() {
        return Ok(());
    }
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "overlay")
        .ok_or_else(|| "Missing overlay window template".to_string())?;

    let ov_win = WebviewWindowBuilder::from_config(app, config)
        .map_err(|e| e.to_string())?
        .build()
        .map_err(|e| e.to_string())?;

    let _ = ov_win.set_ignore_cursor_events(true);
    crate::utils::watch_layered_surface(&ov_win);
    crate::services::watch_webview_process(app, &ov_win);
    crate::services::sync_overlays(app);

    let overlay_handle = app.clone();
    ov_win.on_window_event(move |e| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = e {
            api.prevent_close();
            crate::commands::restore_taskbar_and_exit(&overlay_handle);
        }
    });

    Ok(())
}

/// Destroys the overlay WebView2 window when it has been idle and hidden.
/// Releases the entire Chromium renderer process and its compositor buffers.
#[tauri::command]
pub async fn destroy_idle_overlay(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || destroy_idle_overlay_sync(&app))
        .await
        .map_err(|e| e.to_string())?
}

pub(crate) fn destroy_idle_overlay_sync(app: &AppHandle) -> Result<(), String> {
    if crate::state::OVERLAY_IN_SPLASH.load(Ordering::Relaxed)
        || crate::state::ONBOARDING_ACTIVE.load(Ordering::Relaxed)
        || crate::state::SHUTTING_DOWN.load(Ordering::Relaxed)
    {
        return Ok(());
    }
    let _guard = CREATION_LOCK.lock().map_err(|e| e.to_string())?;
    // If a wake event arrived while we were waiting for the lock, abort destroy.
    if PENDING_EVENT.lock().ok().is_some_and(|slot| slot.is_some()) {
        return Ok(());
    }
    if let Some(window) = app.get_webview_window("overlay") {
        // Clear any lingering mixer rect before tearing down.
        if let Ok(mut rect) = crate::state::VOLUME_MIXER_RECT.lock() {
            *rect = None;
        }
        window.destroy().map_err(|e| e.to_string())?;
        let started = std::time::Instant::now();
        while app.get_webview_window("overlay").is_some() {
            if started.elapsed() > std::time::Duration::from_secs(5) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    Ok(())
}

/// Helper to wake-or-recreate the overlay and emit an event if it's already live.
pub fn emit_volume_change(app: &AppHandle, volume: f32, is_muted: bool) {
    wake_for_event(app, PendingOverlayEvent::VolumeChange { volume, is_muted });
    let _ = app.emit(
        "volume-change",
        crate::types::VolumeChangeEvent { volume, is_muted },
    );
}

pub fn emit_brightness_change(app: &AppHandle, brightness: u32) {
    wake_for_event(app, PendingOverlayEvent::BrightnessChange { brightness });
    let _ = app.emit(
        "brightness-change",
        crate::types::BrightnessChangeEvent { brightness },
    );
}

pub fn emit_volume_edge_hover(app: &AppHandle, hovered: bool) {
    if hovered {
        wake_for_event(app, PendingOverlayEvent::VolumeEdgeHover { hovered: true });
    } else if let Ok(mut slot) = PENDING_EVENT.lock() {
        if matches!(*slot, Some(PendingOverlayEvent::VolumeEdgeHover { .. })) {
            *slot = None;
        }
    }
    let _ = app.emit("volume-edge-hover", hovered);
}

pub fn emit_brightness_edge_hover(app: &AppHandle, hovered: bool) {
    if hovered {
        wake_for_event(
            app,
            PendingOverlayEvent::BrightnessEdgeHover { hovered: true },
        );
    } else if let Ok(mut slot) = PENDING_EVENT.lock() {
        if matches!(*slot, Some(PendingOverlayEvent::BrightnessEdgeHover { .. })) {
            *slot = None;
        }
    }
    let _ = app.emit("brightness-edge-hover", hovered);
}
