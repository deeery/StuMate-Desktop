/**
 * 设置页「AI 服务」区块（实验性）。
 *
 * 三件事：提供商（常用 + 自定义）、API Key（DPAPI 加密落盘）、模型选择。
 * Key 只进不出：界面上永远只有打码后的样子，明文保存在 Rust 侧加密文件里，
 * 不进数据库、不参与云同步。发消息时 chat.ts 会优先用这里保存的凭证。
 */

import { useEffect, useState } from "react";
import { api, errorText } from "../api";
import type { AppContextValue } from "../App";
import { AI_PROVIDERS } from "../ai/cred";

interface AiCredInfo {
  provider: string;
  baseUrl: string;
  model: string;
  hasKey: boolean;
  keyMasked: string;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="card" style={{ padding: "14px 16px 10px", marginBottom: 12 }}>
      <div
        style={{
          fontSize: 12,
          fontWeight: 600,
          color: "var(--on-surface-variant)",
          marginBottom: 6,
          letterSpacing: 0.2,
        }}
      >
        {title}
      </div>
      {children}
    </section>
  );
}

function Row({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 16,
        padding: "9px 0",
        borderBottom: "1px solid var(--outline)",
      }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13 }}>{label}</div>
        {hint ? (
          <div
            style={{
              fontSize: 11,
              color: "var(--on-surface-faint)",
              marginTop: 2,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title={hint}
          >
            {hint}
          </div>
        ) : null}
      </div>
      {children}
    </div>
  );
}

export function AiServiceSection({ ctx }: { ctx: AppContextValue }) {
  const [saved, setSaved] = useState<AiCredInfo | null>(null);
  const [providerId, setProviderId] = useState("deepseek");
  const [baseUrl, setBaseUrl] = useState(AI_PROVIDERS[0].baseUrl);
  const [model, setModel] = useState(AI_PROVIDERS[0].models[0] ?? "");
  const [keyInput, setKeyInput] = useState("");
  const [saving, setSaving] = useState(false);
  // 读到已保存凭证之前不急着纠正预填值，避免读盘慢时界面来回跳
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    void api
      .aiCredGet()
      .then((cred) => {
        if (cred) {
          setSaved(cred);
          const preset = AI_PROVIDERS.find((p) => p.id === cred.provider || p.baseUrl === cred.baseUrl);
          const pid = preset?.id ?? (cred.baseUrl ? "custom" : "deepseek");
          setProviderId(pid);
          setBaseUrl(cred.baseUrl);
          setModel(cred.model);
        }
      })
      .catch(() => undefined)
      .finally(() => setLoaded(true));
  }, []);

  function pickProvider(id: string) {
    setProviderId(id);
    const preset = AI_PROVIDERS.find((p) => p.id === id);
    if (preset) {
      setBaseUrl(preset.baseUrl);
      if (preset.models.length) setModel(preset.models[0]);
    }
  }

  async function save() {
    if (saving) return;
    if (!keyInput.trim() && !saved?.hasKey) {
      ctx.toast("先填 API Key", "error");
      return;
    }
    setSaving(true);
    try {
      // key 留空 = 只改地址/模型/提供商，Rust 侧沿用已存密钥
      await api.aiCredSet({
        provider: providerId,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        apiKey: keyInput.trim(),
      });
      const cred = await api.aiCredGet();
      setSaved(cred);
      setKeyInput("");
      ctx.toast("AI 服务配置已保存（Key 加密存储）");
    } catch (err) {
      ctx.toast(`保存失败：${errorText(err)}`, "error");
    } finally {
      setSaving(false);
    }
  }

  async function clear() {
    try {
      await api.aiCredClear();
      setSaved(null);
      ctx.toast("已清除 AI 服务配置");
    } catch (err) {
      ctx.toast(`清除失败：${errorText(err)}`, "error");
    }
  }

  const preset = AI_PROVIDERS.find((p) => p.id === providerId);

  return (
    <Section title="AI 服务">
      <Row label="提供商" hint="常用的直接选；中转站或私有部署选「自定义」">
        <select
          className="input"
          style={{ cursor: "pointer", width: 200 }}
          value={providerId}
          onChange={(e) => pickProvider(e.target.value)}
        >
          {AI_PROVIDERS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </Row>
      <Row label="接口地址" hint="OpenAI 兼容的 chat/completions 根地址">
        <input
          className="input"
          style={{ width: 320 }}
          type="text"
          placeholder="https://api.example.com/v1"
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
        />
      </Row>
      <Row
        label="模型"
        hint={preset?.models.length ? "点输入框右侧箭头选常用模型，也可以手填" : "按提供商文档填写模型名"}
      >
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <input
            className="input"
            style={{ width: 220 }}
            type="text"
            list="ai-model-options"
            placeholder="deepseek-flash"
            value={model}
            onChange={(e) => setModel(e.target.value)}
          />
          <datalist id="ai-model-options">
            {(preset?.models ?? []).map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </div>
      </Row>
      <Row
        label="API Key"
        hint={
          saved?.hasKey
            ? `已保存（加密）：${saved.keyMasked} —— 重输并保存即替换`
            : "仅保存在本机，Windows DPAPI 加密，不上传、不进同步"
        }
      >
        <input
          className="input"
          style={{ width: 320 }}
          type="password"
          placeholder={saved?.hasKey ? "已保存，无需重填" : "sk-…"}
          value={keyInput}
          onChange={(e) => setKeyInput(e.target.value)}
        />
      </Row>
      <div style={{ display: "flex", gap: 8, padding: "10px 0 4px", alignItems: "center" }}>
        <button className="btn" disabled={!loaded || saving} onClick={() => void save()}>
          {saving ? "保存中…" : "保存"}
        </button>
        {saved?.hasKey ? (
          <button className="btn" onClick={() => void clear()}>
            清除配置
          </button>
        ) : null}
        <span style={{ fontSize: 11, color: "var(--on-surface-faint)" }}>
          保存后 AI 助手立即使用新配置，无需重启
        </span>
      </div>
    </Section>
  );
}
