//! OS drag-hover target for the dock (Windows taskbar parity).
//!
//! When a user drags files, text, or images over a running app icon (or one of
//! its window preview thumbnails) on the dock, Windows OLE routes `DragEnter`
//! and `DragOver` to this `IDropTarget`. Rather than showing the no-drop cursor,
//! we synchronously hit-test cached icon/preview rects, notify the dock webview
//! to highlight the hovered target (and open multi-window previews), and after a
//! short dwell restore and bring the target window to the foreground while
//! keeping the OLE drag active.

use std::sync::atomic::Ordering;
use std::sync::Mutex;

use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager};
use windows::core::{implement, Ref, BOOL};
use windows::Win32::Foundation::{HWND, LPARAM, POINT, POINTL};
use windows::Win32::Graphics::Gdi::ScreenToClient;
use windows::Win32::System::Com::{CoInitializeEx, IDataObject, COINIT_APARTMENTTHREADED};
use windows::Win32::System::Ole::{
    IDropTarget, IDropTarget_Impl, RegisterDragDrop, RevokeDragDrop, DROPEFFECT, DROPEFFECT_COPY,
    DROPEFFECT_LINK, DROPEFFECT_MOVE, DROPEFFECT_NONE,
};
use windows::Win32::System::SystemServices::MODIFIERKEYS_FLAGS;
use windows::Win32::UI::WindowsAndMessaging::EnumChildWindows;

use crate::state::{store_webview_scale, webview_scale, DOCK_DRAG_ACTIVE, DOCK_DRAG_PREVIEW_RECT};
use crate::types::IntRect;

/// Hover dwell before restoring and bringing a single-window app to the
/// foreground. Matches Windows taskbar hover timing so sweeping across the dock
/// does not flash intermediate windows.
const SINGLE_DWELL_MS: u64 = 350;
/// Hover dwell on an individual window preview thumbnail before selecting and
/// bringing that specific window to the foreground.
const PREVIEW_DWELL_MS: u64 = 450;
/// Short debounce on `DragLeave` so crossing between WebView2 child HWNDs
/// (`DragLeave` on child A immediately followed by `DragEnter` on child B)
/// does not flicker previews or drop highlights.
const LEAVE_DEBOUNCE_MS: u64 = 40;
/// Small forgiving padding (CSS px) around each target's bounding box.
const HIT_PAD_CSS: f64 = 4.0;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DockDragTarget {
    pub id: String,
    /// `"app"` for a dock icon or `"preview"` for an individual window thumbnail.
    pub kind: String,
    pub rect: IntRect,
    /// Window handles ordered most-recently-focused first.
    pub hwnds: Vec<isize>,
    /// True when hovering this multi-window app opens previews first.
    #[serde(default)]
    pub multi_preview: bool,
}

/// Keeps every registered `IDropTarget` alive for as long as OLE holds it.
struct TargetStore(#[allow(dead_code)] Vec<IDropTarget>);
unsafe impl Send for TargetStore {}

static DOCK_DROP_TARGETS: Mutex<Option<TargetStore>> = Mutex::new(None);

#[derive(Default)]
struct DwellState {
    hovered_id: Option<String>,
    hovered_kind: Option<String>,
    generation: u64,
    triggered: bool,
}

struct DwellTransition {
    /// `Some(Some((id, kind)))` when hovering a new target; `Some(None)` when
    /// moving onto empty dock space; `None` when hover target did not change.
    emit_hover: Option<Option<(String, String)>>,
    /// `(generation, hwnd, dwell_ms, is_preview)` to schedule asynchronously.
    schedule_focus: Option<(u64, isize, u64, bool)>,
}

impl DwellState {
    fn on_target_hit(
        &mut self,
        target: Option<&DockDragTarget>,
        in_preview_corridor: bool,
    ) -> DwellTransition {
        let (next_id, next_kind) = match target {
            Some(t) => (Some(t.id.as_str()), Some(t.kind.as_str())),
            None if in_preview_corridor => (Some(""), Some("corridor")),
            None => (None, None),
        };
        if self.hovered_id.as_deref() == next_id && self.hovered_kind.as_deref() == next_kind {
            return DwellTransition {
                emit_hover: None,
                schedule_focus: None,
            };
        }

        self.generation = self.generation.wrapping_add(1);
        self.triggered = false;

        match target {
            Some(t) => {
                self.hovered_id = Some(t.id.clone());
                self.hovered_kind = Some(t.kind.clone());
                // Multi-window icons with previews enabled only open the preview
                // list so the user can hover the exact instance they want.
                let schedule_focus = if t.kind == "app" && t.multi_preview {
                    None
                } else {
                    let is_preview = t.kind == "preview";
                    t.hwnds
                        .first()
                        .copied()
                        .map(|hwnd| (self.generation, hwnd, dwell_ms_for(t), is_preview))
                };
                DwellTransition {
                    emit_hover: Some(Some((t.id.clone(), t.kind.clone()))),
                    schedule_focus,
                }
            }
            None if in_preview_corridor => {
                // Inside the open preview tooltip or the vertical bridge between
                // the dock icon and its previews: cancel any icon dwell without
                // closing the preview popup.
                self.hovered_id = Some(String::new());
                self.hovered_kind = Some("corridor".into());
                DwellTransition {
                    emit_hover: Some(Some((String::new(), "corridor".into()))),
                    schedule_focus: None,
                }
            }
            None => {
                self.hovered_id = None;
                self.hovered_kind = None;
                DwellTransition {
                    emit_hover: Some(None),
                    schedule_focus: None,
                }
            }
        }
    }

    fn try_trigger(&mut self, generation: u64) -> bool {
        if self.generation == generation
            && !self.triggered
            && self.hovered_kind.as_deref() != Some("corridor")
            && self.hovered_id.is_some()
        {
            self.triggered = true;
            true
        } else {
            false
        }
    }

    fn reset(&mut self) -> bool {
        self.generation = self.generation.wrapping_add(1);
        self.triggered = false;
        let had = self.hovered_id.take().is_some();
        self.hovered_kind = None;
        had
    }
}

#[derive(Default)]
struct DockDragRuntime {
    active: bool,
    active_child_hwnd: isize,
    leave_generation: u64,
    targets: Vec<DockDragTarget>,
    dwell: DwellState,
}

static DOCK_DRAG_RUNTIME: Mutex<Option<DockDragRuntime>> = Mutex::new(None);

fn with_runtime<R>(f: impl FnOnce(&mut DockDragRuntime) -> R) -> Option<R> {
    let mut guard = DOCK_DRAG_RUNTIME.lock().ok()?;
    let rt = guard.get_or_insert_with(DockDragRuntime::default);
    Some(f(rt))
}

fn dwell_ms_for(target: &DockDragTarget) -> u64 {
    if target.kind == "preview" {
        PREVIEW_DWELL_MS
    } else {
        SINGLE_DWELL_MS
    }
}

/// Chooses the hover `DROPEFFECT` from the drag source's allowed bitmask.
/// Prefers COPY or LINK over MOVE so the cursor shows a valid hover target
/// without indicating a destructive move. `Drop` always writes `DROPEFFECT_NONE`.
fn choose_drag_effect(allowed: DROPEFFECT, has_target: bool) -> DROPEFFECT {
    if !has_target {
        return DROPEFFECT_NONE;
    }
    if (allowed.0 & DROPEFFECT_COPY.0) != 0 {
        DROPEFFECT_COPY
    } else if (allowed.0 & DROPEFFECT_LINK.0) != 0 {
        DROPEFFECT_LINK
    } else if (allowed.0 & DROPEFFECT_MOVE.0) != 0 {
        DROPEFFECT_MOVE
    } else {
        DROPEFFECT_NONE
    }
}

fn rect_contains_physical(rect: IntRect, client_x: i32, client_y: i32, scale: f64) -> bool {
    if rect.width <= 0 || rect.height <= 0 {
        return false;
    }
    let pad = (HIT_PAD_CSS * scale).round() as i32;
    let left = (rect.x as f64 * scale).floor() as i32 - pad;
    let top = (rect.y as f64 * scale).floor() as i32 - pad;
    let right = ((rect.x + rect.width) as f64 * scale).ceil() as i32 + pad;
    let bottom = ((rect.y + rect.height) as f64 * scale).ceil() as i32 + pad;
    client_x >= left && client_x <= right && client_y >= top && client_y <= bottom
}

/// Finds the target under dock-client physical `(client_x, client_y)`.
/// Preview thumbnails take precedence over dock icons when both exist.
fn hit_test_target(
    targets: &[DockDragTarget],
    client_x: i32,
    client_y: i32,
    scale: f64,
) -> Option<&DockDragTarget> {
    let matches = |t: &&DockDragTarget| {
        !t.hwnds.is_empty() && rect_contains_physical(t.rect, client_x, client_y, scale)
    };
    targets
        .iter()
        .filter(|t| t.kind == "preview")
        .find(matches)
        .or_else(|| targets.iter().filter(|t| t.kind != "preview").find(matches))
}

fn dispatch_dwell_transition(app: &AppHandle, transition: DwellTransition) {
    if let Some(hover) = transition.emit_hover {
        let payload = match hover {
            Some((id, kind)) => serde_json::json!({ "id": id, "kind": kind }),
            None => serde_json::Value::Null,
        };
        let _ = app.emit_to("dock", "dock-drag-over", payload);
    }

    if let Some((generation, hwnd, dwell_ms, is_preview)) = transition.schedule_focus {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(dwell_ms)).await;
            let should_focus =
                with_runtime(|rt| rt.active && rt.dwell.try_trigger(generation)).unwrap_or(false);
            if should_focus {
                activate_window_for_drag(hwnd).await;
                if is_preview {
                    // Dismiss the preview popup once the chosen instance is in
                    // front so the target window immediately receives the drag.
                    if let Ok(mut rect) = DOCK_DRAG_PREVIEW_RECT.lock() {
                        *rect = None;
                    }
                    let _ = with_runtime(|rt| {
                        rt.targets.retain(|t| t.kind != "preview");
                        rt.dwell.reset();
                    });
                    let _ = app.emit_to("dock", "dock-drag-focused", hwnd);
                }
            }
        });
    }
}

#[implement(IDropTarget)]
struct DockDropTarget {
    app: AppHandle,
    top_hwnd: HWND,
    child_hwnd: HWND,
}

impl DockDropTarget {
    fn handle_motion(&self, pt: &POINTL, allowed: DROPEFFECT) -> DROPEFFECT {
        let mut client = POINT { x: pt.x, y: pt.y };
        unsafe {
            let _ = ScreenToClient(self.top_hwnd, &mut client);
        }

        let monitor_scale = self
            .app
            .get_webview_window("dock")
            .and_then(|w| w.scale_factor().ok())
            .unwrap_or(1.0);
        let scale = webview_scale("dock", monitor_scale);

        let result = with_runtime(|rt| {
            let entering = !rt.active;
            rt.active = true;
            rt.active_child_hwnd = self.child_hwnd.0 as isize;
            // Cancel any pending debounced leave from a sibling WebView2 child.
            rt.leave_generation = rt.leave_generation.wrapping_add(1);

            let hit = hit_test_target(&rt.targets, client.x, client.y, scale).cloned();
            let in_preview_corridor = hit.is_none()
                && DOCK_DRAG_PREVIEW_RECT
                    .lock()
                    .ok()
                    .and_then(|g| *g)
                    .is_some_and(|r| rect_contains_physical(r, client.x, client.y, scale));
            let effect = choose_drag_effect(allowed, hit.is_some() || in_preview_corridor);
            let transition = rt.dwell.on_target_hit(hit.as_ref(), in_preview_corridor);
            (entering, effect, transition)
        });

        let Some((entering, effect, transition)) = result else {
            return DROPEFFECT_NONE;
        };

        if entering {
            DOCK_DRAG_ACTIVE.store(true, Ordering::Relaxed);
            let _ = self.app.emit_to("dock", "dock-drag-enter", ());
        }

        dispatch_dwell_transition(&self.app, transition);

        effect
    }
}

#[allow(non_snake_case)]
impl IDropTarget_Impl for DockDropTarget_Impl {
    fn DragEnter(
        &self,
        pdata: Ref<'_, IDataObject>,
        _keys: MODIFIERKEYS_FLAGS,
        pt: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> windows::core::Result<()> {
        if pdata.as_ref().is_none() {
            unsafe { *effect = DROPEFFECT_NONE };
            return Ok(());
        }
        let allowed = unsafe { *effect };
        let chosen = self.handle_motion(pt, allowed);
        unsafe { *effect = chosen };
        Ok(())
    }

    fn DragOver(
        &self,
        _keys: MODIFIERKEYS_FLAGS,
        pt: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> windows::core::Result<()> {
        let allowed = unsafe { *effect };
        let chosen = self.handle_motion(pt, allowed);
        unsafe { *effect = chosen };
        Ok(())
    }

    fn DragLeave(&self) -> windows::core::Result<()> {
        let child_id = self.child_hwnd.0 as isize;
        let pending_leave = with_runtime(|rt| {
            if !rt.active || rt.active_child_hwnd != child_id {
                return None;
            }
            rt.leave_generation = rt.leave_generation.wrapping_add(1);
            Some(rt.leave_generation)
        })
        .flatten();

        if let Some(leave_gen) = pending_leave {
            let app = self.app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(LEAVE_DEBOUNCE_MS)).await;
                let still_leaving =
                    with_runtime(|rt| rt.active && rt.leave_generation == leave_gen)
                        .unwrap_or(false);
                if still_leaving {
                    end_drag_now(&app);
                }
            });
        }
        Ok(())
    }

    fn Drop(
        &self,
        _pdata: Ref<'_, IDataObject>,
        _keys: MODIFIERKEYS_FLAGS,
        _pt: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> windows::core::Result<()> {
        // Option A (taskbar parity): releasing on the dock icon never consumes
        // or moves the dragged payload; the user drops directly into the focused app.
        unsafe { *effect = DROPEFFECT_NONE };
        end_drag_now(&self.app);
        Ok(())
    }
}

fn end_drag_now(app: &AppHandle) {
    let was_active = with_runtime(|rt| {
        let active = rt.active;
        rt.active = false;
        rt.active_child_hwnd = 0;
        rt.leave_generation = rt.leave_generation.wrapping_add(1);
        rt.dwell.reset();
        active
    })
    .unwrap_or(false);

    DOCK_DRAG_ACTIVE.store(false, Ordering::Relaxed);
    if let Ok(mut rect) = DOCK_DRAG_PREVIEW_RECT.lock() {
        *rect = None;
    }
    if was_active {
        let _ = app.emit_to("dock", "dock-drag-leave", ());
    }
}

/// Watchdog safety net: clears stale drag state if the mouse button was released
/// or `Esc` cancelled the drag without OLE delivering `DragLeave`.
pub fn force_end_drag(app: &AppHandle) {
    end_drag_now(app);
}

/// Restores (if minimized) and brings `hwnd` to the foreground without ever
/// minimizing an already-focused window or injecting modifier keys (which would
/// alter OLE drag effects). Runs off the COM thread so `DragOver` never blocks.
async fn activate_window_for_drag(hwnd_val: isize) {
    let _ = tauri::async_runtime::spawn_blocking(move || unsafe {
        use windows::Win32::UI::WindowsAndMessaging::{
            BringWindowToTop, GetAncestor, GetForegroundWindow, GetWindowLongW, IsIconic, IsWindow,
            IsWindowVisible, SetForegroundWindow, SetWindowPos, ShowWindow, SwitchToThisWindow,
            GA_ROOTOWNER, GWL_EXSTYLE, HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE,
            SWP_NOSIZE, SWP_SHOWWINDOW, SW_RESTORE, SW_SHOW, WS_EX_TOPMOST,
        };

        let hwnd = HWND(hwnd_val as *mut _);
        if !IsWindow(Some(hwnd)).as_bool() {
            return;
        }

        let foreground = GetForegroundWindow();
        if (foreground == hwnd || GetAncestor(foreground, GA_ROOTOWNER) == hwnd)
            && IsWindowVisible(hwnd).as_bool()
            && !IsIconic(hwnd).as_bool()
        {
            return;
        }

        if !IsWindowVisible(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_SHOW);
        }
        if IsIconic(hwnd).as_bool() {
            crate::commands::bring_restore_position_on_screen(hwnd);
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }

        // SwitchToThisWindow mimics Alt+Tab switching without touching modifier
        // keys or cancelling the active OLE drag.
        SwitchToThisWindow(hwnd, true);
        let _ = SetForegroundWindow(hwnd);

        // Windows' foreground lock can still block activation when another
        // process (e.g. File Explorer) owns foreground during DoDragDrop.
        // Raise the window unconditionally to the top of the normal Z-order via
        // a temporary TOPMOST bounce so the user can drop straight into it.
        if GetForegroundWindow() != hwnd {
            let already_topmost = (GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOPMOST.0) != 0;
            let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW;
            let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, flags);
            if !already_topmost {
                let _ = SetWindowPos(hwnd, Some(HWND_NOTOPMOST), 0, 0, 0, 0, flags);
            }
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
        }
    })
    .await;
}

/// (Re)registers the dock drop target on the dock toplevel window and all its
/// current WebView2 child HWNDs. Safe to call repeatedly.
pub fn setup(app: &AppHandle) {
    let Some(win) = app.get_webview_window("dock") else {
        return;
    };
    let Ok(top_hwnd) = win.hwnd() else {
        return;
    };

    struct Ctx {
        app: AppHandle,
        top_hwnd: HWND,
        targets: Vec<IDropTarget>,
    }

    unsafe extern "system" fn child_proc(child: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam.0 as *mut Ctx);
        unsafe { inject(ctx.top_hwnd, child, &ctx.app, &mut ctx.targets) };
        BOOL(1)
    }

    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let mut ctx = Ctx {
            app: app.clone(),
            top_hwnd,
            targets: Vec::new(),
        };
        inject(top_hwnd, top_hwnd, app, &mut ctx.targets);
        let _ = EnumChildWindows(
            Some(top_hwnd),
            Some(child_proc),
            LPARAM(&mut ctx as *mut Ctx as isize),
        );
        if let Ok(mut guard) = DOCK_DROP_TARGETS.lock() {
            *guard = Some(TargetStore(ctx.targets));
        }
    }
}

unsafe fn inject(top_hwnd: HWND, child_hwnd: HWND, app: &AppHandle, out: &mut Vec<IDropTarget>) {
    let target: IDropTarget = DockDropTarget {
        app: app.clone(),
        top_hwnd,
        child_hwnd,
    }
    .into();
    let _ = unsafe { RevokeDragDrop(child_hwnd) };
    if unsafe { RegisterDragDrop(child_hwnd, &target) }.is_ok() {
        out.push(target);
    }
}

#[tauri::command]
pub fn setup_dock_drop(app: AppHandle) {
    let first = app.clone();
    let _ = app.run_on_main_thread(move || setup(&first));
    // WebView2 can create or recreate its render child after first paint;
    // re-register once it has settled so the drop target tracks the live window.
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        let late = app.clone();
        let _ = app.run_on_main_thread(move || setup(&late));
    });
}

#[tauri::command]
pub fn update_dock_drag_targets(
    app: AppHandle,
    targets: Vec<DockDragTarget>,
    preview_rect: Option<IntRect>,
    scale: Option<f64>,
) {
    store_webview_scale("dock", scale);
    if let Ok(mut rect) = DOCK_DRAG_PREVIEW_RECT.lock() {
        *rect = preview_rect;
    }

    // Re-evaluate a stationary drag cursor against freshly measured preview
    // rects so hovering a preview card immediately locks on without wiggling.
    let transition = with_runtime(|rt| {
        rt.targets = targets;
        if !rt.active {
            return None;
        }
        let dock_win = app.get_webview_window("dock")?;
        let top_hwnd = dock_win.hwnd().ok()?;
        let mut client = POINT::default();
        unsafe {
            windows::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut client).ok()?;
            let _ = ScreenToClient(top_hwnd, &mut client);
        }
        let scale = webview_scale("dock", dock_win.scale_factor().unwrap_or(1.0));
        let hit = hit_test_target(&rt.targets, client.x, client.y, scale).cloned();
        let in_preview_corridor = hit.is_none()
            && preview_rect.is_some_and(|r| rect_contains_physical(r, client.x, client.y, scale));
        Some(rt.dwell.on_target_hit(hit.as_ref(), in_preview_corridor))
    })
    .flatten();

    if let Some(transition) = transition {
        dispatch_dwell_transition(&app, transition);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(id: &str, kind: &str, x: i32, y: i32, hwnds: Vec<isize>) -> DockDragTarget {
        DockDragTarget {
            id: id.into(),
            kind: kind.into(),
            rect: IntRect {
                x,
                y,
                width: 40,
                height: 40,
            },
            hwnds,
            multi_preview: false,
        }
    }

    #[test]
    fn choose_drag_effect_avoids_no_drop_on_valid_targets_and_prefers_non_destructive() {
        let all = DROPEFFECT(DROPEFFECT_COPY.0 | DROPEFFECT_MOVE.0 | DROPEFFECT_LINK.0);
        assert_eq!(choose_drag_effect(all, false), DROPEFFECT_NONE);
        assert_eq!(choose_drag_effect(all, true), DROPEFFECT_COPY);
        assert_eq!(
            choose_drag_effect(DROPEFFECT(DROPEFFECT_LINK.0 | DROPEFFECT_MOVE.0), true),
            DROPEFFECT_LINK
        );
        assert_eq!(choose_drag_effect(DROPEFFECT_MOVE, true), DROPEFFECT_MOVE);
        assert_eq!(choose_drag_effect(DROPEFFECT_NONE, true), DROPEFFECT_NONE);
    }

    #[test]
    fn hit_test_scales_with_webview_dpr_and_prefers_previews() {
        let app = target("chrome", "app", 100, 500, vec![10, 20]);
        let preview = target("preview:20", "preview", 100, 380, vec![20]);
        let overlapping_preview = target("preview:10", "preview", 100, 500, vec![10]);
        let non_running = target("notepad", "app", 200, 500, vec![]);

        // At DPR 1.5, rect (100..140, 500..540) maps to physical (150..210, 750..810) ± 6px pad.
        let targets = vec![app.clone(), preview.clone(), non_running];
        assert_eq!(
            hit_test_target(&targets, 180, 780, 1.5).map(|t| t.id.as_str()),
            Some("chrome")
        );
        // Non-running items with empty hwnds are never valid hover-to-focus targets.
        assert_eq!(hit_test_target(&targets, 330, 780, 1.5), None);
        // Preview thumbnail hit-test.
        assert_eq!(
            hit_test_target(&targets, 180, 600, 1.5).map(|t| t.id.as_str()),
            Some("preview:20")
        );
        // Preview takes precedence over overlapping app target.
        let both = vec![app, overlapping_preview];
        assert_eq!(
            hit_test_target(&both, 180, 780, 1.5).map(|t| t.id.as_str()),
            Some("preview:10")
        );
    }

    #[test]
    fn dwell_state_cancels_on_sweep_and_triggers_once_per_hover() {
        let mut dwell = DwellState::default();
        let a = target("app-a", "app", 0, 0, vec![101]);
        let mut b = target("app-b", "app", 60, 0, vec![202, 203]);
        b.multi_preview = true;

        // First hover over app A schedules single-window dwell.
        let t1 = dwell.on_target_hit(Some(&a), false);
        assert_eq!(t1.emit_hover, Some(Some(("app-a".into(), "app".into()))));
        let (gen_a, hwnd_a, ms_a, is_prev_a) = t1.schedule_focus.unwrap();
        assert_eq!(hwnd_a, 101);
        assert_eq!(ms_a, SINGLE_DWELL_MS);
        assert!(!is_prev_a);

        // Staying on app A does not re-emit or reschedule.
        let t_same = dwell.on_target_hit(Some(&a), false);
        assert!(t_same.emit_hover.is_none());
        assert!(t_same.schedule_focus.is_none());

        // Sweeping to multi-window app B invalidates app A's pending timer and
        // opens previews without auto-focusing window 1 on the icon itself.
        let t2 = dwell.on_target_hit(Some(&b), false);
        assert_eq!(t2.emit_hover, Some(Some(("app-b".into(), "app".into()))));
        assert!(t2.schedule_focus.is_none());
        assert!(!dwell.try_trigger(gen_a));

        // Moving into the preview corridor keeps the preview open (no null hover).
        let t_corridor = dwell.on_target_hit(None, true);
        assert_eq!(
            t_corridor.emit_hover,
            Some(Some((String::new(), "corridor".into())))
        );
        assert!(t_corridor.schedule_focus.is_none());

        // Reaching a specific preview card schedules preview dwell for that hwnd.
        let p2 = target("preview:203", "preview", 60, 0, vec![203]);
        let t_prev = dwell.on_target_hit(Some(&p2), false);
        let (gen_p2, hwnd_p2, ms_p2, is_prev_p2) = t_prev.schedule_focus.unwrap();
        assert_eq!(hwnd_p2, 203);
        assert_eq!(ms_p2, PREVIEW_DWELL_MS);
        assert!(is_prev_p2);

        // Dwell completing on preview 2 fires once, never twice.
        assert!(dwell.try_trigger(gen_p2));
        assert!(!dwell.try_trigger(gen_p2));

        // Leaving to empty space clears hover and invalidates generation.
        let t3 = dwell.on_target_hit(None, false);
        assert_eq!(t3.emit_hover, Some(None));
        assert!(t3.schedule_focus.is_none());
        assert!(!dwell.try_trigger(gen_p2));
    }
}
