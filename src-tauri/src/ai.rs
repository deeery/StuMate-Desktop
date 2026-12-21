//! AI 助手的出网通道（v1.8.1-a）。
//!
//! 前端不直接 fetch：WebView 里的请求要过 CORS，而 OpenAI 兼容接口不一定
//! 全开。这里走 reqwest（native-tls，与 `sync.rs` 同一条 TLS 路线），
//! 前端把消息数组整个递过来，本命令只做「转发 → 抽出正文」这一件事。
//!
//! `#[tauri::command(async)]` 与 `sync_now` 同款：网络往返不占主线程，
//! 阻塞的 reqwest 跑在命令线程池里。模型带思考链，一轮可能要一两分钟，
//! 超时给到 180s。

use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::Duration;
use tauri::State;

use crate::AppState;

#[derive(Deserialize)]
pub struct AiMessage {
    pub role: String,
    pub content: String,
}

// ── AI 凭证（实验性）──────────────────────────────────────────────
//
// 设置页「AI 服务」写入。Key 用 Windows DPAPI（CryptProtectData）加密后落盘
// `data_dir/ai_cred.json`，绑当前系统用户：文件泄露也解不出明文；凭证不进
// 数据库、不参与云同步。出网时 Rust 在命令线程里解密，明文不常驻内存，
// 也不回传前端 —— 前端只能拿到打码后的样子。

const AI_CRED_FILE: &str = "ai_cred.json";

#[derive(Serialize)]
pub struct AiCredInfo {
    provider: String,
    base_url: String,
    model: String,
    has_key: bool,
    key_masked: String,
}

#[derive(Serialize, Deserialize)]
struct AiCredFile {
    version: u32,
    provider: String,
    base_url: String,
    model: String,
    /// DPAPI 密文，hex 编码
    key_hex: String,
}

struct AiCred {
    provider: String,
    base_url: String,
    model: String,
    key: Vec<u8>,
}

fn dpapi_protect(plain: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CRYPT_INTEGER_BLOB};
    unsafe {
        let mut inp = CRYPT_INTEGER_BLOB {
            cbData: plain.len() as u32,
            pbData: plain.as_ptr() as *mut u8,
        };
        let mut out = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        if CryptProtectData(
            &mut inp,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            &mut out,
        ) == 0
        {
            return Err("DPAPI 加密失败".into());
        }
        let buf = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        // 密文缓冲由 LocalFree 释放；这里节数很小，用零化+释放双保险
        std::ptr::write_bytes(out.pbData, 0, out.cbData as usize);
        free_hglobal(out.pbData);
        Ok(buf)
    }
}

fn dpapi_unprotect(cipher: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Security::Cryptography::{CryptUnprotectData, CRYPT_INTEGER_BLOB};
    unsafe {
        let mut inp = CRYPT_INTEGER_BLOB {
            cbData: cipher.len() as u32,
            pbData: cipher.as_ptr() as *mut u8,
        };
        let mut out = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        if CryptUnprotectData(
            &mut inp,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            &mut out,
        ) == 0
        {
            return Err("DPAPI 解密失败（可能换过系统用户）".into());
        }
        let buf = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        std::ptr::write_bytes(out.pbData, 0, out.cbData as usize);
        free_hglobal(out.pbData);
        Ok(buf)
    }
}

#[cfg(windows)]
fn free_hglobal(p: *mut u8) {
    use windows_sys::Win32::Foundation::LocalFree;
    unsafe {
        LocalFree(p as _);
    }
}

#[cfg(not(windows))]
fn free_hglobal(_p: *mut u8) {}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hex_decode(s: &str) -> Result<Vec<u8>, String> {
    if s.len() % 2 != 0 {
        return Err("凭证数据损坏（hex 长度错误）".into());
    }
    (0..s.len() / 2)
        .map(|i| {
            u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).map_err(|_| "凭证数据损坏".to_string())
        })
        .collect()
}

fn mask_key(key: &str) -> String {
    let t = key.trim();
    if t.len() <= 8 {
        "****".into()
    } else {
        format!("{}…{}", &t[..4], &t[t.len() - 4..])
    }
}

fn cred_path(dir: &Path) -> std::path::PathBuf {
    dir.join(AI_CRED_FILE)
}

fn load_cred(dir: &Path) -> Result<Option<AiCred>, String> {
    let raw = match std::fs::read_to_string(cred_path(dir)) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("读 {AI_CRED_FILE} 失败：{e}")),
    };
    let file: AiCredFile =
        serde_json::from_str(&raw).map_err(|e| format!("{AI_CRED_FILE} 解析失败：{e}"))?;
    let key = dpapi_unprotect(&hex_decode(&file.key_hex)?)?;
    Ok(Some(AiCred {
        provider: file.provider,
        base_url: file.base_url,
        model: file.model,
        key,
    }))
}

#[tauri::command]
pub fn ai_cred_get(state: State<'_, AppState>) -> Result<Option<AiCredInfo>, String> {
    match load_cred(&state.paths.data_dir)? {
        Some(c) => {
            let key = String::from_utf8_lossy(&c.key).to_string();
            Ok(Some(AiCredInfo {
                provider: c.provider,
                base_url: c.base_url,
                model: c.model,
                has_key: true,
                key_masked: mask_key(&key),
            }))
        }
        None => Ok(None),
    }
}

#[tauri::command]
pub fn ai_cred_set(
    state: State<'_, AppState>,
    provider: String,
    base_url: String,
    model: String,
    api_key: String,
) -> Result<(), String> {
    let base_url = base_url.trim().trim_end_matches('/').to_string();
    let model = model.trim().to_string();
    let provider = provider.trim().to_string();
    if !base_url.starts_with("http://") && !base_url.starts_with("https://") {
        return Err("接口地址要以 http(s):// 开头".into());
    }
    if model.is_empty() {
        return Err("模型名不能为空".into());
    }
    // key 没填 = 只改地址/模型/提供商：沿用已存密钥（解出后重新加密落盘）
    let plain: Vec<u8> = if api_key.trim().is_empty() {
        let existing = load_cred(&state.paths.data_dir)?;
        match existing {
            Some(c) => c.key,
            None => return Err("先填 API Key".into()),
        }
    } else {
        api_key.trim().as_bytes().to_vec()
    };
    let cipher = dpapi_protect(&plain)?;
    let file = AiCredFile {
        version: 1,
        provider,
        base_url,
        model,
        key_hex: hex_encode(&cipher),
    };
    std::fs::write(cred_path(&state.paths.data_dir), serde_json::to_vec(&file).unwrap())
        .map_err(|e| format!("写 {AI_CRED_FILE} 失败：{e}"))
}

#[tauri::command]
pub fn ai_cred_clear(state: State<'_, AppState>) -> Result<(), String> {
    match std::fs::remove_file(cred_path(&state.paths.data_dir)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("删 {AI_CRED_FILE} 失败：{e}")),
    }
}

#[derive(Serialize)]
struct ChatMessageWire {
    role: String,
    content: String,
}

#[derive(Serialize)]
struct ChatRequest {
    model: String,
    messages: Vec<ChatMessageWire>,
    max_tokens: u32,
    stream: bool,
}

#[derive(Deserialize)]
struct ChatResponse {
    choices: Vec<ChoiceWire>,
}

#[derive(Deserialize)]
struct ChoiceWire {
    message: MessageWire,
}

#[derive(Deserialize)]
struct MessageWire {
    content: Option<String>,
}

#[tauri::command(async)]
pub fn ai_chat(
    state: State<'_, AppState>,
    base_url: Option<String>,
    api_key: Option<String>,
    model: Option<String>,
    messages: Vec<AiMessage>,
) -> Result<String, String> {
    if messages.is_empty() {
        return Err("消息列表为空".into());
    }
    // 参数优先（前端显式传的），否则落到设置页保存的加密凭证。两处都没有才算没配。
    let cred = load_cred(&state.paths.data_dir).ok().flatten();
    let pick = |given: Option<String>, stored: Option<String>, what: &str| -> Result<String, String> {
        let v = given.filter(|s| !s.trim().is_empty()).or(stored);
        v.ok_or_else(|| format!("未配置 AI 服务：请到 设置 → AI 服务 选择提供商并保存密钥（缺 {what}）"))
    };
    let base_url = pick(base_url, cred.as_ref().map(|c| c.base_url.clone()), "接口地址")?;
    let model = pick(model, cred.as_ref().map(|c| c.model.clone()), "模型")?;
    let api_key = pick(
        api_key,
        cred.as_ref()
            .map(|c| String::from_utf8_lossy(&c.key).to_string()),
        "API Key",
    )?;
    let url = format!("{}/chat/completions", base_url.trim_end_matches('/'));
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(180))
        .user_agent(concat!("StuMate-Lite/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("HTTP 客户端初始化失败：{e}"))?;

    let body = ChatRequest {
        model,
        messages: messages
            .into_iter()
            .map(|m| ChatMessageWire {
                role: m.role,
                content: m.content,
            })
            .collect(),
        max_tokens: 8192,
        stream: false,
    };

    let res = client
        .post(&url)
        .bearer_auth(&api_key)
        .json(&body)
        .send()
        .map_err(|e| {
            if e.is_timeout() {
                "AI 请求超时".to_string()
            } else if e.is_connect() {
                "连不上 AI 服务".to_string()
            } else {
                format!("网络错误：{e}")
            }
        })?;

    let status = res.status().as_u16();
    let text = res.text().unwrap_or_default();
    if !(200..300).contains(&status) {
        // OpenAI 兼容错误体：{"error":{"message":"…"}}
        let message = serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|v| {
                v.get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(|m| m.as_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or_else(|| format!("HTTP {status}"));
        return Err(format!("AI 服务返回错误：{message}"));
    }

    let parsed: ChatResponse =
        serde_json::from_str(&text).map_err(|e| format!("AI 响应解析失败：{e}"))?;
    let content = parsed
        .choices
        .into_iter()
        .next()
        .and_then(|c| c.message.content)
        .unwrap_or_default();
    if content.trim().is_empty() {
        return Err("AI 返回了空内容（可能思考超长，请稍后再试）".into());
    }
    Ok(content)
}
