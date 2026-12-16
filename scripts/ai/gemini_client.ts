import { loadEnvFile } from "../common.ts";
import { httpRequest } from "../http.ts";

export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_GEMINI_TIMEOUT_MS = 8_000;

export interface GeminiCallResult {
  ok: boolean;
  text: string;
  latency_ms: number;
  model: string;
  error?: string;
}

export function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

/**
 * Calls Google Gemini REST API using header-based auth (`x-goog-api-key`) and IPv4 httpRequest.
 * Never throws; returns `{ ok: false, error }` on missing key, timeout, 429, or HTTP failure.
 */
export async function callGemini(params: {
  prompt: string;
  systemInstruction?: string;
  jsonMode?: boolean;
  maxOutputTokens?: number;
  timeoutMs?: number;
  model?: string;
  apiKey?: string;
  httpFn?: typeof httpRequest;
}): Promise<GeminiCallResult> {
  loadEnvFile();
  const apiKey = (params.apiKey ?? process.env.GEMINI_API_KEY ?? "").trim();
  const model =
    (params.model ?? process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL).trim() ||
    DEFAULT_GEMINI_MODEL;

  if (!apiKey) {
    return {
      ok: false,
      text: "",
      latency_ms: 0,
      model,
      error: "GEMINI_API_KEY is not configured.",
    };
  }

  const timeoutMs = params.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;
  const httpFn = params.httpFn ?? httpRequest;
  const generationConfig: Record<string, unknown> = {
    temperature: 0.1,
    maxOutputTokens: params.maxOutputTokens ?? 700,
  };
  if (params.jsonMode) {
    generationConfig.responseMimeType = "application/json";
  }

  const body: Record<string, unknown> = {
    contents: [{ parts: [{ text: params.prompt }] }],
    generationConfig,
  };
  if (params.systemInstruction) {
    body.systemInstruction = { parts: [{ text: params.systemInstruction }] };
  }

  const t0 = performance.now();
  try {
    const resp = await httpFn(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(body),
        timeoutMs,
      }
    );
    const latency_ms = Math.round(performance.now() - t0);
    if (!resp.ok) {
      return {
        ok: false,
        text: "",
        latency_ms,
        model,
        error: `Gemini HTTP ${resp.status}: ${resp.text.slice(0, 180)}`,
      };
    }

    const parsed = JSON.parse(resp.text) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text =
      parsed.candidates?.[0]?.content?.parts
        ?.map((p) => p.text ?? "")
        .join("")
        .trim() ?? "";

    if (!text) {
      return {
        ok: false,
        text: "",
        latency_ms,
        model,
        error: "Gemini returned empty text.",
      };
    }
    return { ok: true, text, latency_ms, model };
  } catch (err) {
    return {
      ok: false,
      text: "",
      latency_ms: Math.round(performance.now() - t0),
      model,
      error: String(err),
    };
  }
}
