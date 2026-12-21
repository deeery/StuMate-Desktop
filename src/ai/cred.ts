/**
 * AI 服务配置的运行时解析（实验性）。
 *
 * v1.8.1-a 把 key 写死在本文件常量里；这次给设置页加了「AI 服务」区块：
 * 提供商（常用 + 自定义）、API Key（DPAPI 加密落盘，不进 DB / 不参与同步）、
 * 模型选择都由用户在界面里配。发消息时先读加密凭证，没配过才回落到
 * config.ts 的内置常量 —— 老用户无感知，新配置永远优先。
 */

import { api } from "../api";
import { AI_API_KEY, AI_BASE_URL, AI_MODEL } from "./config";

export interface AiProviderPreset {
  id: string;
  name: string;
  baseUrl: string;
  /** 下拉里给的常用模型；空数组 = 自填 */
  models: string[];
}

/** 常用提供商。base/models 是预设值，界面上都可以改 */
export const AI_PROVIDERS: AiProviderPreset[] = [
  {
    id: "deepseek",
    name: "DeepSeek 官方",
    baseUrl: "https://api.deepseek.com",
    models: ["deepseek-flash", "deepseek-v4-pro"],
  },
  {
    id: "apinebula",
    name: "Apinebula 中转",
    baseUrl: "https://api.apinebula.org/v1",
    models: [],
  },
  {
    id: "custom",
    name: "自定义（OpenAI 兼容）",
    baseUrl: "",
    models: [],
  },
];

export interface AiResolvedConfig {
  baseUrl: string;
  model: string;
  /** 前端不持有 key 时为 undefined，Rust 侧从加密凭证里解 */
  apiKey?: string;
  source: "stored" | "builtin";
}

/** 发消息前解析当前该用哪套配置：加密凭证优先，没配过回落内置常量 */
export async function resolveAiConfig(): Promise<AiResolvedConfig> {
  try {
    const cred = await api.aiCredGet();
    if (cred && cred.hasKey && cred.baseUrl && cred.model) {
      return { baseUrl: cred.baseUrl, model: cred.model, source: "stored" };
    }
  } catch {
    /* 读不到就当没配置 */
  }
  return { baseUrl: AI_BASE_URL, model: AI_MODEL, apiKey: AI_API_KEY, source: "builtin" };
}
