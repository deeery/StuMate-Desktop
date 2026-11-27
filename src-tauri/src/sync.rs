//! 云同步（服务端契约 `stumate/v1`）。
//!
//! ## 这一层为什么在 Rust 而不是前端
//!
//! `Db` 内部是 `Mutex<Connection>`，只有 Rust 侧能拿这把锁。如果拆成
//! 「前端 fetch → IPC 写库」，网络往返期间前端既拿不到锁、也不知道
//! 「这一条是不是刚被远端覆盖过」，合并判据只能漂在前端。
//! 放在同一个调用栈里，判据（`updatedAt`）与落库是同一段局部逻辑：
//! 用户在 pull 两页之间做的编辑不会被覆盖（远端更旧就跳过），下一轮 push 补推。
//!
//! ## 协议要点（照抄 Compose 端 `SyncApi.kt` / `SyncEngine.kt`，逐条都有出处）
//!
//! - **auth 接口字段是下划线**（`access_token` / `refresh_expires_at`），
//!   **sync 接口字段是驼峰**（`hasMore`），只有 `replace_local` 例外。
//!   混着来是历史遗留，不是笔误。
//! - **refresh 是轮转的**：服务端每次刷新都发新的，旧的立刻作废。
//!   返回的 tokens 必须覆盖本地，否则下次刷新被判重放 → 整条令牌链作废。
//! - **push 推全部行**（含墓碑），不做「哪些比服务端新」的本地判断，
//!   交给服务端 LWW 判定。代价是流量，但每条几百字节。
//! - **落库必须按 uid 查 id**：表上只有 `PRIMARY KEY(id)`，`uid` 无唯一约束。
//!

use crate::db::Db;
use crate::models::{ClassEntity, NoteEntity};
use crate::store::Paths;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// 服务端根地址。与安卓 `HttpJson.BASE_URL`、Compose `AuthApi.P` 保持一致。
const BASE_URL: &str = "https://deeer.online/api/stumate/v1";

/// pull 一页最多多少条。服务端默认也是 500。
const PAGE_LIMIT: u32 = 500;

/// access token 剩余寿命低于这个值就提前换新，别卡在边界上。
const REFRESH_AHEAD_MS: i64 = 60_000;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ── 账号 ──────────────────────────────────────────────────────────

/// 账号凭证 + 同步游标，整体落在 `account.json`。
///
/// 游标跟账号绑在一起而不是放 settings：换账号必须换游标，
/// 否则会拿别人的 revision 去 pull，服务端直接把整段数据当成「你漏掉的变更」推下来。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub nickname: String,
    #[serde(default)]
    pub user_id: i64,
    #[serde(default)]
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: String,
    #[serde(default)]
    pub access_expires_at: String,
    #[serde(default)]
    pub refresh_expires_at: String,
    #[serde(default)]
    pub device_name: String,
    #[serde(default)]
    pub platform: String,
    /// 上次成功拉到的服务端 revision。0 = 从头发。
    #[serde(default)]
    pub cursor: i64,
    /// 上次同步完成时间（毫秒），纯展示用。
    #[serde(default)]
    pub last_sync_at: i64,
    /// 本地这份数据已经归属到哪个 userId。0 = 还没理清归属。
    ///
    /// 判定「我有没有资格 push」用：`synced_user_id != user_id` 说明本地这份
    /// 数据的来历不明（上一台设备？上一个账号？上一次安装？），得先问服务端。
    #[serde(default)]
    pub synced_user_id: i64,
}

fn account_path(paths: &Paths) -> PathBuf {
    paths.data_dir.join("account.json")
}

pub fn load_account(paths: &Paths) -> Option<Account> {
    let raw = std::fs::read_to_string(account_path(paths)).ok()?;
    serde_json::from_str::<Account>(&raw).ok()
}

fn save_account(paths: &Paths, acc: &Account) -> Result<(), String> {
    let text = serde_json::to_string_pretty(acc).map_err(|e| e.to_string())?;
    std::fs::write(account_path(paths), text).map_err(|e| format!("写 account.json 失败: {e}"))
}

fn clear_account(paths: &Paths) -> Result<(), String> {
    let p = account_path(paths);
    if p.exists() {
        std::fs::remove_file(p).map_err(|e| format!("删 account.json 失败: {e}"))?;
    }
    Ok(())
}

// ── HTTP ──────────────────────────────────────────────────────────

/// 一次失败的请求。区分「连不上」和「服务端明确拒绝」——
/// 前者的 UI 文案是「稍后会自动重试」，后者要显示具体原因。
struct ApiError {
    status: u16,
    message: String,
}

impl ApiError {
    fn network(msg: impl Into<String>) -> Self {
        Self { status: 0, message: msg.into() }
    }
    fn is_unauthorized(&self) -> bool {
        self.status == 401
    }
    fn display(&self) -> String {
        if self.status == 0 {
            format!("网络不可用：{}", self.message)
        } else {
            self.message.clone()
        }
    }
}

fn http() -> Result<reqwest::blocking::Client, ApiError> {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(25))
        .user_agent(concat!("StuMate-Lite/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| ApiError::network(e.to_string()))
}

fn request(
    method: &str,
    path: &str,
    body: Option<&Value>,
    token: Option<&str>,
) -> Result<Value, ApiError> {
    let client = http()?;
    let url = format!("{BASE_URL}{path}");
    let mut req = match method {
        "POST" => client.post(&url),
        _ => client.get(&url),
    };
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    if let Some(b) = body {
        req = req.json(b);
    }
    let res = req.send().map_err(|e| {
        if e.is_timeout() {
            ApiError::network("请求超时")
        } else if e.is_connect() {
            ApiError::network("连不上服务器")
        } else {
            ApiError::network(e.to_string())
        }
    })?;

    let status = res.status().as_u16();
    let text = res.text().unwrap_or_default();
    let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);

    if !(200..300).contains(&status) {
        // 服务端错误体形状：{ "error": { "code": "...", "message": "..." } }
        let message = parsed
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(|m| m.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| format!("服务端返回 {status}"));
        return Err(ApiError { status, message });
    }
    Ok(parsed)
}

// ── 登录 / 刷新 / 登出 ────────────────────────────────────────────

/// 解析 `{ user: {...}, tokens: {...} }` —— login 与 me 共用这个形状。
fn read_user_and_tokens(v: &Value) -> Result<(String, String, i64, String, String, String, String), String> {
    let user = v.get("user").ok_or("响应里没有 user")?;
    let tokens = v.get("tokens").ok_or("响应里没有 tokens")?;
    let str_of = |o: &Value, k: &str| o.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
    Ok((
        str_of(user, "email"),
        str_of(user, "nickname"),
        user.get("id").and_then(|x| x.as_i64()).unwrap_or(0),
        str_of(tokens, "access_token"),
        str_of(tokens, "refresh_token"),
        str_of(tokens, "access_expires_at"),
        str_of(tokens, "refresh_expires_at"),
    ))
}

/// 邮箱密码登录。设备名 + 平台会一起上报（服务端按 name+platform 判重，
/// 同一台机器重复登录不占 5 台额度）。
pub fn login(
    paths: &Paths,
    email: &str,
    password: &str,
    device_name: &str,
    platform: &str,
) -> Result<Account, String> {
    let body = json!({
        "email": email,
        "password": password,
        "device": { "name": device_name, "platform": platform }
    });
    let res = request("POST", "/auth/login", Some(&body), None).map_err(|e| e.display())?;
    let (email, nickname, user_id, access, refresh, access_exp, refresh_exp) =
        read_user_and_tokens(&res)?;

    let acc = Account {
        email,
        nickname,
        user_id,
        access_token: access,
        refresh_token: refresh,
        access_expires_at: access_exp,
        refresh_expires_at: refresh_exp,
        device_name: device_name.to_string(),
        platform: platform.to_string(),
        // 换账号必须换游标：旧的 revision 属于另一个人。
        cursor: 0,
        last_sync_at: 0,
        synced_user_id: 0,
    };
    save_account(paths, &acc)?;
    Ok(acc)
}

/// access token 是否已经该换了（解析失败一律当作过期，宁可多刷一次）。
fn access_stale(acc: &Account) -> bool {
    let Ok(exp) = chrono::DateTime::parse_from_rfc3339(&acc.access_expires_at) else {
        return true;
    };
    exp.timestamp_millis() - now_ms() < REFRESH_AHEAD_MS
}

/// 轮转刷新。**返回值必须整体覆盖本地**，旧 refresh 在服务端已作废。
fn refresh(acc: &mut Account) -> Result<(), ApiError> {
    let body = json!({ "refresh_token": acc.refresh_token });
    let res = request("POST", "/auth/refresh", Some(&body), None)?;
    let tokens = res.get("tokens").ok_or_else(|| ApiError {
        status: 500,
        message: "刷新接口没有返回 tokens".into(),
    })?;
    let str_of = |k: &str| tokens.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
    acc.access_token = str_of("access_token");
    acc.refresh_token = str_of("refresh_token");
    acc.access_expires_at = str_of("access_expires_at");
    acc.refresh_expires_at = str_of("refresh_expires_at");
    Ok(())
}

/// 保证手里有一枚新鲜的 access token。刷新结果会落盘。
fn ensure_token(paths: &Paths, acc: &mut Account) -> Result<(), ApiError> {
    if !access_stale(acc) {
        return Ok(());
    }
    refresh(acc)?;
    save_account(paths, acc).map_err(|e| ApiError { status: 500, message: e })?;
    Ok(())
}

/// 退出登录：**先让服务端吊销 refresh，再清本地**。
/// 顺序反了就留下一条永不失效的令牌。吊销失败不阻断本地清理。
pub fn logout(paths: &Paths) -> Result<(), String> {
    if let Some(acc) = load_account(paths) {
        let body = json!({ "refresh_token": acc.refresh_token });
        let _ = request("POST", "/auth/logout", Some(&body), None);
    }
    clear_account(paths)
}

// ── 服务端状态（首端权威判定用）────────────────────────────────────

/// `GET /sync/status` 的摘要。
struct ServerStatus {
    /// **三态**：`Some(true)` = 我是首端；`Some(false)` = 首端是别的设备；
    /// `None` = 还没有任何设备认领过（刚注册）。
    ///
    /// 这里必须保三态，不能折成 bool —— 把 `None` 当成 `false` 会在用户
    /// 刚注册首跑时把本地数据全清掉（Compose 端 `SyncStatus.isInitialDevice`
    /// 的注释专门写了这一条）。
    is_initial_device: Option<bool>,
    classes: i64,
    notes: i64,
}

fn fetch_status(token: &str) -> Result<ServerStatus, ApiError> {
    let v = request("GET", "/sync/status", None, Some(token))?;
    let counts = v.get("counts");
    let num = |o: Option<&Value>, k: &str| -> i64 {
        o.and_then(|x| x.get(k)).and_then(|x| x.as_i64()).unwrap_or(0)
    };
    Ok(ServerStatus {
        is_initial_device: v.get("is_initial_device").and_then(|x| x.as_bool()),
        classes: num(counts, "classes"),
        notes: num(counts, "notes"),
    })
}

// ── 变更收集与落库 ────────────────────────────────────────────────

/// 收集本地全部行（含墓碑），转成 push 需要的形状。
///
/// 推全部而不是「有变化的」：客户端没有「哪些比服务端新」的本地状态，
/// 靠服务端 LWW 判定即可（`SyncEngine.collectLocalChanges` 同款策略）。
/// `uid` 为空的行直接过滤 —— 推上去服务端会判非法。
fn collect_changes(db: &Db) -> Result<Vec<Value>, String> {
    let mut out = Vec::new();

    for c in db.classes_with_deleted()? {
        if c.uid.trim().is_empty() {
            continue;
        }
        out.push(json!({
            "entity": "class",
            "uid": c.uid,
            "data": serde_json::to_value(&c).unwrap_or(Value::Null),
            "updatedAt": c.updated_at,
            "deletedAt": c.deleted_at,
            "baseVersion": 0
        }));
    }
    for n in db.notes_with_deleted()? {
        if n.uid.trim().is_empty() {
            continue;
        }
        out.push(json!({
            "entity": "note",
            "uid": n.uid,
            "data": serde_json::to_value(&n).unwrap_or(Value::Null),
            "updatedAt": n.updated_at,
            "deletedAt": n.deleted_at,
            "baseVersion": 0
        }));
    }
    Ok(out)
}

/// 给一条外来记录挑一个本机没在用的 id。照抄 `SyncMerge.pickId`。
///
/// 策略：先试记录自带的 id（两端各自新建时 id 常常正好不撞，沿用能让两台设备
/// 的排序一致），撞了再顺着游标找空位。
///
/// 撞号本身不可怕 —— 服务端与所有设备**只认 `uid`**，`id` 纯粹是本地索引；
/// 真正可怕的是**拿别人占着的 id 去写**：`INSERT OR REPLACE` 会按 id 判重，
/// 于是把另一门课原地覆盖掉（Compose 端 `SyncEngine.kt:44` 记着这个事故）。
/// 所以 `used` 必须查、必须更新。
fn pick_id(preferred: i32, cursor: &mut i32, used: &std::collections::HashSet<i32>) -> i32 {
    if preferred > 0 && !used.contains(&preferred) {
        *cursor = (*cursor).max(preferred + 1);
        return preferred;
    }
    let mut c = (*cursor).max(1);
    while used.contains(&c) {
        c += 1;
    }
    *cursor = c + 1;
    c
}

/// 把服务端来的变更落到本地，返回真正写了几行。
///
/// 合并规则（LWW）：
/// - 本地没有这个 uid → 挑一个空闲 id 插入
/// - 本地有，且远端 `updatedAt` **更大** → 覆盖（id 不变，界面里的位置不跳）
/// - 本地有，且本地更新或**相等** → 跳过（本地会在下一轮 push 上去）
///   相等时保留本地：刚从服务端拉过的行会被再拉一次，用 `>=` 会平白多写一遍、
///   还会让 `applied` 虚高，用户看到「拉取 5 条」其实一条都没变。
/// - `op == "delete"` 或 `data.deletedAt > 0` → 写墓碑（软删），不物理删
///
/// ⚠️ 未实现 Compose 端的「跨 uid 内容指纹去重」（`SyncMerge.courseKey` /
/// `electSurvivor`）：那是为了处理「两台设备各自新建同一门课」产生的双胞胎。
/// Lite 的存量 data 与服务端同源（uid 由 v7 迁移时统一生成），不构成该场景；
/// 若以后出现重复课程，再补这一层，见 README 的遗留项。
fn apply_changes(db: &Db, changes: &[Value]) -> Result<i32, String> {
    use std::collections::HashSet;

    if changes.is_empty() {
        return Ok(0);
    }

    let mut applied = 0;
    let mut used_class: HashSet<i32> = db.class_ids()?.into_iter().collect();
    let mut used_note: HashSet<i32> = db.note_ids()?.into_iter().collect();
    let mut cursor_class = db.next_class_id()?;
    let mut cursor_note = db.next_note_id()?;

    for ch in changes {
        let uid = ch.get("uid").and_then(|v| v.as_str()).unwrap_or("");
        if uid.is_empty() {
            continue;
        }
        let entity = ch.get("entity").and_then(|v| v.as_str()).unwrap_or("");
        let op = ch.get("op").and_then(|v| v.as_str()).unwrap_or("upsert");
        let data = match ch.get("data") {
            Some(d) if d.is_object() => d.clone(),
            _ => continue,
        };

        match entity {
            "class" => {
                let mut remote: ClassEntity = match serde_json::from_value(data) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                remote.uid = uid.to_string();
                if op == "delete" && remote.deleted_at == 0 {
                    remote.deleted_at = now_ms();
                }

                let id = match db.class_id_by_uid(uid)? {
                    Some(local_id) => {
                        let local_at = db.class_updated_at(local_id)?.unwrap_or(0);
                        if remote.updated_at <= local_at {
                            continue;
                        }
                        local_id
                    }
                    None => pick_id(remote.id, &mut cursor_class, &used_class),
                };
                remote.id = id;
                db.put_class_raw(&remote)?;
                used_class.insert(id);
                applied += 1;
            }
            "note" => {
                let mut remote: NoteEntity = match serde_json::from_value(data) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                remote.uid = uid.to_string();
                if op == "delete" && remote.deleted_at == 0 {
                    remote.deleted_at = now_ms();
                }

                let id = match db.note_id_by_uid(uid)? {
                    Some(local_id) => {
                        let local_at = db.note_updated_at(local_id)?.unwrap_or(0);
                        if remote.updated_at <= local_at {
                            continue;
                        }
                        local_id
                    }
                    None => pick_id(remote.id, &mut cursor_note, &used_note),
                };
                remote.id = id;
                db.put_note_raw(&remote)?;
                used_note.insert(id);
                applied += 1;
            }
            // knowledge / recurring 不在本期范围。服务端已放行，
            // 但客户端没有消费者（安卓端没有这两个页面），静默跳过。
            _ => continue,
        }
    }
    Ok(applied)
}

// ── 主流程 ────────────────────────────────────────────────────────

/// 清库前的备份落盘。返回备份文件路径。
///
/// 顺序不能反：先备份再清。这一刻用户本地数据被清空，他必须知道去哪找回来，
/// 所以路径要一路带到 UI 上。
fn backup_before_clear(db: &Db, paths: &Paths) -> Result<String, String> {
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
    let path = paths
        .data_dir
        .join(format!("StuMate-preinit-backup-{stamp}.json"));
    let classes = db.classes_with_deleted()?;
    let notes = db.notes_with_deleted()?;
    let snapshot = json!({
        "schema": 3,
        "exportedAt": stamp,
        // 只备份本次会清的两张表。knowledge 以文件库为准、recurring 在旁路 json，
        // 它们不参与本次清库，也就没必要抄一遍（抄了反而会让人以为能从这儿恢复）。
        "modules": {
            "courses": json!({ "count": classes.len(), "items": classes }),
            "notes": json!({ "count": notes.len(), "items": notes }),
        }
    });
    std::fs::write(&path, serde_json::to_string_pretty(&snapshot).unwrap_or_default())
        .map_err(|e| format!("写同步前备份失败: {e}"))?;
    Ok(path.to_string_lossy().to_string())
}

/// 跑一轮完整同步。
///
/// ## 顺序为什么是「先问 status，再 push」
///
/// 这是 Compose 端用真数据踩出来的（`SyncEngine.kt` 的 §5.8 段）：
/// 原来的写法是「先 push，再看服务端回的 `replace_local`」，可那时本地数据
/// **已经推上去了** —— 桌面端的演示数据被推成服务端 revision 140–154，
/// 跟安卓的真实数据并存。首端权威形同虚设。
///
/// 所以必须先问一句「这台设备有没有资格拿本地数据覆盖服务端」：
/// - 服务端没有数据 → 照常 push（必须这样，否则永远没人能认领首端）
/// - 服务端有数据 + 我是首端 → 照常 push（本地就是权威）
/// - 服务端有数据 + 我不是首端 → **跳过 push**，备份 → 清空 → 全量拉
///
/// ⚠️ `is_initial_device` 是三态：`Some(false)` 才清，`None`（刚注册、还没人
/// 认领）**绝不能清**。服务端 push/pull 路由里写的是
/// `replaceLocal = (initial === false)`，把 true 和 null 合并成了 false，
/// 所以响应里的 `replace_local` 也不能直接当判据 —— 这里干脆自己查 status。
///
/// `force_align` = 用户刚登录 / 主动点了「以服务端为准」：无条件走一遍对齐判定。
pub fn sync_once(db: &Db, paths: &Paths, force_align: bool) -> Result<Value, String> {
    let mut acc = load_account(paths).ok_or("尚未登录")?;
    ensure_token(paths, &mut acc).map_err(|e| e.display())?;

    let mut pushed = 0usize;
    let mut pulled = 0i32;
    let mut applied = 0i32;
    let mut replaced = false;
    let mut backup: Option<String> = None;

    // ── 1) 我有没有资格 push ──
    let never_synced_this_account = acc.synced_user_id != acc.user_id;
    let mut replace_now = false;

    if force_align || never_synced_this_account {
        let status = fetch_status(&acc.access_token).map_err(|e| e.display())?;
        let server_has_data = status.classes > 0 || status.notes > 0;
        let i_am_initial = matches!(status.is_initial_device, Some(true));
        if server_has_data && !i_am_initial {
            replace_now = true;
        }
    }

    if replace_now {
        backup = Some(backup_before_clear(db, paths)?);
        db.clear_classes()?;
        db.clear_notes()?;
        // 本地清空后必须从 0 起拉，否则会漏掉前 0..cursor 段（那正是全量）。
        acc.cursor = 0;
        replaced = true;
    } else {
        // ── 2) push ──
        let changes = collect_changes(db)?;
        pushed = changes.len();
        // 一条都没有就不发请求：省一次往返，也避免服务端把空数组当异常
        // （`SyncApi.push` 同样是空则跳过）。
        if !changes.is_empty() {
            let push_body = json!({ "changes": changes });
            let push = match request("POST", "/sync/push", Some(&push_body), Some(&acc.access_token)) {
                Ok(v) => v,
                Err(e) if e.is_unauthorized() => {
                    // access 被服务端判定失效（本地时钟漂移等）：强刷一次再试。
                    refresh(&mut acc).map_err(|e| e.display())?;
                    save_account(paths, &acc)?;
                    request("POST", "/sync/push", Some(&push_body), Some(&acc.access_token))
                        .map_err(|e| e.display())?
                }
                Err(e) => return Err(e.display()),
            };

            // push 阶段服务端更新的记录（LWW 判服务端赢）
            if let Some(list) = push.get("conflicts").and_then(|v| v.as_array()) {
                applied += apply_changes(db, list)?;
            }
        }
    }

    // ── 3) pull（分页直到 hasMore=false）──
    //
    // `hasMore` 必须循环：服务端一次最多 500 条，攒到上千条时一次拉不完，
    // 不循环就会静默丢掉后半截 —— 「同步了但少了数据」比「没同步」糟糕得多。
    //
    // 游标只认 pull 回来的：push 响应里也有 cursor，但那是服务端写入口的
    // revision，拿它当读游标会跳过这次 push 之前别人写进去的那段。
    let mut cursor = acc.cursor;
    let mut guard = 0;
    loop {
        guard += 1;
        if guard > 1000 {
            return Err("拉取页数异常（超过 1000 页），已中止".into());
        }
        let page = request(
            "GET",
            &format!("/sync/pull?cursor={cursor}&limit={PAGE_LIMIT}"),
            None,
            Some(&acc.access_token),
        )
        .map_err(|e| e.display())?;

        if let Some(list) = page.get("changes").and_then(|v| v.as_array()) {
            pulled += list.len() as i32;
            applied += apply_changes(db, list)?;
        }
        cursor = page.get("cursor").and_then(|v| v.as_i64()).unwrap_or(cursor);

        let more = page.get("hasMore").and_then(|v| v.as_bool()).unwrap_or(false);
        if !more {
            break;
        }
    }

    // ── 4) 只在成功收尾后推进游标与归属 ──
    // 中途失败保持原值，下次重来 —— 宁可多拉一次，不可漏数据。
    acc.cursor = cursor;
    acc.last_sync_at = now_ms();
    acc.synced_user_id = acc.user_id;
    save_account(paths, &acc)?;

    Ok(json!({
        "pushed": pushed,
        "pulled": pulled,
        "applied": applied,
        "cursor": acc.cursor,
        "replaced": replaced,
        "backup": backup,
        "at": acc.last_sync_at,
        "email": acc.email,
        "nickname": acc.nickname
    }))
}
