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
use std::time::Duration;

#[derive(Deserialize)]
pub struct AiMessage {
    pub role: String,
    pub content: String,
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
    base_url: String,
    api_key: String,
    model: String,
    messages: Vec<AiMessage>,
) -> Result<String, String> {
    if messages.is_empty() {
        return Err("消息列表为空".into());
    }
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
