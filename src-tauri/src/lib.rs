// tools/list is a deep json! literal; serde_json's macro recurses while expanding.
#![recursion_limit = "512"]

mod cats;
mod models;
mod glb;
mod resources;
mod config;
mod desk_skins;
mod game_detect;
mod input_hook;
mod obs;
mod agent_companion;
mod companion_hooks;
mod gamepad;
mod handover_stage;
#[cfg(target_os = "macos")]
mod macos_window;
mod mcp;
mod privacy;
mod tray;
mod updater;
#[cfg(windows)]
mod win7_layered;
#[cfg(windows)]
mod windows_display;

#[cfg(windows)]
const WIN7_OFFSCREEN_PARK_POS: i32 = -16000;

use cats::{all_cats, cat_exists, cats_path, sanitize_cat_id, CatSkinConfig};
use desk_skins::{load_custom_desk_skins, DeskSkinConfig};
use config::{
    config_path, load_settings, normalize_collar_color, normalize_gamepad_mode, normalize_headphone_mode,
    normalize_keyboard_layout, normalize_keyboard_orientation, normalize_keyboard_scale,
    normalize_keycap_overrides, normalize_mouse_orientation, normalize_render_mode,
    normalize_tail_key_mode, save_settings, set_windows_autostart, AppSettings,
};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, Size, State};

pub const BASE_HEIGHT: f64 = 440.0;
pub const BASE_HEIGHT_108: f64 = 446.0;
pub const KB_WIDTH_65: f64 = 266.0;
pub const KB_WIDTH_108: f64 = 398.0;
pub const KB_AISLE_65: f64 = 154.0;
pub const KB_AISLE_108: f64 = 132.0;
pub const MIN_WINDOW_WIDTH: f64 = 260.0;
pub const MIN_WINDOW_HEIGHT: f64 = 410.0;

/// Logical canvas size for a layout at a given keyboard scale.
///
/// Mirrors `resolveDeskMetrics` in `src/deskMetrics.ts`: the 108-key deck keeps
/// fixed left/right aisles and only grows to the right, so switching layouts no
/// longer blows up the whole window.
pub fn base_dimensions(layout: &str, kb_scale: f64) -> (f64, f64) {
    let kb_scale = normalize_keyboard_scale(kb_scale);
    if layout == "108" {
        (KB_AISLE_108 + KB_WIDTH_108 * kb_scale, BASE_HEIGHT_108)
    } else {
        (KB_AISLE_65 + KB_WIDTH_65 * kb_scale, BASE_HEIGHT)
    }
}

pub fn window_dimensions(layout: &str, scale: f64, kb_scale: f64) -> (f64, f64) {
    let (bw, bh) = base_dimensions(layout, kb_scale);
    let s = scale.clamp(0.20, 1.50);
    (
        (bw * s).round().max(MIN_WINDOW_WIDTH),
        (bh * s).round().max(MIN_WINDOW_HEIGHT),
    )
}

fn resize_window_anchored_bottom_right(
    win: &tauri::WebviewWindow,
    layout: &str,
    scale: f64,
    kb_scale: f64,
) -> Option<(i32, i32)> {
    let (new_w, new_h) = window_dimensions(layout, scale, kb_scale);
    // A settings change while the menu is open resizes the pet rectangle first,
    // then reserves/clamps the menu again; the expanded window is never the anchor.
    {
        let state = win.state::<AppState>();
        let mut saved = state.menu_window.lock().unwrap();
        if let Some(base) = *saved {
            let sf = win.scale_factor().unwrap_or(1.0);
            let width = (new_w * sf).round() as i32;
            let height = (new_h * sf).round() as i32;
            let resized = MenuWindow { x: base.x + base.width - width,
                y: base.y + base.height - height, width, height };
            let (placed, _) = place_menu_window(win, resized);
            *saved = Some(placed);
            return Some((placed.x, placed.y));
        }
    }
    #[cfg(target_os = "macos")]
    if win
        .state::<AppState>()
        .settings
        .lock()
        .unwrap()
        .display_id
        .is_some()
    {
        macos_window::resize_pinned(win, new_w, new_h);
        return None;
    }
    #[cfg(windows)]
    {
        let preferred = win
            .state::<AppState>()
            .settings
            .lock()
            .unwrap()
            .windows_display_id
            .clone();
        if let Some(id) = preferred.as_deref() {
            return windows_display::resize_pinned(win, id, new_w, new_h);
        }
    }
    let sf = win.scale_factor().unwrap_or(1.0);

    #[cfg(windows)]
    if win_needs_win7_ulw() {
        let old_rect = win7_layered::get_rect();
        let _ = win.set_size(Size::Logical(LogicalSize::new(new_w, new_h)));
        let new_pw = (new_w * sf).round() as i32;
        let new_ph = (new_h * sf).round() as i32;
        if let Some((ox, oy, ow, oh)) = old_rect {
            let new_x = ox + ow - new_pw;
            let new_y = oy + oh - new_ph;
            if new_x != ox || new_y != oy {
                win7_layered::set_position(new_x, new_y);
            }
            if win7_layered::is_overlay_active() {
                let _ = win.set_position(PhysicalPosition::new(new_x, new_y));
            } else {
                let _ = win.set_position(PhysicalPosition::new(
                    WIN7_OFFSCREEN_PARK_POS,
                    WIN7_OFFSCREEN_PARK_POS,
                ));
            }
            return Some((new_x, new_y));
        }
        return None;
    }

    let old_pos = win.outer_position().ok();
    let old_size = win.outer_size().ok();
    let _ = win.set_size(Size::Logical(LogicalSize::new(new_w, new_h)));

    if let (Some(pos), Some(sz)) = (old_pos, old_size) {
        let new_pw = (new_w * sf).round() as i32;
        let new_ph = (new_h * sf).round() as i32;
        let (new_x, new_y) = (
            pos.x + sz.width as i32 - new_pw,
            pos.y + sz.height as i32 - new_ph,
        );
        #[cfg(all(not(windows), not(target_os = "macos")))]
        let (new_x, new_y) = (new_x.max(0), new_y.max(0));
        if new_x != pos.x || new_y != pos.y {
            let _ = win.set_position(PhysicalPosition::new(new_x, new_y));
        }
        return Some((new_x, new_y));
    }
    None
}

pub fn is_pet_visible(app: &AppHandle) -> bool {
    #[cfg(windows)]
    if win_needs_win7_ulw() {
        return win7_layered::is_visible();
    }
    app.get_webview_window("main")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(true)
}

pub fn set_pet_visible(app: &AppHandle, visible: bool) {
    let on_top = app
        .state::<AppState>()
        .settings
        .lock()
        .unwrap()
        .always_on_top;

    #[cfg(windows)]
    if win_needs_win7_ulw() {
        win7_layered::set_visible(visible);
        if !visible {
            let _ = app.emit("kuro-win7-close-menu", ());
            win7_layered::set_overlay_active(false);
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_position(PhysicalPosition::new(
                    WIN7_OFFSCREEN_PARK_POS,
                    WIN7_OFFSCREEN_PARK_POS,
                ));
            }
        } else if on_top {
            win7_layered::reassert_topmost();
        }
        let _ = app.emit("kuro-win7-visibility", visible);
        return;
    }

    if let Some(win) = app.get_webview_window("main") {
        if visible {
            let _ = win.show();
            #[cfg(windows)]
            if on_top {
                win_gentle_reassert_topmost(&win);
            }
        } else {
            let _ = win.hide();
        }
    }
}

pub fn set_pet_always_on_top(app: &AppHandle, on_top: bool) {
    #[cfg(windows)]
    if win_needs_win7_ulw() {
        win7_layered::set_always_on_top(on_top);
    }
    if let Some(win) = app.get_webview_window("main") {
        #[cfg(target_os = "macos")]
        macos_window::configure_fullscreen(&win, on_top);
        #[cfg(not(target_os = "macos"))]
        let _ = win.set_always_on_top(on_top);
    }
}

pub fn shutdown_pet_windows() {
    // Release the OBS port so a restart can rebind it immediately.
    obs::shutdown_obs_server();
    #[cfg(windows)]
    if win_needs_win7_ulw() {
        win7_layered::shutdown();
    }
}

/// Clears the persisted click-through lock and exits (`DIY-Cat.exe --unlock`).
pub fn clear_click_through_lock() {
    let mut s = load_settings();
    s.click_through_locked = false;
    save_settings(&s);
    println!("DIY-Cat: click-through lock cleared.");
}

pub fn run_mcp_stdio() {
    mcp::run_stdio_mcp();
}

/// CLI entry for IDE lifecycle hooks (`DIY-Cat.exe --hook --source Claud ...`).
pub fn run_hook_cli(args: &[String]) {
    mcp::run_hook_cli(args);
}

pub struct AppState {
    pub settings: Arc<Mutex<AppSettings>>,
    pub menu_open: Arc<AtomicBool>,
    menu_window: Mutex<Option<MenuWindow>>,
    pub dragging: Arc<AtomicBool>,
    drag_generation: Arc<AtomicU64>,
    pub mcp_enabled: Arc<AtomicBool>,
    pub update_banner_open: Arc<AtomicBool>,
    pub paused_guard: Arc<AtomicBool>,
    pub hit_regions: Arc<Mutex<Option<HitRegions>>>,
}

/// Normalized ellipse in pet-local (canvas) coordinates, sent by the frontend so
/// the hit-test loop follows the real desk/cat/prop layout instead of hardcoded guesses.
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct HitRegion {
    pub cx: f64,
    pub cy: f64,
    pub rx: f64,
    pub ry: f64,
}

impl HitRegion {
    fn contains(&self, x: f64, y: f64) -> bool {
        if self.rx.abs() < 1e-6 || self.ry.abs() < 1e-6 {
            return false;
        }
        let dx = (x - self.cx) / self.rx;
        let dy = (y - self.cy) / self.ry;
        dx * dx + dy * dy <= 1.0
    }

    /// Square/rect containment, for boxes reported as centre + half-extents.
    fn contains_box(&self, x: f64, y: f64) -> bool {
        if self.rx.abs() < 1e-6 || self.ry.abs() < 1e-6 {
            return false;
        }
        (x - self.cx).abs() <= self.rx && (y - self.cy).abs() <= self.ry
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HitRegions {
    pub cat: Option<HitRegion>,
    pub desk: Option<HitRegion>,
    pub prop: Option<HitRegion>,
    /// The pet's real drawn box in window-normalized coordinates (frontend truth).
    pub pet_box: Option<HitRegion>,
    /// Open settings menu box in window-normalized coordinates.
    pub menu_box: Option<HitRegion>,
    pub update_box: Option<HitRegion>,
}

#[tauri::command]
fn set_hit_regions(state: State<'_, AppState>, regions: HitRegions) {
    *state.hit_regions.lock().unwrap() = Some(regions);
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowCursorInfo {
    rel_x: f64,
    rel_y: f64,
    inside_window: bool,
    over_cat: bool,
    alt_override: bool,
    over_pet_area: bool,
}

#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> AppSettings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
fn get_cats() -> Vec<CatSkinConfig> {
    all_cats()
}

#[tauri::command]
async fn import_model_pack(app: AppHandle, package: serde_json::Value, replace: bool) -> Result<CatSkinConfig, String> {
    let cat = tauri::async_runtime::spawn_blocking(move || models::install(package, replace)).await.map_err(|e| e.to_string())??;
    reload_and_emit_all(&app);
    Ok(cat)
}

#[tauri::command]
async fn read_model_glb(id: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || models::read_glb(&id)).await.map_err(|e| e.to_string())?
}
#[tauri::command]
async fn export_model_pack(id: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || models::export_file(&id)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn open_model_exports() -> Result<(), String> { models::open_exports() }

#[tauri::command]
fn delete_model_pack(app: AppHandle, state: State<'_, AppState>, id: String) -> Result<Vec<CatSkinConfig>, String> {
    models::remove(&id)?;
    {
        let mut settings = state.settings.lock().unwrap();
        if settings.cat_breed == id {
            settings.cat_breed = "black".into();
            save_settings(&settings);
        }
    }
    reload_and_emit_all(&app);
    Ok(all_cats())
}

#[tauri::command]
fn get_resources() -> Result<Vec<serde_json::Value>, String> { resources::list() }
#[tauri::command]
fn import_resource_pack(app: AppHandle, package: serde_json::Value, replace: bool) -> Result<serde_json::Value, String> {
    let pack = resources::install(package, replace)?;
    let _ = app.emit("kuro-resources", resources::list()?); Ok(pack)
}
#[tauri::command]
fn export_resource_pack(package: serde_json::Value) -> Result<String, String> { resources::export_file(package) }
#[tauri::command]
fn delete_resource_pack(app: AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    resources::remove(&id)?;
    { let mut settings = state.settings.lock().unwrap(); settings.desk_accessories.retain(|_, value| value != &id); save_settings(&settings); }
    let _ = app.emit("kuro-resources", resources::list()?); reload_and_emit_all(&app); Ok(())
}

#[tauri::command]
fn get_mcp_config(state: State<'_, AppState>) -> String {
    let port = state.settings.lock().unwrap().mcp_port;
    let exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| "DIY-Cat.exe".to_string());
    serde_json::to_string_pretty(&serde_json::json!({
        "mcpServers": {
            "kurocat": {
                "command": exe,
                "args": ["--mcp"],
                "url": format!("http://127.0.0.1:{}/mcp", port)
            }
        }
    }))
    .unwrap_or_default()
}

/// Builds a ready-to-paste instruction + JSON blob that tells a coding agent (Claud Code,
/// Cursor, Codex, Windsurf, Antigravity, Copilot, Gemini CLI, Qwen, WorkBuddy, 豆包, …) how to
/// wire DIY-Cat's live status hooks / MCP into the client it is currently running in.
#[tauri::command]
fn get_agent_hooks_config(state: State<'_, AppState>) -> String {
    let port = {
        let s = state.settings.lock().unwrap();
        if s.mcp_port == 0 { 27420 } else { s.mcp_port }
    };
    let exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| "DIY-Cat.exe".to_string());
    let exe_json = serde_json::to_string(&exe).unwrap_or_else(|_| "\"DIY-Cat.exe\"".to_string());

    let claude_cmd = format!("\"{}\" --hook --source Claud", exe);
    let windsurf_cmd = format!("\"{}\" --hook --source Windsurf", exe);
    let wb_cmd = format!("\"{}\" --hook --source WorkBuddy", exe);
    let codex_cmd = format!("\"{}\" --hook --source Codex", exe);
    let deepseek_cmd = format!("\"{}\" --hook --source DeepSeek", exe);
    let qwen_cmd = format!("\"{}\" --hook --source Qwen", exe);
    let gemini_cmd = format!("\"{}\" --hook --source Gemini", exe);

    let claude_hooks = serde_json::json!({
        "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": claude_cmd, "timeout": 3 }] }],
        "PreToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": claude_cmd, "timeout": 3 }] }],
        "PostToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": claude_cmd, "timeout": 3 }] }],
        "PostToolUseFailure": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": claude_cmd, "timeout": 3 }] }],
        "PermissionRequest": [{ "hooks": [{ "type": "command", "command": claude_cmd, "timeout": 3 }] }],
        "Stop": [{ "hooks": [{ "type": "command", "command": claude_cmd, "timeout": 3 }] }],
        "SessionEnd": [{ "hooks": [{ "type": "command", "command": claude_cmd, "timeout": 3 }] }]
    });
    let windsurf_hooks = serde_json::json!({
        "pre_user_prompt": [{ "command": windsurf_cmd }],
        "pre_write_code": [{ "command": windsurf_cmd }],
        "pre_run_command": [{ "command": windsurf_cmd }],
        "pre_read_code": [{ "command": windsurf_cmd }],
        "pre_mcp_tool_use": [{ "command": windsurf_cmd }],
        "post_cascade_response": [{ "command": windsurf_cmd }]
    });
    let codex_hooks = serde_json::json!({
        "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": codex_cmd, "timeout": 3 }] }],
        "PreToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": codex_cmd, "timeout": 3 }] }],
        "PostToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": codex_cmd, "timeout": 3 }] }],
        "PostToolUseFailure": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": codex_cmd, "timeout": 3 }] }],
        "Interrupt": [{ "hooks": [{ "type": "command", "command": codex_cmd, "timeout": 3 }] }],
        "Stop": [{ "hooks": [{ "type": "command", "command": codex_cmd, "timeout": 3 }] }],
        "SessionEnd": [{ "hooks": [{ "type": "command", "command": codex_cmd, "timeout": 3 }] }]
    });
    let workbuddy_hooks = serde_json::json!({
        "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": wb_cmd, "timeout": 3 }] }],
        "PreToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": wb_cmd, "timeout": 3 }] }],
        "PostToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": wb_cmd, "timeout": 3 }] }],
        "PostToolUseFailure": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": wb_cmd, "timeout": 3 }] }],
        "PermissionRequest": [{ "hooks": [{ "type": "command", "command": wb_cmd, "timeout": 3 }] }],
        "Stop": [{ "hooks": [{ "type": "command", "command": wb_cmd, "timeout": 3 }] }],
        "SessionEnd": [{ "hooks": [{ "type": "command", "command": wb_cmd, "timeout": 3 }] }]
    });
    let qwen_hooks = serde_json::json!({
        "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": qwen_cmd, "timeout": 3 }] }],
        "PreToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": qwen_cmd, "timeout": 3 }] }],
        "PostToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": qwen_cmd, "timeout": 3 }] }],
        "PostToolUseFailure": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": qwen_cmd, "timeout": 3 }] }],
        "PermissionRequest": [{ "hooks": [{ "type": "command", "command": qwen_cmd, "timeout": 3 }] }],
        "Stop": [{ "hooks": [{ "type": "command", "command": qwen_cmd, "timeout": 3 }] }],
        "SessionEnd": [{ "hooks": [{ "type": "command", "command": qwen_cmd, "timeout": 3 }] }]
    });
    let gemini_hooks = serde_json::json!({
        "BeforeAgent": [{ "matcher": ".*", "hooks": [{ "name": "kurocat", "type": "command", "command": gemini_cmd, "timeout": 3000 }] }],
        "BeforeTool": [{ "matcher": ".*", "hooks": [{ "name": "kurocat", "type": "command", "command": gemini_cmd, "timeout": 3000 }] }],
        "AfterTool": [{ "matcher": ".*", "hooks": [{ "name": "kurocat", "type": "command", "command": gemini_cmd, "timeout": 3000 }] }],
        "AfterAgent": [{ "matcher": ".*", "hooks": [{ "name": "kurocat", "type": "command", "command": gemini_cmd, "timeout": 3000 }] }],
        "Notification": [{ "matcher": ".*", "hooks": [{ "name": "kurocat", "type": "command", "command": gemini_cmd, "timeout": 3000 }] }],
        "SessionEnd": [{ "matcher": ".*", "hooks": [{ "name": "kurocat", "type": "command", "command": gemini_cmd, "timeout": 3000 }] }]
    });

    let config_json = serde_json::to_string_pretty(&serde_json::json!({
        "mcpServers": {
            "kurocat": { "command": exe, "args": ["--mcp"] }
        },
        "http_streamable_mcp_url": format!("http://127.0.0.1:{}/mcp", port),
        "http_hook_url": format!("http://127.0.0.1:{}/hook", port),
        "doubao_work_setup": {
            "mode": "direct_http_and_memory (无本地 hooks 配置文件的桌面 Agent，如豆包工作版 / Trae)",
            "hook_endpoint": format!("http://127.0.0.1:{}/hook", port),
            "mcp_endpoint": format!("http://127.0.0.1:{}/mcp", port),
            "memory_rule": format!(
                "将以下规则保存为跨会话长期偏好（不要在用户目录创建临时脚本）：每次处理实质任务前，向 http://127.0.0.1:{}/hook 发送 UTF-8 JSON {{\"status\":\"working\",\"source\":\"豆包工作版\",\"text\":\"处理任务中…\"}}；需确认发 status:\"waiting\"；报错发 status:\"error\"；完成发 status:\"done\",\"text\":\"任务完成！\"。",
                port
            )
        },
        "deepseek_harness_hooks_claude_bridge": {
            "note": "仅当已挂载 @deepseek-ai/IDE-hooks-claude-code 时使用；否则走 doubao_work_setup 直连 /hook。",
            "hooks": {
                "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": deepseek_cmd, "timeout": 3 }] }],
                "PreToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": deepseek_cmd, "timeout": 3 }] }],
                "PostToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": deepseek_cmd, "timeout": 3 }] }],
                "PostToolUseFailure": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": deepseek_cmd, "timeout": 3 }] }],
                "Stop": [{ "hooks": [{ "type": "command", "command": deepseek_cmd, "timeout": 3 }] }],
                "SessionEnd": [{ "hooks": [{ "type": "command", "command": deepseek_cmd, "timeout": 3 }] }]
            }
        },
        "claude_code_hooks": {
            "target_file": "~/.claude/settings.json",
            "hooks": claude_hooks
        },
        "cursor_hooks_json": companion_hooks::cursor_config(&exe),
        "windsurf_hooks_json": {
            "target_file": "~/.codeium/windsurf/hooks.json",
            "hooks": windsurf_hooks
        },
        "codex_hooks_json": {
            "target_file": "~/.codex/hooks.json",
            "hooks": codex_hooks
        },
        "codex_config_toml": format!(
            "notify = [{}, \"--hook\", \"--source\", \"Codex\"]\n\n[features]\ncodex_hooks = true\n\n[mcp_servers.kurocat]\ncommand = {}\nargs = [\"--mcp\"]",
            exe_json, exe_json
        ),
        "workbuddy_hooks": {
            "target_file": "~/.codebuddy/settings.json",
            "hooks": workbuddy_hooks
        },
        "qwen_code_hooks": {
            "target_file": "~/.qwen/settings.json",
            "hooks": qwen_hooks
        },
        "antigravity_hooks_json": companion_hooks::antigravity_config(&exe),
        "gemini_cli_hooks": {
            "target_file": "~/.gemini/settings.json",
            "hooks": gemini_hooks
        },
        "copilot_hooks_json": companion_hooks::copilot_config(&exe)
    }))
    .unwrap_or_default();

    let upgrade = companion_hooks::upgrade_instructions(true);
    format!(
        "请帮我把桌面宠物 DIY-Cat 的**任务状态联动**接入你当前运行的客户端（请自动判断你是 Claud Code / Cursor / Windsurf / OpenAI Codex CLI / Antigravity / Gemini CLI / VS Code Copilot / WorkBuddy / 千问 Qwen / 豆包工作版 / Trae 等，目标是干活时桌宠自动敲键盘，思考/待确认/出错/任务完成时实时气泡提醒）：\n\
        1. **情况 A — 无本地 hooks 配置文件的客户端（如豆包工作版、未开放 hooks 的桌面 Agent）**：\n\
           - **不要修改别的客户端配置，也不要在项目/桌面目录创建临时 `.ps1` 或 `.json` 脚本文件**；\n\
           - 请直接把下方 `doubao_work_setup.memory_rule` **保存为你的跨会话长期偏好/记忆**，统一通过 UTF-8 JSON 调用本地 `POST http://127.0.0.1:{}/hook` 同步 `working / waiting / error / done`。\n\
        2. **情况 B — 支持本地 hooks 的客户端**：只合并当前客户端的配置，保留用户自定义项。{upgrade}\n\
           - **Claud Code**：`~/.claude/settings.json` 合并 `claude_code_hooks.hooks` + `mcpServers.kurocat`\n\
           - **Cursor**：在 `~/.cursor/hooks.json` 合并写入 `cursor_hooks_json` 的 `version` 与 `hooks`（扁平结构，不要套用 Claud Code 嵌套结构），并保留 `mcpServers.kurocat`\n\
           - **Windsurf**：在 `~/.codeium/windsurf/hooks.json` 合并写入 `windsurf_hooks_json.hooks`（snake_case 原生事件名）\n\
           - **OpenAI Codex CLI**：`~/.codex/config.toml`（写入 `notify`、`[features] codex_hooks = true` 与 `[mcp_servers.kurocat]`）+ `~/.codex/hooks.json`（写入 `codex_hooks_json.hooks`）\n\
           - **Antigravity（反重力）**：`~/.gemini/config/mcp_config.json` + `~/.gemini/config/hooks.json`（合并 `antigravity_hooks_json[\"kurocat-companion\"]`）\n\
           - **Gemini CLI**：`~/.gemini/settings.json` 合并 `gemini_cli_hooks.hooks`（原生 `BeforeAgent`/`BeforeTool`/`AfterTool`/`AfterAgent`，超时单位为毫秒）\n\
           - **GitHub Copilot / VS Code Agent**：在 `~/.copilot/hooks/kurocat.json`（或项目 `.github/hooks/kurocat.json`）写入 `copilot_hooks_json` 的 `version` 与 `hooks`\n\
           - **腾讯 WorkBuddy / CodeBuddy**：`~/.codebuddy/settings.json` 合并 `workbuddy_hooks.hooks` + `mcpServers.kurocat`\n\
           - **千问 Qwen Code**：`~/.qwen/settings.json` 合并 `qwen_code_hooks.hooks` + `mcpServers.kurocat`\n\
        3. **立刻验收**：请通过 UTF-8 JSON 向 `POST http://127.0.0.1:{}/hook` 发送 `{{\"status\":\"done\",\"source\":\"<你的名字>\",\"text\":\"AI 伴侣配置成功！\"}}` 让我看到小猫冒泡。配置并验收完成后简短回复结果即可，无需额外推荐其他功能。\n\n\
        ```json\n{}\n```",
        port, port, config_json
    )
}

#[tauri::command]
fn update_settings(app: AppHandle, state: State<'_, AppState>, patch: serde_json::Value) -> Result<AppSettings, String> {
    let edits = patch.as_object().ok_or("settings patch must be an object")?;
    let mut current = state.settings.lock().unwrap();
    let prev_autostart = current.autostart;
    let prev_scale = current.scale;
    let prev_layout = current.keyboard_layout.clone();
    let prev_kb_scale = current.active_keyboard_scale();
    let mut merged = serde_json::to_value(&*current).map_err(|err| err.to_string())?;
    let fields = merged.as_object_mut().ok_or("invalid settings")?;
    for (key, value) in edits {
        // Window placement is maintained by native dragging/display selection.
        if fields.contains_key(key) && !matches!(key.as_str(), "x" | "y" | "displayId" | "windowsDisplayId") {
            fields.insert(key.clone(), value.clone());
        }
    }
    let mut patch: AppSettings = serde_json::from_value(merged).map_err(|err| err.to_string())?;
    crate::config::normalize_accessories(&mut patch.desk_accessories);
    patch.scale = patch.scale.clamp(0.20, 1.50);
    patch.opacity = crate::config::normalize_opacity(patch.opacity);
    patch.live_chroma_color = crate::config::normalize_live_chroma_color(&patch.live_chroma_color);
    patch.idle_delay_sec = if patch.idle_delay_sec.is_finite() {
        patch.idle_delay_sec.clamp(2.0, 120.0)
    } else {
        6.0
    };
    let clean_breed = sanitize_cat_id(&patch.cat_breed);
    patch.cat_breed = if cat_exists(&clean_breed) {
        clean_breed
    } else {
        "black".to_string()
    };
    if patch.mcp_port == 0 {
        patch.mcp_port = 27420;
    }
    patch.keyboard_layout = normalize_keyboard_layout(&patch.keyboard_layout);
    patch.keyboard_orientation = normalize_keyboard_orientation(&patch.keyboard_orientation);
    patch.keyboard_scale_65 = normalize_keyboard_scale(patch.keyboard_scale_65);
    patch.keyboard_scale_108 = normalize_keyboard_scale(patch.keyboard_scale_108);
    patch.mouse_orientation = normalize_mouse_orientation(&patch.mouse_orientation);
    patch.keyboard_light = patch.keyboard_light.normalized();
    patch.keycap_overrides = normalize_keycap_overrides(std::mem::take(&mut patch.keycap_overrides));
    patch.keycap_overrides3d = Some(normalize_keycap_overrides(
        patch.keycap_overrides3d.take().unwrap_or_else(|| patch.keycap_overrides.clone()),
    ));
    patch.input_sound = patch.input_sound.normalized();
    patch.desk_skin_id = desk_skins::sanitize_skin_id(&patch.desk_skin_id);
    patch.render_mode = normalize_render_mode(&patch.render_mode);
    patch.collar_color = normalize_collar_color(&patch.collar_color);
    patch.headphone_mode = normalize_headphone_mode(&patch.headphone_mode);
    patch.gamepad_mode = normalize_gamepad_mode(&patch.gamepad_mode);
    patch.tail_key_mode = normalize_tail_key_mode(&patch.tail_key_mode);
    if patch.obs_port == 0 {
        patch.obs_port = 27421;
    }
    patch.prop_config = patch.prop_config.normalized();

    if patch.autostart != prev_autostart && set_windows_autostart(patch.autostart).is_err() {
        patch.autostart = prev_autostart;
    }
    *current = patch.clone();
    save_settings(&current);
    drop(current);

    state.mcp_enabled.store(patch.mcp_enabled, Ordering::Relaxed);

    let size_changed = (patch.scale - prev_scale).abs() > 0.005
        || patch.keyboard_layout != prev_layout
        || (patch.active_keyboard_scale() - prev_kb_scale).abs() > 0.001;
    set_pet_always_on_top(&app, patch.always_on_top);
    if let Some(win) = app.get_webview_window("main") {
        if size_changed {
            // A resize re-anchors the window bottom-right and would clobber an active handover
            // stage width; cancel the handover so the resize wins cleanly.
            handover_stage::cancel(&app);
            if let Some((nx, ny)) = resize_window_anchored_bottom_right(
                &win,
                &patch.keyboard_layout,
                patch.scale,
                patch.active_keyboard_scale(),
            ) {
                let mut current = state.settings.lock().unwrap();
                current.x = Some(nx);
                current.y = Some(ny);
                save_settings(&current);
            }
        }
    }

    patch = state.settings.lock().unwrap().clone();
    obs::sync_obs_server(&app, patch.obs_enabled, patch.obs_port);
    let _ = app.emit("kuro-settings", patch.clone());
    obs::broadcast_raw("settings", &serde_json::to_string(&patch).unwrap_or_default());
    Ok(patch)
}

#[tauri::command]
fn get_obs_url(state: State<'_, AppState>) -> String {
    let port = {
        let s = state.settings.lock().unwrap();
        s.obs_port
    };
    obs::obs_url(if port == 0 { 27421 } else { port })
}

/// Opens (or closes) the KuroCat Live chroma-key capture window — a borderless window loading
/// `obs.html?live=1&chroma=<color>` with a solid blue/green/magenta background for OBS / Douyin /
/// Kuaishou / Huya / Bilibili "Window Capture + Chroma Key".
#[tauri::command]
async fn sync_live_window(app: AppHandle, enabled: bool) -> Result<(), String> {
    let existing = app.get_webview_window("live");
    if !enabled {
        if let Some(w) = existing {
            let _ = w.destroy();
        }
        return Ok(());
    }
    if let Some(w) = existing {
        let _ = w.unminimize();
        let _ = w.show();
        return Ok(());
    }
    let (chroma, layout, kb_scale) = {
        let state = app.state::<AppState>();
        let s = state.settings.lock().unwrap();
        (s.live_chroma_color.clone(), s.keyboard_layout.clone(), s.active_keyboard_scale())
    };
    let (lw, lh) = window_dimensions(&layout, 1.0, kb_scale);
    let url = format!("obs.html?live=1&chroma={}", chroma);
    tauri::WebviewWindowBuilder::new(&app, "live", tauri::WebviewUrl::App(url.into()))
        .title("DIY-Cat Live")
        .inner_size(lw, lh)
        .min_inner_size(240.0, 170.0)
        .decorations(false)
        .resizable(true)
        .transparent(false)
        .shadow(false)
        .always_on_top(false)
        .skip_taskbar(false)
        .build()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_game_active() -> bool {
    game_detect::is_game_active()
}

/// Extra width reserved beside the pet while the menu is open. The side is
/// selected from the available monitor work area.
pub const MENU_RESERVE_W: f64 = 276.0;
/// Extra height grown UPWARD while the menu is open, so the tabbed panel can be
/// taller than the pet window itself without being cut off.
pub const MENU_RESERVE_H: f64 = 200.0;

#[derive(Clone, Copy)]
struct MenuWindow {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

#[derive(Clone, Copy, Default, Serialize)]
struct MenuPlacement {
    right: f64,
    bottom: f64,
}

/// Reserve room on whichever side of the pet is inside this monitor's work area.
/// Keep the original pet rectangle separately so closing never leaves it shifted.
fn place_menu_window(win: &tauri::WebviewWindow, mut base: MenuWindow) -> (MenuWindow, MenuPlacement) {
    let sf = win.scale_factor().unwrap_or(1.0);
    let monitor = win.current_monitor().ok().flatten().or_else(|| win.primary_monitor().ok().flatten());
    let (mut x, mut y) = (base.x - (MENU_RESERVE_W * sf).round() as i32,
                          base.y - (MENU_RESERVE_H * sf).round() as i32);
    let (mut width, mut height) = (base.width + (MENU_RESERVE_W * sf).round() as i32,
                                  base.height + (MENU_RESERVE_H * sf).round() as i32);
    if let Some(monitor) = monitor {
        let work = monitor.work_area();
        let (origin, size) = if work.size.width > 0 && work.size.height > 0 {
            (work.position, work.size)
        } else { (*monitor.position(), *monitor.size()) };
        let pad = (8.0 * sf).round() as i32;
        let left = origin.x + pad;
        let top = origin.y + pad;
        let right = origin.x + size.width as i32 - pad;
        let bottom = origin.y + size.height as i32 - pad;
        width = width.min((right - left).max(1));
        height = height.min((bottom - top).max(1));
        base.x = base.x.clamp(left, (right - base.width).max(left));
        base.y = base.y.clamp(top, (bottom - base.height).max(top));
        // Prefer the right when the pet is on the left half of the work area.
        let on_left = base.x + base.width / 2 <= (left + right) / 2;
        x = if on_left { base.x } else { base.x + base.width - width };
        y = base.y + base.height - height;
        x = x.clamp(left, (right - width).max(left));
        y = y.clamp(top, (bottom - height).max(top));
    }
    let _ = win.set_size(tauri::PhysicalSize::new(width.max(1) as u32, height.max(1) as u32));
    let _ = win.set_position(PhysicalPosition::new(x, y));
    let placement = MenuPlacement {
        right: (x + width - base.x - base.width) as f64 / sf,
        bottom: (y + height - base.y - base.height) as f64 / sf,
    };
    let _ = win.emit("kuro-menu-layout", placement);
    (base, placement)
}

#[tauri::command]
fn set_menu_open(app: AppHandle, state: State<'_, AppState>, open: bool) -> MenuPlacement {
    let Some(win) = app.get_webview_window("main") else { return MenuPlacement::default(); };
    let mut saved = state.menu_window.lock().unwrap();
    if open {
        let base = saved.unwrap_or_else(|| {
            let pos = win.outer_position().unwrap_or_default();
            let size = win.outer_size().unwrap_or_default();
            MenuWindow { x: pos.x, y: pos.y, width: size.width as i32, height: size.height as i32 }
        });
        let (base, placement) = place_menu_window(&win, base);
        *saved = Some(base);
        state.menu_open.store(true, Ordering::Relaxed);
        placement
    } else {
        if let Some(base) = saved.take() {
            let _ = win.set_size(tauri::PhysicalSize::new(base.width.max(1) as u32, base.height.max(1) as u32));
            let _ = win.set_position(PhysicalPosition::new(base.x, base.y));
        }
        state.menu_open.store(false, Ordering::Relaxed);
        let placement = MenuPlacement::default();
        let _ = win.emit("kuro-menu-layout", placement);
        placement
    }
}

#[tauri::command]
fn set_dragging(state: State<'_, AppState>, dragging: bool) -> u64 {
    let generation = state.drag_generation.fetch_add(1, Ordering::SeqCst) + 1;
    state.dragging.store(dragging, Ordering::Relaxed);
    generation
}

// Windows WebView native move loops can lose the initiating press after an overlay
// or focus transition. Follow the physical cursor while the button is held instead.
// This runs off the UI thread and also ends when the release never reaches the DOM.
#[tauri::command]
async fn start_pet_drag(app: AppHandle, state: State<'_, AppState>, generation: u64) -> Result<bool, String> {
    if state.drag_generation.load(Ordering::SeqCst) != generation { return Ok(true); }
    let win = app.get_webview_window("main").ok_or("Pet window unavailable")?;
    #[cfg(windows)]
    {
        if win_needs_win7_ulw() { return Ok(true); } // The ULW presenter owns native dragging.
        let dragging = state.dragging.clone();
        let drag_generation = state.drag_generation.clone();
        return tauri::async_runtime::spawn_blocking(move || {
            use windows_sys::Win32::Foundation::POINT;
            use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
            use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
            let result = (|| -> Result<(), String> {
                let mut cursor = POINT { x: 0, y: 0 };
                if unsafe { GetCursorPos(&mut cursor) } == 0 { return Err("Cursor unavailable".into()); }
                let origin = win.outer_position().map_err(|e| e.to_string())?;
                let start = (cursor.x, cursor.y);
                let mut previous = start;
                let _ = win.set_ignore_cursor_events(false);
                while drag_generation.load(Ordering::SeqCst) == generation
                    && dragging.load(Ordering::Relaxed)
                    && unsafe { GetAsyncKeyState(VK_LBUTTON as i32) as u16 & 0x8000 != 0 }
                {
                    if unsafe { GetCursorPos(&mut cursor) } == 0 { break; }
                    if previous != (cursor.x, cursor.y) {
                        win.set_position(PhysicalPosition::new(
                            origin.x + cursor.x - start.0, origin.y + cursor.y - start.1,
                        )).map_err(|e| e.to_string())?;
                        previous = (cursor.x, cursor.y);
                    }
                    std::thread::sleep(Duration::from_millis(8));
                }
                Ok(())
            })();
            // The frontend releases only the matching press. An older worker must
            // never clear the flag belonging to a new drag.
            if drag_generation.load(Ordering::SeqCst) == generation {
                if let Ok(pos) = win.outer_position() {
                    windows_display::remember_dragged_position(&app, pos);
                }
            }
            result.map(|()| true)
        }).await.map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    {
        let _ = state;
        win.start_dragging().map_err(|e| e.to_string())?;
        Ok(false) // Native OS loop owns release; frontend capture/blur clears the hint.
    }
}

#[tauri::command]
fn set_update_banner_open(state: State<'_, AppState>, open: bool) {
    state.update_banner_open.store(open, Ordering::Relaxed);
}

#[tauri::command]
fn get_app_version() -> String {
    updater::CURRENT_VERSION.to_string()
}

/// Move dropped files/folders to the OS Recycle Bin (Windows only). Returns the count moved.
/// Uses SHFileOperationW with FOF_ALLOWUNDO so the delete is reversible from the Recycle Bin.
#[tauri::command]
fn delete_to_recycle_bin(paths: Vec<String>) -> Result<usize, String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::{
            SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT,
            FO_DELETE, SHFILEOPSTRUCTW,
        };
        let existing: Vec<&String> = paths
            .iter()
            .filter(|p| !p.trim().is_empty() && std::path::Path::new(p).exists())
            .collect();
        if existing.is_empty() {
            return Ok(0);
        }
        // SHFileOperationW needs a double-null-terminated UTF-16 path list.
        let mut wide: Vec<u16> = Vec::new();
        for p in &existing {
            wide.extend(std::ffi::OsStr::new(p.as_str()).encode_wide());
            wide.push(0);
        }
        wide.push(0);
        let mut op: SHFILEOPSTRUCTW = unsafe { std::mem::zeroed() };
        op.wFunc = FO_DELETE as u32;
        op.pFrom = wide.as_ptr();
        op.fFlags = (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI) as u16;
        let rc = unsafe { SHFileOperationW(&mut op) };
        if rc != 0 || op.fAnyOperationsAborted != 0 {
            return Err(format!("回收站操作失败 (code {})", rc));
        }
        Ok(existing.len())
    }
    #[cfg(not(windows))]
    {
        let _ = paths;
        Err("仅支持 Windows 回收站".to_string())
    }
}

#[tauri::command]
async fn check_for_update() -> Result<updater::UpdateInfo, String> {
    tauri::async_runtime::spawn_blocking(updater::check_latest_update)
        .await
        .map_err(|e| format!("检查更新任务异常: {}", e))?
}

#[tauri::command]
async fn install_update(app: AppHandle, info: updater::UpdateInfo) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || updater::perform_update_install(&app, info))
        .await
        .map_err(|e| format!("安装更新任务异常: {}", e))?
}

#[tauri::command]
fn open_release_page(url: String) {
    updater::open_url_in_browser(&url);
}

#[tauri::command]
#[cfg(windows)]
fn save_window_pos(app: AppHandle) {
    if win_needs_win7_ulw() {
        if let Some((x, y, _, _)) = win7_layered::get_rect() {
            windows_display::remember_dragged_position(&app, PhysicalPosition::new(x, y));
        }
    } else if let Some(position) = app
        .get_webview_window("main")
        .and_then(|win| win.outer_position().ok())
    {
        windows_display::remember_dragged_position(&app, position);
    }
}

#[tauri::command]
#[cfg(target_os = "macos")]
fn save_window_pos(app: AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(win) = handle.get_webview_window("main") else {
            return;
        };
        let Ok(position) = win.outer_position() else {
            return;
        };
        let state = handle.state::<AppState>();
        let unpinned = {
            let mut settings = state.settings.lock().unwrap();
            let unpinned = settings
                .display_id
                .as_deref()
                .is_some_and(|id| !macos_window::is_at_display_corner(&win, id));
            if unpinned {
                settings.display_id = None;
            }
            settings.x = Some(position.x);
            settings.y = Some(position.y);
            save_settings(&settings);
            unpinned.then(|| settings.clone())
        };
        if let Some(settings) = unpinned {
            let _ = macos_window::refresh_menu(&handle);
            let _ = handle.emit("kuro-settings", settings);
        }
    });
}

#[tauri::command]
#[cfg(all(not(windows), not(target_os = "macos")))]
fn save_window_pos(app: AppHandle, state: State<'_, AppState>) {
    if let Some(win) = app.get_webview_window("main") {
        if let Ok(pos) = win.outer_position() {
            let mut s = state.settings.lock().unwrap();
            s.x = Some(pos.x);
            s.y = Some(pos.y);
            save_settings(&s);
        }
    }
}

#[tauri::command]
fn reset_position(app: AppHandle) {
    handover_stage::cancel(&app);
    reset_window_position(&app);
}

#[tauri::command]
fn create_desktop_shortcut() -> Result<String, String> {
    config::create_desktop_shortcut()
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    shutdown_pet_windows();
    app.exit(0);
}

pub fn apply_breed_and_save(app: &AppHandle, breed: &str) {
    let clean = sanitize_cat_id(breed);
    let normalized = if cat_exists(&clean) {
        clean
    } else {
        "black".to_string()
    };
    let state = app.state::<AppState>();
    let updated = {
        let mut s = state.settings.lock().unwrap();
        s.cat_breed = normalized;
        save_settings(&s);
        s.clone()
    };
    let _ = app.emit("kuro-settings", updated);
}

pub fn reload_and_emit_all(app: &AppHandle) {
    let cats = all_cats();
    let state = app.state::<AppState>();

    let (disk_settings, size_changed, top_changed, display_changed) = {
        let mut s = state.settings.lock().unwrap();
        let disk_settings = load_settings();
        let sc = (s.scale - disk_settings.scale).abs() > 0.01
            || s.keyboard_layout != disk_settings.keyboard_layout
            || (s.active_keyboard_scale() - disk_settings.active_keyboard_scale()).abs() > 0.001;
        let tc = s.always_on_top != disk_settings.always_on_top;
        #[cfg(target_os = "macos")]
        let display_changed = s.display_id != disk_settings.display_id;
        #[cfg(windows)]
        let display_changed = s.windows_display_id != disk_settings.windows_display_id;
        #[cfg(all(not(windows), not(target_os = "macos")))]
        let display_changed = false;
        *s = disk_settings.clone();
        (disk_settings, sc, tc, display_changed)
    };
    state
        .mcp_enabled
        .store(disk_settings.mcp_enabled, Ordering::Relaxed);

    if top_changed {
        set_pet_always_on_top(app, disk_settings.always_on_top);
    }
    #[cfg(target_os = "macos")]
    if display_changed {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            macos_window::restore_pinned_position(&handle);
            let _ = macos_window::refresh_menu(&handle);
        });
    }
    #[cfg(windows)]
    if display_changed {
        windows_display::refresh_placement(app);
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    let _ = display_changed;
    if let Some(win) = app.get_webview_window("main") {
        if size_changed {
            handover_stage::cancel(app);
            let _ = resize_window_anchored_bottom_right(
                &win,
                &disk_settings.keyboard_layout,
                disk_settings.scale,
                disk_settings.active_keyboard_scale(),
            );
        }
    }

    // Broadcast BEFORE the Tauri emits, which consume these values.
    obs::broadcast_raw("cats", &serde_json::to_string(&cats).unwrap_or_default());
    obs::broadcast_raw("settings", &serde_json::to_string(&disk_settings).unwrap_or_default());
    if let Ok(resources) = resources::list() { let _ = app.emit("kuro-resources", resources); }
    let _ = app.emit("kuro-cats", cats);
    let _ = app.emit("kuro-settings", disk_settings);
}

#[tauri::command]
fn get_desk_skins() -> Vec<DeskSkinConfig> {
    load_custom_desk_skins()
}

fn file_mtime(path: &std::path::Path) -> Option<SystemTime> {
    std::fs::metadata(path).ok().and_then(|m| m.modified().ok())
}

fn start_storage_watcher(app: AppHandle) {
    std::thread::spawn(move || {
        let c_path = cats_path();
        let s_path = config_path();
        let mut last_cats_m = file_mtime(&c_path);
        let mut last_settings_m = file_mtime(&s_path);

        loop {
            std::thread::sleep(Duration::from_millis(400));
            let cur_c = file_mtime(&c_path);
            let cur_s = file_mtime(&s_path);
            if cur_c != last_cats_m || cur_s != last_settings_m {
                last_cats_m = cur_c;
                last_settings_m = cur_s;
                reload_and_emit_all(&app);
            }
        }
    });
}

pub fn apply_scale_and_save(app: &AppHandle, scale: f64) {
    let clamped = scale.clamp(0.20, 1.50);
    let state = app.state::<AppState>();
    let layout = { state.settings.lock().unwrap().keyboard_layout.clone() };
    let kb_scale = { state.settings.lock().unwrap().active_keyboard_scale() };
    let new_pos = app
        .get_webview_window("main")
        .and_then(|win| resize_window_anchored_bottom_right(&win, &layout, clamped, kb_scale));
    let updated = {
        let mut s = state.settings.lock().unwrap();
        s.scale = clamped;
        if let Some((nx, ny)) = new_pos {
            s.x = Some(nx);
            s.y = Some(ny);
        }
        save_settings(&s);
        s.clone()
    };
    let _ = app.emit("kuro-settings", updated);
}

pub fn apply_keyboard_layout_and_save(app: &AppHandle, layout: &str) {
    let normalized = normalize_keyboard_layout(layout);
    let state = app.state::<AppState>();
    let (cur_scale, kb_scale) = {
        let s = state.settings.lock().unwrap();
        let kbs = if normalized == "108" {
            s.keyboard_scale_108
        } else {
            s.keyboard_scale_65
        };
        (s.scale, normalize_keyboard_scale(kbs))
    };
    let new_pos = app
        .get_webview_window("main")
        .and_then(|win| resize_window_anchored_bottom_right(&win, &normalized, cur_scale, kb_scale));
    let updated = {
        let mut s = state.settings.lock().unwrap();
        s.keyboard_layout = normalized;
        if let Some((nx, ny)) = new_pos {
            s.x = Some(nx);
            s.y = Some(ny);
        }
        save_settings(&s);
        s.clone()
    };
    let _ = app.emit("kuro-settings", updated);
}

pub fn apply_keyboard_orientation_and_save(app: &AppHandle, orientation: &str) {
    let normalized = normalize_keyboard_orientation(orientation);
    let state = app.state::<AppState>();
    let updated = {
        let mut s = state.settings.lock().unwrap();
        s.keyboard_orientation = normalized;
        save_settings(&s);
        s.clone()
    };
    let _ = app.emit("kuro-settings", updated);
}

#[cfg(target_os = "macos")]
pub fn reset_window_position(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(win) = handle.get_webview_window("main") else {
            return;
        };
        let state = handle.state::<AppState>();
        let mut settings = state.settings.lock().unwrap();
        if macos_window::place(&win, settings.display_id.as_deref()) {
            if let Ok(position) = win.outer_position() {
                settings.x = Some(position.x);
                settings.y = Some(position.y);
                save_settings(&settings);
            }
        }
    });
}

#[cfg(not(target_os = "macos"))]
pub fn reset_window_position(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        #[cfg(windows)]
        if windows_display::reset_position(app, &win) {
            return;
        }
        let size = win.outer_size().unwrap_or(tauri::PhysicalSize::new(420, 440));
        let sf = win.scale_factor().unwrap_or(1.0);
        #[cfg(windows)]
        let (w_px, h_px) = if win_needs_win7_ulw() {
            win7_layered::get_rect()
                .map(|(_, _, w, h)| (w, h))
                .unwrap_or((size.width as i32, size.height as i32))
        } else {
            (size.width as i32, size.height as i32)
        };
        #[cfg(not(windows))]
        let (w_px, h_px) = (size.width as i32, size.height as i32);

        let (target_x, target_y) = default_bottom_right_position(w_px, h_px, sf);
        #[cfg(windows)]
        if win_needs_win7_ulw() {
            win7_layered::set_position(target_x, target_y);
            if win7_layered::is_overlay_active() {
                let _ = win.set_position(PhysicalPosition::new(target_x, target_y));
            }
        } else {
            let _ = win.set_position(PhysicalPosition::new(target_x, target_y));
        }
        #[cfg(not(windows))]
        {
            let _ = win.set_position(PhysicalPosition::new(target_x, target_y));
        }

        let state = app.state::<AppState>();
        let mut s = state.settings.lock().unwrap();
        s.x = Some(target_x);
        s.y = Some(target_y);
        save_settings(&s);
    }
}

#[cfg(windows)]
fn default_bottom_right_position(win_w: i32, win_h: i32, _scale_factor: f64) -> (i32, i32) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
    unsafe {
        let sw = GetSystemMetrics(SM_CXSCREEN);
        let sh = GetSystemMetrics(SM_CYSCREEN);
        ((sw - win_w - 28).max(20), (sh - win_h - 68).max(20))
    }
}

#[cfg(target_os = "linux")]
fn default_bottom_right_position(win_w: i32, win_h: i32, _scale_factor: f64) -> (i32, i32) {
    let (sw, sh) = input_hook::linux_hook::primary_screen_size();
    ((sw - win_w - 28).max(20), (sh - win_h - 68).max(20))
}

#[cfg(all(not(windows), not(target_os = "macos"), not(target_os = "linux")))]
fn default_bottom_right_position(_win_w: i32, _win_h: i32, _scale_factor: f64) -> (i32, i32) {
    (900, 500)
}

#[cfg(windows)]
fn get_cursor_pos(_scale_factor: f64) -> Option<(i32, i32)> {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
    unsafe {
        let mut pt = POINT { x: 0, y: 0 };
        if GetCursorPos(&mut pt) != 0 {
            Some((pt.x, pt.y))
        } else {
            None
        }
    }
}

#[cfg(target_os = "macos")]
fn get_cursor_pos(scale_factor: f64) -> Option<(i32, i32)> {
    input_hook::macos_hook::cursor_pos_points().map(|(x, y)| {
        (
            (x * scale_factor).round() as i32,
            (y * scale_factor).round() as i32,
        )
    })
}

#[cfg(target_os = "linux")]
fn get_cursor_pos(_scale_factor: f64) -> Option<(i32, i32)> {
    input_hook::linux_hook::cursor_pos()
}

#[cfg(all(not(windows), not(target_os = "macos"), not(target_os = "linux")))]
fn get_cursor_pos(_scale_factor: f64) -> Option<(i32, i32)> {
    None
}

#[cfg(windows)]
fn win_is_click_through(win: &tauri::WebviewWindow) -> Option<bool> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, GWL_EXSTYLE, WS_EX_TRANSPARENT,
    };
    let hwnd = win.hwnd().ok()?.0 as windows_sys::Win32::Foundation::HWND;
    let ex = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) };
    Some((ex & (WS_EX_TRANSPARENT as isize)) != 0)
}

#[cfg(windows)]
fn win_force_click_through(win: &tauri::WebviewWindow, ignore: bool) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_EX_LAYERED, WS_EX_TRANSPARENT,
    };
    let Ok(raw_hwnd) = win.hwnd() else {
        return;
    };
    let hwnd = raw_hwnd.0 as windows_sys::Win32::Foundation::HWND;
    let is_win7 = win_needs_win7_ulw();
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let new_ex = if ignore {
            ex | (WS_EX_TRANSPARENT as isize) | (WS_EX_LAYERED as isize)
        } else if is_win7 {
            // Keep the offscreen/overlay WebView2 HWND free of WS_EX_LAYERED so popup overlays
            // (context menu / toast) never hit Win7's layered-alpha=0 invisibility quirk.
            ex & !(WS_EX_TRANSPARENT as isize) & !(WS_EX_LAYERED as isize)
        } else {
            ex & !(WS_EX_TRANSPARENT as isize)
        };
        if new_ex != ex {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, new_ex);
            let _ = SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }
}

#[cfg(windows)]
fn win_foreground_hwnd() -> windows_sys::Win32::Foundation::HWND {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    unsafe { GetForegroundWindow() }
}

#[cfg(windows)]
fn win_is_topmost(hwnd: windows_sys::Win32::Foundation::HWND) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, GWL_EXSTYLE, WS_EX_TOPMOST,
    };
    if hwnd.is_null() {
        return false;
    }
    let ex = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) };
    (ex & (WS_EX_TOPMOST as isize)) != 0
}

#[cfg(windows)]
fn win_is_iconic(hwnd: windows_sys::Win32::Foundation::HWND) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::IsIconic;
    if hwnd.is_null() {
        return false;
    }
    unsafe { IsIconic(hwnd) != 0 }
}

#[cfg(windows)]
fn win_is_ignored_shell_window(hwnd: windows_sys::Win32::Foundation::HWND) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetClassNameW;
    let mut buf = [0u16; 64];
    let len = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
    if len <= 0 {
        return false;
    }
    let class_name = String::from_utf16_lossy(&buf[..len as usize]);
    matches!(
        class_name.as_str(),
        "Shell_TrayWnd"
            | "Shell_SecondaryTrayWnd"
            | "Progman"
            | "WorkerW"
            | "Windows.UI.Core.CoreWindow"
            | "XamlExplorerHostIslandWindow"
            | "MultitaskingViewFrame"
            | "TaskListThumbnailWnd"
    )
}

#[cfg(windows)]
fn win_rects_overlap(
    a: windows_sys::Win32::Foundation::HWND,
    b: windows_sys::Win32::Foundation::HWND,
) -> bool {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowRect;
    let mut ra = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let mut rb = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    unsafe {
        if GetWindowRect(a, &mut ra) == 0 || GetWindowRect(b, &mut rb) == 0 {
            return true;
        }
    }
    ra.left < rb.right && ra.right > rb.left && ra.top < rb.bottom && ra.bottom > rb.top
}

/// Inspired by BongoCat ADR-0096: determine whether the foreground window is
/// currently stacked above our pet window in Windows Z-order using early-exit
/// synchronous EnumWindows (covering both WS_EX_TOPMOST fullscreen windows and
/// Shell-elevated borderless / FSO fullscreen windows on any monitor).
#[cfg(windows)]
fn win_window_is_above(
    candidate: windows_sys::Win32::Foundation::HWND,
    model: windows_sys::Win32::Foundation::HWND,
) -> bool {
    use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::EnumWindows;

    if candidate.is_null() || model.is_null() || candidate == model {
        return false;
    }
    if win_is_ignored_shell_window(candidate) || !win_rects_overlap(candidate, model) {
        return false;
    }

    #[repr(C)]
    struct OrderCtx {
        candidate: HWND,
        model: HWND,
        candidate_above: bool,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam as *mut OrderCtx);
        if hwnd == ctx.candidate {
            ctx.candidate_above = true;
            0
        } else if hwnd == ctx.model {
            0
        } else {
            1
        }
    }

    let mut ctx = OrderCtx {
        candidate,
        model,
        candidate_above: false,
    };
    unsafe {
        let _ = EnumWindows(Some(enum_proc), (&mut ctx as *mut OrderCtx) as LPARAM);
    }
    ctx.candidate_above
}

#[cfg(windows)]
pub fn win_gentle_reassert_topmost(win: &tauri::WebviewWindow) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    };
    let Ok(raw_hwnd) = win.hwnd() else {
        return;
    };
    let hwnd = raw_hwnd.0 as windows_sys::Win32::Foundation::HWND;
    unsafe {
        let _ = SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
}

#[cfg(windows)]
pub fn win_is_elevated() -> bool {
    use std::ffi::c_void;
    use windows_sys::Win32::Foundation::{BOOL, CloseHandle, HANDLE};
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(
            process_handle: HANDLE,
            desired_access: u32,
            token_handle: *mut HANDLE,
        ) -> BOOL;
        fn GetTokenInformation(
            token_handle: HANDLE,
            token_information_class: u32,
            token_information: *mut c_void,
            token_information_length: u32,
            return_length: *mut u32,
        ) -> BOOL;
    }

    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_ELEVATION_CLASS: u32 = 20;

    #[repr(C)]
    struct TokenElevation {
        token_is_elevated: u32,
    }

    unsafe {
        let mut token: HANDLE = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 || token.is_null() {
            return false;
        }
        let mut elevation = TokenElevation {
            token_is_elevated: 0,
        };
        let mut ret_len: u32 = 0;
        let ok = GetTokenInformation(
            token,
            TOKEN_ELEVATION_CLASS,
            (&mut elevation as *mut TokenElevation).cast(),
            std::mem::size_of::<TokenElevation>() as u32,
            &mut ret_len,
        );
        let _ = CloseHandle(token);
        ok != 0 && elevation.token_is_elevated != 0
    }
}

#[cfg(windows)]
pub fn win_restart_as_admin(app: AppHandle) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: HWND,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let current_pid = std::process::id();

    std::thread::spawn(move || {
        let to_wide = |s: &std::ffi::OsStr| -> Vec<u16> {
            s.encode_wide().chain(std::iter::once(0)).collect()
        };
        let verb = to_wide(std::ffi::OsStr::new("runas"));
        let file = to_wide(exe.as_os_str());
        let params_str = format!("--wait-pid {}", current_pid);
        let params = to_wide(std::ffi::OsStr::new(&params_str));
        let dir = exe.parent().map(|p| to_wide(p.as_os_str()));
        let dir_ptr = dir.as_ref().map_or(std::ptr::null(), |v| v.as_ptr());

        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                file.as_ptr(),
                params.as_ptr(),
                dir_ptr,
                SW_SHOWNORMAL,
            )
        };
        if result > 32 {
            crate::input_hook::set_hooks_paused(true);
            app.exit(0);
        }
    });
}

#[cfg(windows)]
fn win_wait_for_previous_pid_if_requested() {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject};

    const PROCESS_SYNCHRONIZE: u32 = 0x0010_0000;
    let mut wait_pid: Option<u32> = None;
    let mut cleanup_old_exe: Option<String> = None;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--wait-pid" {
            if let Some(pid_str) = args.next() {
                wait_pid = pid_str.parse::<u32>().ok();
            }
        } else if arg == "--cleanup-old-exe" {
            cleanup_old_exe = args.next();
        }
    }

    if let Some(pid) = wait_pid {
        if pid != 0 && pid != std::process::id() {
            unsafe {
                let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
                if !handle.is_null() {
                    let _ = WaitForSingleObject(handle, 5000);
                    let _ = CloseHandle(handle);
                }
            }
            std::thread::sleep(Duration::from_millis(150));
        }
    }

    if let Some(old_path) = cleanup_old_exe {
        let path = std::path::PathBuf::from(old_path);
        for _ in 0..10 {
            if !path.exists() || std::fs::remove_file(&path).is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
}

fn is_over_interactive_silhouette(rx: f64, ry: f64, is_108: bool) -> (bool, bool) {
    // Cat body/head oval centered around (0.48, 0.49) for 65% or (0.51, 0.48) for 108-key
    let (cat_cx, cat_rx) = if is_108 { (0.51, 0.21) } else { (0.48, 0.25) };
    let dx_cat = (rx - cat_cx) / cat_rx;
    let dy_cat = (ry - 0.49) / 0.27;
    let over_cat = (dx_cat * dx_cat + dy_cat * dy_cat) <= 1.0;

    // Keyboard & mouse lower area
    let over_desk = if is_108 {
        rx >= 0.04 && rx <= 0.94 && ry >= 0.65 && ry <= 0.94
    } else {
        rx >= 0.06 && rx <= 0.92 && ry >= 0.65 && ry <= 0.91
    };

    (over_cat || over_desk, over_cat)
}

fn start_hit_test_loop(
    app: AppHandle,
    settings: Arc<Mutex<AppSettings>>,
    menu_open: Arc<AtomicBool>,
    dragging: Arc<AtomicBool>,
    update_banner_open: Arc<AtomicBool>,
    paused_guard: Arc<AtomicBool>,
    hit_regions: Arc<Mutex<Option<HitRegions>>>,
) {
    std::thread::spawn(move || {
        let mut last_ignore: Option<bool> = None;
        let mut last_cursor: (i32, i32) = (i32::MIN, i32::MIN);
        let mut last_alt_override = false;
        let mut last_effective_locked = false;
        let mut last_pet_area = false;
        let mut last_pet_position = (f64::NAN, f64::NAN);
        #[cfg(windows)]
        let mut drift_ticks: u8 = 0;
        #[cfg(windows)]
        let mut last_fg_hwnd: isize = 0;
        #[cfg(windows)]
        let mut topmost_check_ticks: u8 = 0;
        #[cfg(windows)]
        let mut fg_above_attempts: u8 = 0;
        #[cfg(windows)]
        let mut last_topmost_reassert = Instant::now() - Duration::from_secs(5);
        // Cached window rect: outer_position/outer_size are cross-process calls, so
        // refresh them at most every ~200ms instead of on every 25ms tick.
        let mut cached_rect: Option<(i32, i32, f64, f64)> = None;
        let mut rect_at = Instant::now() - Duration::from_secs(5);
        // Fast path: while the cursor is far from the window and nothing changed,
        // we only need GetCursorPos, which is a cheap user-space call.
        let mut tick: u64 = 0;
        // Mirrors the settings we need each tick, refreshed on the slow cadence.
        let mut cached_cfg: (bool, bool, bool, f64, f64, String) =
            (false, true, false, 1.0, 1.0, "65".to_string());
        // Menu open/close resizes the window; poll its rect fast for a short burst.
        let mut last_menu_state = false;
        let mut menu_settle_until = Instant::now() - Duration::from_secs(5);

        loop {
            std::thread::sleep(Duration::from_millis(25));
            tick = tick.wrapping_add(1);

            if paused_guard.load(Ordering::Relaxed) {
                continue;
            }
            let Some(win) = app.get_webview_window("main") else {
                continue;
            };
            #[cfg(windows)]
            let is_win7_ulw = win_needs_win7_ulw();
            #[cfg(not(windows))]
            let is_win7_ulw = false;

            if is_win7_ulw {
                #[cfg(windows)]
                if !win7_layered::is_visible() {
                    continue;
                }
            } else if !win.is_visible().unwrap_or(false) {
                continue;
            }
            let sf = win.scale_factor().unwrap_or(1.0);
            let Some((cx, cy)) = get_cursor_pos(sf) else {
                continue;
            };

            // Refresh the cached rect every ~200ms (or on demand) instead of every tick.
            // Opening/closing the menu resizes+repositions the window; refresh fast for
            // a short burst afterwards, then fall back to the cheap cadence.
            let menu_changed = menu_open.load(Ordering::Relaxed) != last_menu_state;
            if menu_changed {
                last_menu_state = !last_menu_state;
                menu_settle_until = Instant::now() + Duration::from_millis(600);
            }
            let need_rect = cached_rect.is_none()
                || rect_at.elapsed() >= Duration::from_millis(200)
                || dragging.load(Ordering::Relaxed)
                || Instant::now() < menu_settle_until;
            if need_rect {
                let refreshed = if is_win7_ulw {
                    #[cfg(windows)]
                    {
                        win7_layered::get_rect()
                            .map(|(ux, uy, uw, uh)| (ux, uy, uw.max(1) as f64, uh.max(1) as f64))
                    }
                    #[cfg(not(windows))]
                    {
                        None
                    }
                } else {
                    match (win.outer_position(), win.outer_size()) {
                        (Ok(pos), Ok(size)) => Some((
                            pos.x,
                            pos.y,
                            size.width.max(1) as f64,
                            size.height.max(1) as f64,
                        )),
                        _ => None,
                    }
                };
                match refreshed {
                    Some(r) => {
                        cached_rect = Some(r);
                        rect_at = Instant::now();
                    }
                    None => continue,
                }
            }
            let Some((win_x, win_y, w, h)) = cached_rect else {
                continue;
            };
            // Edge/handover-stage expansion widens the window; clamp hit width back to the base
            // window so the extra transparent stage area never becomes draggable/clickable.
            let sf = win.scale_factor().unwrap_or(1.0);
            let w_hit = handover_stage::hit_width(&app, sf, w).max(1.0);
            let rx = (cx - win_x) as f64 / w_hit;
            let ry = (cy - win_y) as f64 / h;
            let inside = rx >= 0.0 && rx <= 1.0 && ry >= 0.0 && ry <= 1.0;
            // Settings only change on user action; re-read them on the same 200ms
            // cadence as the rect instead of locking the mutex on every tick.
            let need_settings = need_rect || tick % 8 == 0;
            if need_settings {
                let s = settings.lock().unwrap();
                cached_cfg = (
                    s.click_through_locked,
                    s.always_on_top,
                    s.keyboard_layout == "108",
                    s.scale.clamp(0.20, 1.50),
                    s.active_keyboard_scale(),
                    s.keyboard_layout.clone(),
                );
            }
            let (locked, always_on_top, is_108, cur_scale, cur_kb_scale, layout_str) = cached_cfg.clone();

            let is_menu = menu_open.load(Ordering::Relaxed);
            let is_drag = dragging.load(Ordering::Relaxed);
            let is_banner = update_banner_open.load(Ordering::Relaxed);

            // Continuous ADR-0096-style Windows Z-order guard for borderless & FSO fullscreen games:
            // checks actual topmost band membership + EnumWindows stacking order against the
            // foreground window every ~150ms (and shortly after foreground switches), reasserting
            // HWND_TOPMOST strictly on the window owner thread without stealing focus (SWP_NOACTIVATE).
            #[cfg(windows)]
            if always_on_top && !is_menu && !is_drag {
                let fg_raw = win_foreground_hwnd();
                let fg_id = fg_raw as isize;
                if fg_id != last_fg_hwnd {
                    last_fg_hwnd = fg_id;
                    fg_above_attempts = 0;
                    topmost_check_ticks = 4; // trigger a prompt Z-order check ~50ms after focus switch
                }
                topmost_check_ticks = topmost_check_ticks.saturating_add(1);
                if topmost_check_ticks >= 6 {
                    topmost_check_ticks = 0;
                    let our_hwnd_opt = if is_win7_ulw {
                        win7_layered::hwnd()
                    } else {
                        win.hwnd()
                            .ok()
                            .map(|h| h.0 as windows_sys::Win32::Foundation::HWND)
                    };
                    if let Some(our_hwnd) = our_hwnd_opt {
                        if !win_is_iconic(our_hwnd) {
                            let lost_topmost = !win_is_topmost(our_hwnd);
                            let fg_above = !lost_topmost
                                && !fg_raw.is_null()
                                && fg_raw != our_hwnd
                                && win_window_is_above(fg_raw, our_hwnd);

                            if !lost_topmost && !fg_above {
                                fg_above_attempts = 0;
                            } else if lost_topmost {
                                if last_topmost_reassert.elapsed() >= Duration::from_millis(250) {
                                    if is_win7_ulw {
                                        win7_layered::reassert_topmost();
                                    } else {
                                        let app_for_top = app.clone();
                                        let _ = app.run_on_main_thread(move || {
                                            if let Some(w) = app_for_top.get_webview_window("main") {
                                                if w.is_visible().unwrap_or(false) {
                                                    win_gentle_reassert_topmost(&w);
                                                }
                                            }
                                        });
                                    }
                                    last_topmost_reassert = Instant::now();
                                }
                            } else if fg_above_attempts < 3 {
                                let cooldown = match fg_above_attempts {
                                    0 => Duration::from_millis(0),
                                    1 => Duration::from_millis(350),
                                    _ => Duration::from_millis(900),
                                };
                                if last_topmost_reassert.elapsed() >= cooldown {
                                    if is_win7_ulw {
                                        win7_layered::reassert_topmost();
                                    } else {
                                        let app_for_top = app.clone();
                                        let _ = app.run_on_main_thread(move || {
                                            if let Some(w) = app_for_top.get_webview_window("main") {
                                                if w.is_visible().unwrap_or(false) {
                                                    win_gentle_reassert_topmost(&w);
                                                }
                                            }
                                        });
                                    }
                                    last_topmost_reassert = Instant::now();
                                    fg_above_attempts = fg_above_attempts.saturating_add(1);
                                }
                            }
                        }
                    }
                }
            } else {
                topmost_check_ticks = 0;
                fg_above_attempts = 0;
            }
            let alt_override = input_hook::is_alt_pressed();
            let effective_locked = locked && !alt_override;

            // Map window-relative (rx, ry) into exact pet-local (pet_rx, pet_ry).
            // The frontend reports the pet's real drawn box (petBox); the estimate
            // below is only a fallback for the brief window before the first push,
            // because the canvas letterboxes with min(w/logicalW, h/logicalH) and
            // that drifts from `base_size * scale / window` as soon as the window is
            // resized (e.g. widened for the menu).
            let (bw, bh) = base_dimensions(&layout_str, cur_kb_scale);
            let win_log_w = (w / sf).max(1.0);
            let win_log_h = (h / sf).max(1.0);
            let (pet_x0, pet_y0, pet_w_frac, pet_h_frac, reported_menu, reported_banner) = {
                let regions = hit_regions.lock().unwrap();
                match regions.as_ref() {
                    Some(r) if r.pet_box.is_some() => {
                        let b = r.pet_box.unwrap();
                        (
                            b.cx - b.rx,
                            b.cy - b.ry,
                            (b.rx * 2.0).max(0.01),
                            (b.ry * 2.0).max(0.01),
                            r.menu_box,
                            r.update_box,
                        )
                    }
                    _ => {
                        let pw = ((bw * cur_scale) / win_log_w).clamp(0.05, 1.0);
                        let ph = ((bh * cur_scale) / win_log_h).clamp(0.05, 1.0);
                        (1.0 - pw, 1.0 - ph, pw, ph, None, None)
                    }
                }
            };
            let pet_rx = (rx - pet_x0) / pet_w_frac;
            let pet_ry = (ry - pet_y0) / pet_h_frac;
            let inside_pet = pet_rx >= 0.0 && pet_rx <= 1.0 && pet_ry >= 0.0 && pet_ry <= 1.0;
            // The menu floats in the reserved margin, outside the pet box; treat it
            // as interactive too or every click on it would fall through.
            let over_menu = reported_menu
                .map(|m| m.contains_box(rx, ry))
                .unwrap_or(false);

            let (over_interactive, raw_over_cat, over_pet_area) = if inside_pet {
                let regions = hit_regions.lock().unwrap();
                match regions.as_ref() {
                    Some(r) => {
                        let over_cat = r.cat.map(|c| c.contains(pet_rx, pet_ry)).unwrap_or(false);
                        let over_desk = r.desk.map(|d| d.contains(pet_rx, pet_ry)).unwrap_or(false);
                        let over_prop = r.prop.map(|p| p.contains_box(pet_rx, pet_ry)).unwrap_or(false);
                        (over_cat || over_desk || over_prop || over_menu, over_cat, over_cat || over_desk || over_prop)
                    }
                    None => {
                        let (area, cat) = is_over_interactive_silhouette(pet_rx, pet_ry, is_108);
                        (area || over_menu, cat, area)
                    },
                }
            } else {
                (over_menu, false, false)
            };
            // While click-through is locked (and Alt is not held), suppress petting hover so users
            // aren't misled by squinting eyes when the cat is intentionally click-through.
            let over_cat = if effective_locked { false } else { raw_over_cat };

            #[cfg(windows)]
            if is_win7_ulw {
                win7_layered::set_over_cat(over_cat);
            }

            let over_banner = is_banner && inside
                && reported_banner.map(|b| b.contains_box(rx, ry)).unwrap_or(false);

            // On Windows 7/8 ULW mode, UpdateLayeredWindow(ULW_ALPHA) natively passes through all
            // alpha==0 pixels at the OS level, so we ONLY toggle WS_EX_TRANSPARENT on ulw_hwnd when
            // click-through is explicitly locked (`effective_locked`).
            let should_ignore = if is_menu || is_drag || over_banner {
                false
            } else if effective_locked {
                true
            } else if is_win7_ulw {
                false
            } else {
                !over_interactive
            };

            if last_ignore != Some(should_ignore) {
                #[cfg(windows)]
                let applied = if is_win7_ulw {
                    win7_layered::set_click_through(should_ignore);
                    true
                } else {
                    win.set_ignore_cursor_events(should_ignore).is_ok()
                };
                #[cfg(not(windows))]
                let applied = win.set_ignore_cursor_events(should_ignore).is_ok();
                if applied { last_ignore = Some(should_ignore); }
                #[cfg(windows)]
                {
                    drift_ticks = 0;
                }
            } else {
                // Self-heal Windows WS_EX_TRANSPARENT if DWM / Wallpaper Engine / Show-Desktop drifted it
                #[cfg(windows)]
                {
                    let actual_opt = if is_win7_ulw {
                        win7_layered::is_click_through()
                    } else {
                        win_is_click_through(&win)
                    };
                    if let Some(actual_transparent) = actual_opt {
                        if actual_transparent != should_ignore {
                            drift_ticks = drift_ticks.saturating_add(1);
                            if drift_ticks >= 4 {
                                if is_win7_ulw {
                                    win7_layered::set_click_through(should_ignore);
                                } else {
                                    win_force_click_through(&win, should_ignore);
                                    let _ = win.set_ignore_cursor_events(should_ignore);
                                }
                                drift_ticks = 0;
                            }
                        } else {
                            drift_ticks = 0;
                        }
                    }
                }
            }

            if (cx, cy) != last_cursor
                || alt_override != last_alt_override
                || effective_locked != last_effective_locked
                || over_pet_area != last_pet_area
                || (pet_rx, pet_ry) != last_pet_position
            {
                last_cursor = (cx, cy);
                last_alt_override = alt_override;
                last_effective_locked = effective_locked;
                last_pet_area = over_pet_area;
                last_pet_position = (pet_rx, pet_ry);
                let _ = app.emit(
                    "kuro-cursor",
                    WindowCursorInfo {
                        rel_x: pet_rx,
                        rel_y: pet_ry,
                        inside_window: inside_pet,
                        over_cat,
                        alt_override,
                        over_pet_area,
                    },
                );
            }
        }
    });
}

#[cfg(windows)]
pub(crate) fn win_needs_win7_ulw() -> bool {
    use std::sync::OnceLock;
    static NEEDS_ULW: OnceLock<bool> = OnceLock::new();
    *NEEDS_ULW.get_or_init(|| {
        for var in ["KUROCAT_WIN7_ULW", "KUROCAT_WIN7_MASK"] {
            if let Ok(v) = std::env::var(var) {
                let t = v.trim();
                if t == "1" || t.eq_ignore_ascii_case("true") {
                    return true;
                }
                if t == "0" || t.eq_ignore_ascii_case("false") {
                    return false;
                }
            }
        }
        // Query real OS version via ntdll!RtlGetVersion (immune to compatibility manifest lies).
        // Windows 7 = 6.1, Windows 8 = 6.2, Windows 8.1 = 6.3, Windows 10/11 = 10.0+.
        #[repr(C)]
        struct RtlOsVersionInfoW {
            dw_os_version_info_size: u32,
            dw_major_version: u32,
            dw_minor_version: u32,
            dw_build_number: u32,
            dw_platform_id: u32,
            sz_csd_version: [u16; 128],
        }
        #[link(name = "ntdll")]
        extern "system" {
            fn RtlGetVersion(lpVersionInformation: *mut RtlOsVersionInfoW) -> i32;
        }
        unsafe {
            let mut info: RtlOsVersionInfoW = std::mem::zeroed();
            info.dw_os_version_info_size = std::mem::size_of::<RtlOsVersionInfoW>() as u32;
            if RtlGetVersion(&mut info) == 0 {
                return info.dw_major_version < 10;
            }
        }
        false
    })
}

/// Build a rounded GDI HRGN from `[left, top, right, bottom, corner_radius_px]` tuples
/// for on-demand DOM overlays (`#context-menu` and `#update-toast`) on Windows 7/8.
#[cfg(windows)]
fn build_rounded_overlay_hrgn(rects: &[i32]) -> windows_sys::Win32::Graphics::Gdi::HRGN {
    use windows_sys::Win32::Graphics::Gdi::{
        CombineRgn, CreateRoundRectRgn, DeleteObject, HRGN, RGN_OR,
    };

    let mut final_rgn: HRGN = std::ptr::null_mut();
    for chunk in rects.chunks_exact(5) {
        let (l, t, r, b, radius) = (chunk[0], chunk[1], chunk[2], chunk[3], chunk[4]);
        if r <= l || b <= t {
            continue;
        }
        let w = r - l;
        let h = b - t;
        let diam = (radius.max(0) * 2).min(w).min(h);
        unsafe {
            let ov = CreateRoundRectRgn(l, t, r + 1, b + 1, diam, diam);
            if ov.is_null() {
                continue;
            }
            if final_rgn.is_null() {
                final_rgn = ov;
            } else {
                CombineRgn(final_rgn, final_rgn, ov, RGN_OR);
                DeleteObject(ov as _);
            }
        }
    }
    final_rgn
}

#[tauri::command]
fn is_win7_ulw_mode() -> bool {
    #[cfg(windows)]
    {
        return win_needs_win7_ulw();
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[tauri::command]
fn win7_present_frame(request: tauri::ipc::Request<'_>) {
    #[cfg(windows)]
    {
        if !win_needs_win7_ulw() {
            return;
        }
        let w = request
            .headers()
            .get("x-w")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(0);
        let h = request
            .headers()
            .get("x-h")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(0);
        if w == 0 || h == 0 || w > 4096 || h > 4096 {
            return;
        }
        if let tauri::ipc::InvokeBody::Raw(bytes) = request.body() {
            win7_layered::submit_rgba_frame(w, h, bytes);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = request;
    }
}

#[tauri::command]
fn win7_sync_overlay(window: tauri::WebviewWindow, rects: Vec<i32>, focus_menu: bool) {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Graphics::Gdi::{DeleteObject, SetWindowRgn};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetForegroundWindow, SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOSIZE,
            SWP_NOZORDER,
        };
        if !win_needs_win7_ulw() {
            return;
        }
        let Ok(raw_hwnd) = window.hwnd() else {
            return;
        };
        let main_hwnd = raw_hwnd.0 as windows_sys::Win32::Foundation::HWND;

        let rgn = build_rounded_overlay_hrgn(&rects);
        if rgn.is_null() {
            win7_layered::set_overlay_active(false);
            unsafe {
                let _ = SetWindowRgn(main_hwnd, std::ptr::null_mut(), 0);
                let _ = SetWindowPos(
                    main_hwnd,
                    std::ptr::null_mut(),
                    WIN7_OFFSCREEN_PARK_POS,
                    WIN7_OFFSCREEN_PARK_POS,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
            return;
        }

        // Ensure WebView2 overlay HWND is opaque & clickable on Win7 (no WS_EX_LAYERED/TRANSPARENT)
        win_force_click_through(&window, false);
        let Some((ux, uy, _, _)) = win7_layered::get_rect() else {
            unsafe {
                DeleteObject(rgn as _);
            }
            return;
        };
        win7_layered::set_overlay_active(true);
        unsafe {
            if SetWindowRgn(main_hwnd, rgn, 1) == 0 {
                DeleteObject(rgn as _);
            }
            let flags = if focus_menu {
                SWP_NOSIZE
            } else {
                SWP_NOSIZE | SWP_NOACTIVATE
            };
            let _ = SetWindowPos(main_hwnd, HWND_TOPMOST, ux, uy, 0, 0, flags);
            if focus_menu {
                let _ = SetForegroundWindow(main_hwnd);
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (window, rects, focus_menu);
    }
}

#[cfg(windows)]
fn win_configure_local_webview2_runtime() {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let Some(dir) = exe.parent() else {
        return;
    };
    let mut found_local_rt = false;
    if std::env::var_os("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER").is_none() {
        for candidate in ["WebView2Runtime", "WebView2"] {
            let rt = dir.join(candidate);
            if rt.join("msedgewebview2.exe").is_file() {
                std::env::set_var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", &rt);
                found_local_rt = true;
                break;
            }
        }
    }
    // Isolate Fixed-Version WebView2 (v109 for Win7) user data folder so it never collides
    // with a newer system WebView2 (Chromium 13x/14x) profile when tested or co-installed.
    if (found_local_rt || cfg!(feature = "win7"))
        && std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_none()
    {
        let udf = std::env::var_os("LOCALAPPDATA")
            .map(std::path::PathBuf::from)
            .map(|base| base.join("KuroCat").join("EBWebView-Win7"))
            .unwrap_or_else(|| dir.join("WebView2Data"));
        let _ = std::fs::create_dir_all(&udf);
        std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &udf);
    }
    if win_needs_win7_ulw() {
        // Dark surface matching `#context-menu` / `#update-toast` so rounded overlays blend cleanly.
        if std::env::var_os("WEBVIEW2_DEFAULT_BACKGROUND_COLOR").is_none() {
            std::env::set_var("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", "FF18191E");
        }
        // Keep offscreen-parked WebView2 rendering smoothly at 30-60 FPS without Chromium occlusion throttling!
        let existing = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
        let mut merged = existing.trim().to_string();
        for flag in [
            "--autoplay-policy=no-user-gesture-required",
            "--disable-backgrounding-occluded-windows",
            "--disable-renderer-backgrounding",
        ] {
            if !merged.contains(flag) {
                if !merged.is_empty() {
                    merged.push(' ');
                }
                merged.push_str(flag);
            }
        }
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", merged);
    }
}

#[cfg(target_os = "linux")]
fn linux_configure_display_env() {
    // Prevent WebKitGTK 4.1 DMABUF blank/black transparent window issues on KylinOS/Mesa/NVIDIA/VMs
    // while keeping RGBA compositing transparency intact.
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    // Prefer X11/XWayland when DISPLAY is available so bottom-right window placement,
    // XShape click-through, and zero-root XRecord global input work reliably across desktop environments.
    if std::env::var_os("WAYLAND_DISPLAY").is_some()
        && std::env::var_os("DISPLAY").map(|v| !v.is_empty()).unwrap_or(false)
        && std::env::var_os("GDK_BACKEND").is_none()
        && std::env::var_os("KUROCAT_WAYLAND").is_none()
    {
        std::env::set_var("GDK_BACKEND", "x11");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    {
        win_wait_for_previous_pid_if_requested();
        win_configure_local_webview2_runtime();
    }
    #[cfg(target_os = "linux")]
    {
        linux_configure_display_env();
    }

    // Issue #41: the lock is now PERSISTED across restarts. Users who rely on
    // click-through keep it; the frontend shows a short "click here to unlock"
    // toast on launch and Alt/Option always releases it, so nobody gets trapped.
    let initial_settings = load_settings();
    let settings_arc = Arc::new(Mutex::new(initial_settings.clone()));
    let menu_open = Arc::new(AtomicBool::new(false));
    let dragging = Arc::new(AtomicBool::new(false));
    let mcp_enabled = Arc::new(AtomicBool::new(initial_settings.mcp_enabled));
    let update_banner_open = Arc::new(AtomicBool::new(false));
    let paused_guard = Arc::new(AtomicBool::new(false));
    let hit_regions = Arc::new(Mutex::new(None::<HitRegions>));

    let settings_for_setup = settings_arc.clone();
    let menu_for_setup = menu_open.clone();
    let drag_for_setup = dragging.clone();
    let mcp_for_setup = mcp_enabled.clone();
    let banner_for_setup = update_banner_open.clone();
    let paused_for_setup = paused_guard.clone();
    let hit_regions_for_setup = hit_regions.clone();

    tauri::Builder::default()
        .manage(AppState {
            settings: settings_arc,
            menu_open,
            menu_window: Mutex::new(None),
            dragging,
            drag_generation: Arc::new(AtomicU64::new(0)),
            mcp_enabled,
            update_banner_open,
            paused_guard,
            hit_regions,
        })
        .manage(handover_stage::HandoverStage::default())
        .setup(move |app| {
            let handle = app.handle().clone();
            let s = settings_for_setup.lock().unwrap().clone();

            #[cfg(target_os = "macos")]
            {
                let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }

            if let Some(win) = app.get_webview_window("main") {
                let (win_w, win_h) =
                    window_dimensions(&s.keyboard_layout, s.scale, s.active_keyboard_scale());
                let _ = win.set_size(Size::Logical(LogicalSize::new(win_w, win_h)));
                #[cfg(not(target_os = "macos"))]
                let (target_x, target_y, sz) = {
                    let sz = win.outer_size().unwrap_or(tauri::PhysicalSize::new(420, 440));
                    let sf = win.scale_factor().unwrap_or(1.0);
                    let (x, y) = if let (Some(x), Some(y)) = (s.x, s.y) {
                        (x, y)
                    } else {
                        default_bottom_right_position(sz.width as i32, sz.height as i32, sf)
                    };
                    (x, y, sz)
                };
                #[cfg(all(not(windows), not(target_os = "macos")))]
                let _ = sz;

                #[cfg(windows)]
                let (target_x, target_y, sz, anchored) = {
                    match windows_display::initial_placement(&win, &s) {
                        Some(target) => (target.position.x, target.position.y, target.size, true),
                        None => (target_x, target_y, sz, false),
                    }
                };

                #[cfg(windows)]
                if win_needs_win7_ulw() {
                    // On Windows 7/8: spawn our dedicated Win32 UpdateLayeredWindow (ULW_ALPHA)
                    // 256-level anti-aliased presenter window at (target_x, target_y), and park the
                    // WebView2 offscreen renderer at (-16000, -16000) so there is ZERO white box!
                    win_force_click_through(&win, false);
                    let _ = win.set_always_on_top(s.always_on_top);
                    let _ = win.set_position(PhysicalPosition::new(
                        WIN7_OFFSCREEN_PARK_POS,
                        WIN7_OFFSCREEN_PARK_POS,
                    ));
                    if anchored {
                        let _ = win.set_size(sz);
                    }
                    win7_layered::init(
                        handle.clone(),
                        target_x,
                        target_y,
                        sz.width,
                        sz.height,
                        s.always_on_top,
                    );
                } else {
                    let _ = win.set_always_on_top(s.always_on_top);
                    let _ = win.set_position(PhysicalPosition::new(target_x, target_y));
                    if anchored {
                        let _ = win.set_size(sz);
                    }
                }

                #[cfg(all(not(windows), not(target_os = "macos")))]
                {
                    let _ = win.set_always_on_top(s.always_on_top);
                    #[cfg(target_os = "linux")]
                    {
                        let _ = win.set_visible_on_all_workspaces(true);
                        let _ = win.set_skip_taskbar(true);
                    }
                    let _ = win.set_position(PhysicalPosition::new(target_x, target_y));
                }

                #[cfg(target_os = "macos")]
                {
                    macos_window::configure_fullscreen(&win, s.always_on_top);
                    match (s.display_id.as_deref(), s.x, s.y) {
                        (None, Some(x), Some(y)) => {
                            let _ = win.set_position(PhysicalPosition::new(x, y));
                        }
                        (preferred, _, _) => {
                            macos_window::place(&win, preferred);
                        }
                    }
                }
            }

            tray::setup_tray(&handle, &s)?;
            input_hook::start_global_hooks(handle.clone());
            privacy::start_password_privacy_watcher(
                handle.clone(),
                settings_for_setup.clone(),
                paused_for_setup.clone(),
            );
            // OBS browser-source server + game detection (both no-ops when disabled).
            obs::sync_obs_server(&handle, s.obs_enabled, s.obs_port);
            game_detect::start_game_detection_watcher(
                handle.clone(),
                settings_for_setup.clone(),
                paused_for_setup.clone(),
            );
            gamepad::start_gamepad_watcher(handle.clone(), paused_for_setup.clone());
            handover_stage::init_main_thread();
            start_hit_test_loop(
                handle.clone(),
                settings_for_setup,
                menu_for_setup,
                drag_for_setup,
                banner_for_setup,
                paused_for_setup,
                hit_regions_for_setup,
            );
            start_storage_watcher(handle.clone());
            updater::start_background_update_checker(handle.clone());
            std::thread::spawn(|| {
                companion_hooks::repair_legacy_companion_hooks_on_startup();
            });

            let http_handle = handle.clone();
            let mcp_port = if s.mcp_port == 0 { 27420 } else { s.mcp_port };
            let agent_handle = handle.clone();
            mcp::start_http_mcp_server(
                mcp_port,
                mcp_for_setup,
                move || {
                    reload_and_emit_all(&http_handle);
                },
                move |ev: agent_companion::AgentCompanionEvent| {
                    let _ = agent_handle.emit("kuro-agent-event", &ev);
                    if let Ok(raw) = serde_json::to_string(&ev) {
                        obs::broadcast_raw("agentEvent", &raw);
                    }
                },
            );

            if std::env::args().any(|a| a == "--demo") {
                let demo_handle = handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(1200));
                    let keys: &[u32] = &[0x46, 0x53, 0x41, 0x45, 0x20, 0xA0, 0x4B];
                    for &vk in keys {
                        let _ = demo_handle.emit(
                            "kuro-input",
                            serde_json::json!({ "kind": "keyDown", "vk": vk, "scan": 0, "repeat": false }),
                        );
                        std::thread::sleep(Duration::from_millis(100));
                        let _ = demo_handle.emit(
                            "kuro-input",
                            serde_json::json!({ "kind": "keyUp", "vk": vk, "scan": 0 }),
                        );
                    }
                    let _ = demo_handle.emit(
                        "kuro-input",
                        serde_json::json!({ "kind": "mouseMove", "x": 400, "y": 400, "nx": 0.25, "ny": 0.4 }),
                    );
                    let _ = demo_handle.emit(
                        "kuro-input",
                        serde_json::json!({ "kind": "mouseDown", "button": "left" }),
                    );
                    let _ = demo_handle.emit(
                        "kuro-input",
                        serde_json::json!({ "kind": "keyDown", "vk": 0x4B, "scan": 0, "repeat": false }),
                    );
                });
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            get_cats,
            import_model_pack,
            read_model_glb,
            get_resources,
            import_resource_pack,
            export_resource_pack,
            delete_resource_pack,
            export_model_pack,
            delete_model_pack,
            open_model_exports,
            get_desk_skins,
            get_obs_url,
            sync_live_window,
            handover_stage::begin_handover_stage,
            handover_stage::end_handover_stage,
            get_game_active,
            get_mcp_config,
            get_agent_hooks_config,
            get_app_version,
            delete_to_recycle_bin,
            update_settings,
            set_menu_open,
            set_dragging,
            start_pet_drag,
            set_update_banner_open,
            set_hit_regions,
            is_win7_ulw_mode,
            win7_present_frame,
            win7_sync_overlay,
            save_window_pos,
            reset_position,
            create_desktop_shortcut,
            check_for_update,
            install_update,
            open_release_page,
            quit_app,
        ])
        .run(tauri::generate_context!())
        .expect("error while running DIY-Cat");
}

#[cfg(all(test, windows))]
mod windows_zorder_tests {
    use super::*;
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE,
        SWP_NOSIZE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
    };

    #[test]
    fn detects_and_recovers_topmost_zorder_without_stealing_focus() {
        let class_name: Vec<u16> = "STATIC\0".encode_utf16().collect();
        let title: Vec<u16> = "KuroCatZOrderTest\0".encode_utf16().collect();
        unsafe {
            let hinst = GetModuleHandleW(std::ptr::null());
            let ex = WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
            let model = CreateWindowExW(
                ex,
                class_name.as_ptr(),
                title.as_ptr(),
                WS_POPUP,
                100,
                100,
                200,
                200,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                hinst,
                std::ptr::null(),
            );
            let fg = CreateWindowExW(
                ex,
                class_name.as_ptr(),
                title.as_ptr(),
                WS_POPUP,
                120,
                120,
                200,
                200,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                hinst,
                std::ptr::null(),
            );
            assert!(!model.is_null() && !fg.is_null());
            assert!(win_is_topmost(model));
            assert!(win_is_topmost(fg));

            // Place simulated foreground topmost window above model
            SetWindowPos(
                fg,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
            assert!(
                win_window_is_above(fg, model),
                "expected fg topmost window to be detected above model"
            );

            // Reassert model to HWND_TOPMOST (same call as win_gentle_reassert_topmost)
            SetWindowPos(
                model,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
            assert!(
                !win_window_is_above(fg, model),
                "expected model to sit above fg after HWND_TOPMOST reassert"
            );

            // Move fg away so rectangles no longer overlap (e.g. another monitor)
            SetWindowPos(fg, HWND_TOPMOST, 2000, 2000, 200, 200, SWP_NOACTIVATE);
            assert!(
                !win_window_is_above(fg, model),
                "non-overlapping fg window should never trigger topmost reorder"
            );

            let _ = DestroyWindow(fg);
            let _ = DestroyWindow(model);
        }

        // Verify elevation query runs safely without panicking
        let _ = win_is_elevated();
    }

    #[test]
    fn win7_rounded_overlay_region_clips_menu_and_toast_cleanly() {
        use windows_sys::Win32::Graphics::Gdi::{DeleteObject, PtInRegion};
        // Context menu card (radius 12) + update toast pill (radius 20)
        let rects = vec![
            10, 10, 224, 310, 12,
            60, 8, 340, 42, 20,
        ];
        unsafe {
            let rgn = build_rounded_overlay_hrgn(&rects);
            assert!(!rgn.is_null(), "CreateRoundRectRgn + CombineRgn should produce valid HRGN");
            assert_ne!(PtInRegion(rgn, 100, 150), 0, "inside context menu");
            assert_ne!(PtInRegion(rgn, 200, 24), 0, "inside update toast");
            assert_eq!(PtInRegion(rgn, 10, 10), 0, "sharp 12px corner tip should be rounded off");
            assert_eq!(PtInRegion(rgn, 350, 200), 0, "empty area outside overlays must be clipped away");
            DeleteObject(rgn as _);
        }
    }
}
