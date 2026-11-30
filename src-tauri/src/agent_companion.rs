//! AI Coding Companion event parsing for DIY-Cat.
//!
//! Ported from upstream KuroCat v5.1.x `mcp.rs`. Normalizes native hook payloads from
//! Claud Code / Codex / DeepSeek / 豆包工作版 / WorkBuddy / Cursor / Antigravity / Windsurf
//! / CodeBuddy into a single `AgentCompanionEvent` that the desktop pet window consumes via
//! the `kuro-agent-event` Tauri event (and OBS via the `agentEvent` broadcast).

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};


/// Real-time AI Coding Companion / pet interaction payload broadcast to both the desktop
/// pet window (`kuro-agent-event`) and the OBS Browser Source SSE stream (`agentEvent`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentCompanionEvent {
    /// "status" | "action" | "bubble"
    pub kind: String,
    /// "working" | "thinking" | "waiting" | "done" | "error" | "idle"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// "happy" | "pet" | "angry" | "curious" | "sleep" | "wake" | "tail_pat"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// Optional session identifier for multi-session clients (concurrent Claude/Codex/DSH tasks).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_type: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
    #[serde(default)]
    pub ts: u64,
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn clean_short_text(raw: &str, max_chars: usize) -> Option<String> {
    let collapsed: String = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_string();
    if collapsed.is_empty() {
        return None;
    }
    let count = collapsed.chars().count();
    if count <= max_chars {
        Some(collapsed)
    } else {
        let mut s: String = collapsed.chars().take(max_chars.saturating_sub(1)).collect();
        s.push('…');
        Some(s)
    }
}

fn normalize_status(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "working" | "coding" | "running" | "busy" | "typing" | "tool" => Some("working"),
        "thinking" | "planning" | "reasoning" | "prompt" => Some("thinking"),
        "waiting" | "waiting_approval" | "permission" | "approval" | "confirm" | "input" => {
            Some("waiting")
        }
        "done" | "complete" | "completed" | "finished" | "success" | "stop" => Some("done"),
        "error" | "failed" | "failure" | "fail" => Some("error"),
        "idle" | "clear" | "off" | "reset" | "cancel" | "canceled" | "cancelled" | "aborted" => {
            Some("idle")
        }
        _ => None,
    }
}

fn normalize_action(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "happy" | "celebrate" | "cheer" | "smile" => Some("happy"),
        "pet" | "purr" | "pat" => Some("pet"),
        "angry" | "cross" | "mad" | "huff" | "grumpy" => Some("angry"),
        "boop" | "sneeze" => Some("boop"),
        "chin" | "heart" | "hearts" => Some("chin"),
        "dizzy" | "spin" => Some("dizzy"),
        "curious" | "alert" | "look" => Some("curious"),
        "sleep" | "nap" | "zzz" => Some("sleep"),
        "wake" | "wakeup" => Some("wake"),
        "tail_pat" | "tail" | "slap" => Some("tail_pat"),
        _ => None,
    }
}

fn label_for_tool(tool_name: &str) -> (&'static str, bool) {
    let lower = tool_name.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return ("处理任务中…", true);
    }
    if lower.contains("edit")
        || lower.contains("write")
        || lower.contains("patch")
        || lower.contains("replace")
        || lower.contains("notebook")
    {
        ("写代码中…", true)
    } else if lower.contains("command")
        || lower.contains("bash")
        || lower.contains("shell")
        || lower.contains("exec")
        || lower.contains("terminal")
    {
        ("运行命令中…", true)
    } else if lower.contains("browser") || lower.contains("web") || lower.contains("fetch") {
        ("查阅资料中…", true)
    } else if lower.contains("read")
        || lower.contains("grep")
        || lower.contains("search")
        || lower.contains("find")
        || lower.contains("list")
        || lower.contains("glob")
        || lower.contains("view")
    {
        ("阅读代码中…", true)
    } else if lower.contains("subagent") || lower.contains("agent") || lower.contains("task") {
        ("协作处理中…", true)
    } else {
        ("调用工具中…", true)
    }
}

fn extract_hook_session(raw: &Value, session_hint: Option<&str>) -> Option<String> {
    if let Some(s) = session_hint.and_then(|v| clean_short_text(v, 48)) {
        return Some(s);
    }
    raw.get("session")
        .or_else(|| raw.get("sessionName"))
        .or_else(|| raw.get("session_name"))
        .or_else(|| raw.get("session_id"))
        .or_else(|| raw.get("sessionId"))
        .or_else(|| raw.get("thread_id"))
        .or_else(|| raw.get("threadId"))
        .or_else(|| raw.get("thread-id"))
        .or_else(|| raw.get("conversation_id"))
        .or_else(|| raw.get("conversationId"))
        .or_else(|| raw.get("trajectory_id"))
        .or_else(|| raw.get("trajectoryId"))
        .and_then(|v| v.as_str())
        .and_then(|v| clean_short_text(v, 48))
}

fn is_auto_approval_mode(raw: &Value) -> bool {
    let mode = raw
        .get("permission_mode")
        .or_else(|| raw.get("permissionMode"))
        .or_else(|| raw.get("approval_policy"))
        .or_else(|| raw.get("approvalPolicy"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(
        mode.as_str(),
        "bypasspermissions"
            | "bypass_permissions"
            | "dontask"
            | "dont_ask"
            | "never"
            | "full-auto"
            | "full_auto"
            | "auto"
            | "on-failure"
    )
}

fn is_user_question_tool(tool_name: &str) -> bool {
    let lower = tool_name.trim().to_ascii_lowercase();
    lower.contains("ask_user")
        || lower.contains("askuser")
        || lower.contains("user_question")
        || lower.contains("request_user_input")
        || lower.contains("exit_plan_mode")
        || lower == "ask_question"
}

fn detect_hook_source(raw: &Value, source_hint: Option<&str>) -> String {
    if let Some(s) = source_hint.and_then(|v| clean_short_text(v, 28)) {
        return s;
    }
    if let Some(s) = raw
        .get("source")
        .and_then(|v| v.as_str())
        .and_then(|v| clean_short_text(v, 28))
    {
        return s;
    }
    let tp = raw
        .get("transcriptPath")
        .or_else(|| raw.get("transcript_path"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if tp.contains("doubao") {
        return "豆包工作版".to_string();
    }
    if tp.contains("workbuddy") || tp.contains("codebuddy") {
        return "WorkBuddy".to_string();
    }
    if tp.contains("deepseek") || tp.contains("/.dsh/") || tp.contains("\\.dsh\\") {
        return "DeepSeek".to_string();
    }
    if tp.contains("codex")
        || raw
            .get("type")
            .and_then(|v| v.as_str())
            .is_some_and(|t| {
                t.eq_ignore_ascii_case("agent-turn-complete")
                    || t.eq_ignore_ascii_case("approval-requested")
                    || t.eq_ignore_ascii_case("approval-required")
                    || t.eq_ignore_ascii_case("turn-aborted")
                    || t.eq_ignore_ascii_case("agent-turn-aborted")
            })
    {
        return "Codex".to_string();
    }
    if tp.contains("qwen") {
        return "千问".to_string();
    }
    if tp.contains("copilot") {
        return "Copilot".to_string();
    }
    if tp.contains("antigravity") || raw.get("hookEventName").is_some() {
        return "Antigravity".to_string();
    }
    if tp.contains("gemini") {
        return "Gemini".to_string();
    }
    if tp.contains("windsurf") || tp.contains("codeium") || raw.get("agent_action_name").is_some() {
        return "Windsurf".to_string();
    }
    if tp.contains("cursor") {
        return "Cursor".to_string();
    }
    if tp.contains("claude") || raw.get("hook_event_name").is_some() {
        return "Claude".to_string();
    }
    "AI".to_string()
}

/// Parses native hook JSON payloads from Antigravity, Claude Code, Tencent WorkBuddy/CodeBuddy,
/// OpenAI Codex CLI (`hooks.json` & `notify`), DeepSeek Harness (`dsh`), Cursor, or direct HTTP/CLI payloads.
pub fn parse_hook_payload(
    raw: &Value,
    source_hint: Option<&str>,
    event_hint: Option<&str>,
    text_hint: Option<&str>,
) -> Option<AgentCompanionEvent> {
    parse_hook_payload_with_session(raw, source_hint, None, event_hint, text_hint)
}

pub fn parse_hook_payload_with_session(
    raw: &Value,
    source_hint: Option<&str>,
    session_hint: Option<&str>,
    event_hint: Option<&str>,
    text_hint: Option<&str>,
) -> Option<AgentCompanionEvent> {
    let ts = now_epoch_ms();
    let source = detect_hook_source(raw, source_hint);
    let session = extract_hook_session(raw, session_hint);
    let override_text = text_hint
        .or_else(|| raw.get("text").and_then(|v| v.as_str()))
        .or_else(|| raw.get("message").and_then(|v| v.as_str()))
        .and_then(|s| clean_short_text(s, 72));
    let explicit_sound = raw.get("sound").and_then(|v| v.as_bool());
    let explicit_auto_type = raw.get("autoType").and_then(|v| v.as_bool());
    let explicit_ttl = raw
        .get("ttlMs")
        .and_then(|v| v.as_u64())
        .map(|v| v.clamp(1_000, 300_000));

    // 1) Simplified / direct payload: explicit `action`, `status` (when NOT a lifecycle hook payload), or CLI `--event`
    let has_lifecycle_hook_key = raw.get("hookEventName").is_some()
        || raw.get("hook_event_name").is_some()
        || raw.get("agent_action_name").is_some();
    if let Some(act_raw) = raw.get("action").and_then(|v| v.as_str()) {
        if let Some(action) = normalize_action(act_raw) {
            return Some(AgentCompanionEvent {
                kind: "action".to_string(),
                status: None,
                action: Some(action.to_string()),
                source: Some(source),
                session,
                text: override_text,
                tool: None,
                auto_type: Some(false),
                sound: explicit_sound,
                ttl_ms: Some(explicit_ttl.unwrap_or(5_000)),
                ts,
            });
        }
    }

    if let Some(st_raw) = event_hint.or_else(|| {
        if has_lifecycle_hook_key {
            None
        } else {
            raw.get("status").and_then(|v| v.as_str())
        }
    }) {
        if let Some(status) = normalize_status(st_raw) {
            let (default_text, default_auto_type, default_ttl, default_sound) = match status {
                "working" => (Some("写代码中…".to_string()), true, 180_000, false),
                "thinking" => (Some("思考中…".to_string()), false, 180_000, false),
                "waiting" => (Some("等你确认操作".to_string()), false, 180_000, true),
                "done" => (Some("任务完成！".to_string()), false, 6_500, true),
                "error" => (Some("任务出错了".to_string()), false, 8_500, true),
                _ => (None, false, 1_500, false),
            };
            return Some(AgentCompanionEvent {
                kind: "status".to_string(),
                status: Some(status.to_string()),
                action: None,
                source: Some(source),
                session,
                text: override_text.or(default_text),
                tool: raw
                    .get("tool")
                    .and_then(|v| v.as_str())
                    .and_then(|s| clean_short_text(s, 36)),
                auto_type: Some(explicit_auto_type.unwrap_or(default_auto_type)),
                sound: Some(explicit_sound.unwrap_or(default_sound)),
                ttl_ms: Some(explicit_ttl.unwrap_or(default_ttl)),
                ts,
            });
        }
    }

    // 2) OpenAI Codex `notify` payload (`agent-turn-complete`, `approval-requested`, `turn-aborted`)
    if let Some(codex_type) = raw.get("type").and_then(|v| v.as_str()) {
        match codex_type.trim().to_ascii_lowercase().as_str() {
            "agent-turn-complete" => {
                return Some(AgentCompanionEvent {
                    kind: "status".to_string(),
                    status: Some("done".to_string()),
                    action: None,
                    source: Some(source),
                    session,
                    text: override_text.or_else(|| Some("任务完成！".to_string())),
                    tool: None,
                    auto_type: Some(false),
                    sound: Some(explicit_sound.unwrap_or(true)),
                    ttl_ms: Some(explicit_ttl.unwrap_or(6_500)),
                    ts,
                });
            }
            "approval-requested" | "approval-required" => {
                return Some(AgentCompanionEvent {
                    kind: "status".to_string(),
                    status: Some("waiting".to_string()),
                    action: None,
                    source: Some(source),
                    session,
                    text: override_text.or_else(|| Some("等你确认操作".to_string())),
                    tool: None,
                    auto_type: Some(false),
                    sound: Some(explicit_sound.unwrap_or(true)),
                    ttl_ms: Some(explicit_ttl.unwrap_or(180_000)),
                    ts,
                });
            }
            "turn-aborted" | "agent-turn-aborted" | "interrupt" => {
                return Some(AgentCompanionEvent {
                    kind: "status".to_string(),
                    status: Some("idle".to_string()),
                    action: None,
                    source: Some(source),
                    session,
                    text: None,
                    tool: None,
                    auto_type: Some(false),
                    sound: Some(false),
                    ttl_ms: Some(1_000),
                    ts,
                });
            }
            _ => {}
        }
    }

    // 3) Native Lifecycle Hooks:
    //    - Antigravity: `hookEventName`, `toolCall.name`, `error`, `terminationReason`
    //    - Claude Code / WorkBuddy / Codex `hooks.json` / Cursor: `hook_event_name`, `tool_name`
    //    - Windsurf Cascade Hooks: `agent_action_name` (`pre_user_prompt`, `pre_write_code`, `post_cascade_response`, ...)
    //    - DeepSeek Harness (`dsh` / `dsh-hooks`): `event` or `type` (`turn/start`, `tool/call`, `approval/asked`, `turn/end`)
    let hook_event = raw
        .get("hookEventName")
        .or_else(|| raw.get("hook_event_name"))
        .or_else(|| raw.get("agent_action_name"))
        .or_else(|| raw.get("event"))
        .or_else(|| raw.get("type"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if hook_event.is_empty() {
        // Text-only bubble fallback
        if let Some(txt) = override_text {
            return Some(AgentCompanionEvent {
                kind: "bubble".to_string(),
                status: None,
                action: None,
                source: Some(source),
                session,
                text: Some(txt),
                tool: None,
                auto_type: Some(false),
                sound: Some(explicit_sound.unwrap_or(false)),
                ttl_ms: Some(explicit_ttl.unwrap_or(5_000)),
                ts,
            });
        }
        return None;
    }

    let tool_name = raw
        .get("toolCall")
        .and_then(|tc| tc.get("name"))
        .or_else(|| raw.get("tool_name"))
        .or_else(|| raw.get("toolName"))
        .or_else(|| raw.get("tool"))
        .or_else(|| {
            raw.get("tool_info")
                .and_then(|ti| ti.get("mcp_tool_name").or_else(|| ti.get("tool_name")))
        })
        .or_else(|| raw.get("data").and_then(|d| d.get("name").or_else(|| d.get("toolName"))))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let err_str = raw
        .get("error")
        .and_then(|v| v.as_str())
        .or_else(|| {
            raw.get("data")
                .and_then(|d| d.get("error"))
                .and_then(|e| e.as_str().or_else(|| e.get("message").and_then(|m| m.as_str())))
        })
        .unwrap_or("")
        .trim();
    let term_reason = raw
        .get("terminationReason")
        .or_else(|| raw.get("termination_reason"))
        .or_else(|| raw.get("reason"))
        .or_else(|| raw.get("status"))
        .or_else(|| raw.get("data").and_then(|d| d.get("reason")).and_then(|r| r.get("kind").or(Some(r))))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();

    let ev_lower = hook_event.trim().to_ascii_lowercase();
    match ev_lower.as_str() {
        "sessionstart" | "session_start" => Some(AgentCompanionEvent {
            kind: "status".to_string(),
            status: Some("idle".to_string()),
            action: None,
            source: Some(source),
            session,
            text: override_text.or_else(|| Some("已连接，待命中".to_string())),
            tool: None,
            auto_type: Some(false),
            sound: Some(false),
            ttl_ms: Some(explicit_ttl.unwrap_or(3_200)),
            ts,
        }),
        "sessionend" | "session_end" | "interrupt" | "turn_aborted" | "turnaborted" => {
            Some(AgentCompanionEvent {
                kind: "status".to_string(),
                status: Some("idle".to_string()),
                action: None,
                source: Some(source),
                session,
                text: None,
                tool: None,
                auto_type: Some(false),
                sound: Some(false),
                ttl_ms: Some(1_000),
                ts,
            })
        }
        "turn/start" | "step/start" => Some(AgentCompanionEvent {
            kind: "status".to_string(),
            status: Some("thinking".to_string()),
            action: None,
            source: Some(source),
            session,
            text: override_text.or_else(|| Some("思考分析中…".to_string())),
            tool: None,
            auto_type: Some(explicit_auto_type.unwrap_or(false)),
            sound: Some(false),
            ttl_ms: Some(explicit_ttl.unwrap_or(180_000)),
            ts,
        }),
        "preinvocation"
        | "userpromptsubmit"
        | "beforesubmitprompt"
        | "pre_user_prompt"
        | "beforeagent" => {
            Some(AgentCompanionEvent {
                kind: "status".to_string(),
                status: Some("working".to_string()),
                action: None,
                source: Some(source),
                session,
                text: override_text.or_else(|| Some("思考写代码中…".to_string())),
                tool: None,
                auto_type: Some(explicit_auto_type.unwrap_or(true)),
                sound: Some(false),
                ttl_ms: Some(explicit_ttl.unwrap_or(180_000)),
                ts,
            })
        }
        "pre_write_code" | "post_write_code" => Some(AgentCompanionEvent {
            kind: "status".to_string(),
            status: Some("working".to_string()),
            action: None,
            source: Some(source),
            session,
            text: override_text.or_else(|| Some("写代码中…".to_string())),
            tool: Some("write_code".to_string()),
            auto_type: Some(explicit_auto_type.unwrap_or(true)),
            sound: Some(false),
            ttl_ms: Some(explicit_ttl.unwrap_or(180_000)),
            ts,
        }),
        "pre_run_command" | "post_run_command" => Some(AgentCompanionEvent {
            kind: "status".to_string(),
            status: Some("working".to_string()),
            action: None,
            source: Some(source),
            session,
            text: override_text.or_else(|| Some("运行命令中…".to_string())),
            tool: Some("run_command".to_string()),
            auto_type: Some(explicit_auto_type.unwrap_or(true)),
            sound: Some(false),
            ttl_ms: Some(explicit_ttl.unwrap_or(180_000)),
            ts,
        }),
        "pre_read_code" | "post_read_code" => Some(AgentCompanionEvent {
            kind: "status".to_string(),
            status: Some("working".to_string()),
            action: None,
            source: Some(source),
            session,
            text: override_text.or_else(|| Some("阅读代码中…".to_string())),
            tool: Some("read_code".to_string()),
            auto_type: Some(explicit_auto_type.unwrap_or(true)),
            sound: Some(false),
            ttl_ms: Some(explicit_ttl.unwrap_or(180_000)),
            ts,
        }),
        "pretooluse" | "posttooluse" | "postinvocation" | "beforeshellexecution"
        | "afterfileedit" | "subagentstart" | "tool/call" | "pre_mcp_tool_use"
        | "post_mcp_tool_use" | "beforetool" | "aftertool" => {
            if !err_str.is_empty() {
                return Some(AgentCompanionEvent {
                    kind: "status".to_string(),
                    status: Some("error".to_string()),
                    action: None,
                    source: Some(source),
                    session,
                    text: override_text.or_else(|| Some("工具执行出错".to_string())),
                    tool: clean_short_text(tool_name, 36),
                    auto_type: Some(false),
                    sound: Some(explicit_sound.unwrap_or(true)),
                    ttl_ms: Some(explicit_ttl.unwrap_or(8_000)),
                    ts,
                });
            }
            if is_user_question_tool(tool_name) {
                return Some(AgentCompanionEvent {
                    kind: "status".to_string(),
                    status: Some("waiting".to_string()),
                    action: None,
                    source: Some(source),
                    session,
                    text: override_text.or_else(|| Some("等你确认操作".to_string())),
                    tool: clean_short_text(tool_name, 36),
                    auto_type: Some(false),
                    sound: Some(explicit_sound.unwrap_or(true)),
                    ttl_ms: Some(explicit_ttl.unwrap_or(180_000)),
                    ts,
                });
            }
            let (label, auto_type) = label_for_tool(tool_name);
            Some(AgentCompanionEvent {
                kind: "status".to_string(),
                status: Some("working".to_string()),
                action: None,
                source: Some(source),
                session,
                text: override_text.or_else(|| Some(label.to_string())),
                tool: clean_short_text(tool_name, 36),
                auto_type: Some(explicit_auto_type.unwrap_or(auto_type)),
                sound: Some(false),
                ttl_ms: Some(explicit_ttl.unwrap_or(180_000)),
                ts,
            })
        }
        "tool/result" => {
            if !err_str.is_empty() {
                return Some(AgentCompanionEvent {
                    kind: "status".to_string(),
                    status: Some("error".to_string()),
                    action: None,
                    source: Some(source),
                    session,
                    text: override_text.or_else(|| Some("工具执行出错".to_string())),
                    tool: clean_short_text(tool_name, 36),
                    auto_type: Some(false),
                    sound: Some(explicit_sound.unwrap_or(true)),
                    ttl_ms: Some(explicit_ttl.unwrap_or(8_000)),
                    ts,
                });
            }
            Some(AgentCompanionEvent {
                kind: "status".to_string(),
                status: Some("thinking".to_string()),
                action: None,
                source: Some(source),
                session,
                text: override_text.or_else(|| Some("整理结果中…".to_string())),
                tool: clean_short_text(tool_name, 36),
                auto_type: Some(explicit_auto_type.unwrap_or(false)),
                sound: Some(false),
                ttl_ms: Some(explicit_ttl.unwrap_or(180_000)),
                ts,
            })
        }
        "posttoolusefailure" | "erroroccurred" => Some(AgentCompanionEvent {
            kind: "status".to_string(),
            status: Some("error".to_string()),
            action: None,
            source: Some(source),
            session,
            text: override_text.or_else(|| Some("工具执行失败".to_string())),
            tool: clean_short_text(tool_name, 36),
            auto_type: Some(false),
            sound: Some(explicit_sound.unwrap_or(true)),
            ttl_ms: Some(explicit_ttl.unwrap_or(8_500)),
            ts,
        }),
        "permissionrequest" | "approval/asked" | "approval/request" => {
            // Suppress false waiting alerts when the client is running in auto-approval / bypass mode (#128)
            if is_auto_approval_mode(raw) {
                return None;
            }
            Some(AgentCompanionEvent {
                kind: "status".to_string(),
                status: Some("waiting".to_string()),
                action: None,
                source: Some(source),
                session,
                text: override_text.or_else(|| Some("等你确认操作".to_string())),
                tool: clean_short_text(tool_name, 36),
                auto_type: Some(false),
                sound: Some(explicit_sound.unwrap_or(true)),
                ttl_ms: Some(explicit_ttl.unwrap_or(180_000)),
                ts,
            })
        }
        "notification" => {
            // Distinguish real approval/elicitation prompts from idle or generic informational notifications (#128)
            let ntype = raw
                .get("notification_type")
                .or_else(|| raw.get("notificationType"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            if matches!(
                ntype.as_str(),
                "permission_prompt" | "elicitation_dialog" | "approval" | "approval_prompt"
            ) {
                if is_auto_approval_mode(raw) {
                    return None;
                }
                Some(AgentCompanionEvent {
                    kind: "status".to_string(),
                    status: Some("waiting".to_string()),
                    action: None,
                    source: Some(source),
                    session,
                    text: override_text.or_else(|| Some("等你确认操作".to_string())),
                    tool: clean_short_text(tool_name, 36),
                    auto_type: Some(false),
                    sound: Some(explicit_sound.unwrap_or(true)),
                    ttl_ms: Some(explicit_ttl.unwrap_or(180_000)),
                    ts,
                })
            } else if ntype == "idle_prompt" {
                Some(AgentCompanionEvent {
                    kind: "status".to_string(),
                    status: Some("idle".to_string()),
                    action: None,
                    source: Some(source),
                    session,
                    text: None,
                    tool: None,
                    auto_type: Some(false),
                    sound: Some(false),
                    ttl_ms: Some(1_000),
                    ts,
                })
            } else {
                override_text.map(|txt| AgentCompanionEvent {
                    kind: "bubble".to_string(),
                    status: None,
                    action: None,
                    source: Some(source),
                    session,
                    text: Some(txt),
                    tool: None,
                    auto_type: Some(false),
                    sound: Some(explicit_sound.unwrap_or(false)),
                    ttl_ms: Some(explicit_ttl.unwrap_or(5_000)),
                    ts,
                })
            }
        }
        "stop"
        | "agentstop"
        | "subagentstop"
        | "afteragent"
        | "taskcompleted"
        | "turn_complete"
        | "turn/end"
        | "post_cascade_response" => {
            if term_reason.eq_ignore_ascii_case("USER_CANCELED")
                || term_reason.eq_ignore_ascii_case("aborted")
                || term_reason.eq_ignore_ascii_case("canceled")
                || term_reason.eq_ignore_ascii_case("cancelled")
            {
                return Some(AgentCompanionEvent {
                    kind: "status".to_string(),
                    status: Some("idle".to_string()),
                    action: None,
                    source: Some(source),
                    session,
                    text: None,
                    tool: None,
                    auto_type: Some(false),
                    sound: Some(false),
                    ttl_ms: Some(1_000),
                    ts,
                });
            }
            if term_reason.eq_ignore_ascii_case("blocked") {
                return Some(AgentCompanionEvent {
                    kind: "status".to_string(),
                    status: Some("waiting".to_string()),
                    action: None,
                    source: Some(source),
                    session,
                    text: override_text.or_else(|| Some("等你确认操作".to_string())),
                    tool: None,
                    auto_type: Some(false),
                    sound: Some(explicit_sound.unwrap_or(true)),
                    ttl_ms: Some(explicit_ttl.unwrap_or(180_000)),
                    ts,
                });
            }
            if term_reason.eq_ignore_ascii_case("ERROR")
                || term_reason.eq_ignore_ascii_case("failed")
                || term_reason.eq_ignore_ascii_case("max-tokens")
                || !err_str.is_empty()
            {
                return Some(AgentCompanionEvent {
                    kind: "status".to_string(),
                    status: Some("error".to_string()),
                    action: None,
                    source: Some(source),
                    session,
                    text: override_text.or_else(|| Some("任务出错了".to_string())),
                    tool: None,
                    auto_type: Some(false),
                    sound: Some(explicit_sound.unwrap_or(true)),
                    ttl_ms: Some(explicit_ttl.unwrap_or(9_000)),
                    ts,
                });
            }
            Some(AgentCompanionEvent {
                kind: "status".to_string(),
                status: Some("done".to_string()),
                action: None,
                source: Some(source),
                session,
                text: override_text.or_else(|| Some("任务完成！".to_string())),
                tool: None,
                auto_type: Some(false),
                sound: Some(explicit_sound.unwrap_or(true)),
                ttl_ms: Some(explicit_ttl.unwrap_or(6_500)),
                ts,
            })
        }
        _ => None,
    }
}
