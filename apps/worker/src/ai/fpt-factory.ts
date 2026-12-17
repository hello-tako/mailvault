import { AppError } from "../lib/errors";
import { log } from "../lib/logging";
import { assertSafeAiEndpoint } from "./typesafe-jev";

export interface FptChatRequest {
  baseUrl: string;
  apiKey: string;
  model: string;
  system: string;
  user: string;
  temperature?: number;
  maxTokens?: number;
  /** Request strict JSON object output (`response_format: { type: "json_object" }`). */
  jsonMode?: boolean;
  /** Toggle chain-of-thought thinking mode on hybrid reasoning models (e.g. DeepSeek-V4.1-Flash). */
  thinking?: boolean;
  allowLocalDev?: boolean;
  fetchImpl?: typeof fetch;
}

export interface FptChatResult {
  text: string;
  model: string;
}

const DEEPSEEK_V41_FLASH_RE = /^(?:(?:VN|Alibaba):)?DeepSeek-V4\.1-Flash(?:-\d+)?$/i;
const DEEPSEEK_V4_PRO_RE = /^(?:Alibaba:)?Deepseek-V4-Pro(?:-\d+)?$/i;

/**
 * Automatic sibling region failover for FPT AI Factory's 50%-OFF 552B DeepSeek-V4.1-Flash pair:
 * - `DeepSeek-V4.1-Flash-1214` (Japan, Dec 14 upgrade, ~940ms, 50 RPM)
 * - `VN:DeepSeek-V4.1-Flash` (Vietnam, 20M TPM / 150 RPM burst capacity)
 */
function siblingFailoverModel(baseUrl: string, model: string): string | null {
  if (!baseUrl.toLowerCase().includes("token-api.fpt.ai")) return null;
  if (model === "DeepSeek-V4.1-Flash-1214") return "VN:DeepSeek-V4.1-Flash";
  if (model === "VN:DeepSeek-V4.1-Flash") return "DeepSeek-V4.1-Flash-1214";
  return null;
}

function buildChatCompletionsUrl(baseUrl: string, allowLocalDev = false): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  const full = trimmed.endsWith("/chat/completions") ? trimmed : `${trimmed}/chat/completions`;
  return assertSafeAiEndpoint(full, allowLocalDev).toString();
}

function buildRequestBody(req: FptChatRequest, model: string): Record<string, unknown> {
  const isV41Flash = DEEPSEEK_V41_FLASH_RE.test(model);
  const isV4Pro = DEEPSEEK_V4_PRO_RE.test(model);
  const baseMaxTokens = req.maxTokens ?? 1400;
  const maxTokens = isV4Pro
    ? Math.max(baseMaxTokens, 2400)
    : isV41Flash && req.thinking
      ? Math.max(baseMaxTokens, 2048)
      : baseMaxTokens;

  const payload: Record<string, unknown> = {
    model,
    messages: [
      { role: "system", content: req.system },
      { role: "user", content: req.user },
    ],
    temperature: req.temperature ?? 0.2,
    max_tokens: maxTokens,
  };

  if (req.jsonMode) {
    payload.response_format = { type: "json_object" };
  }
  if (isV41Flash) {
    payload.chat_template_kwargs = { thinking: Boolean(req.thinking) };
  } else if (isV4Pro) {
    payload.reasoning_effort = req.thinking ? "high" : "low";
  }
  return payload;
}

export function stripThinkTags(raw: string): string {
  return raw.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/<\/?think>/gi, "").trim();
}

interface OpenAiChatPayload {
  model?: string;
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }> | null;
      reasoning_content?: string | null;
    };
  }>;
  data?: {
    model?: string;
    choices?: Array<{
      message?: {
        content?: string | Array<{ type?: string; text?: string }> | null;
        reasoning_content?: string | null;
      };
    }>;
  };
}

async function invokeFptModel(
  url: string,
  req: FptChatRequest,
  model: string,
): Promise<{ status: number; ok: boolean; retryable?: boolean; error?: string; result?: FptChatResult }> {
  const fetchFn = req.fetchImpl ?? fetch;
  const timeoutMs = DEEPSEEK_V4_PRO_RE.test(model) ? 35_000 : 20_000;

  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "POST",
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${req.apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(buildRequestBody(req, model)),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return {
      status: 0,
      ok: false,
      retryable: true,
      error: err instanceof Error ? err.message : "Network or timeout error",
    };
  }

  if (!res.ok) {
    return { status: res.status, ok: false, retryable: res.status === 429 || res.status >= 500 };
  }

  let rawBody: OpenAiChatPayload;
  try {
    rawBody = (await res.json()) as OpenAiChatPayload;
  } catch {
    throw new AppError(502, "FPT_AI_INVALID_JSON", "FPT AI Factory returned invalid JSON.");
  }
  if (!rawBody || typeof rawBody !== "object") {
    throw new AppError(502, "FPT_AI_INVALID_JSON", "FPT AI Factory returned invalid JSON.");
  }
  // Support both standard OpenAI payload and `neo.fpt.ai` gateway `{ code, data: { choices } }` envelopes.
  const body = rawBody.choices ? rawBody : (rawBody.data ?? rawBody);

  const message = body.choices?.[0]?.message;
  const rawContent = message?.content;
  const contentText =
    typeof rawContent === "string"
      ? stripThinkTags(rawContent)
      : Array.isArray(rawContent)
        ? stripThinkTags(
            rawContent
              .map((part) => (typeof part?.text === "string" ? part.text : ""))
              .join(""),
          )
        : "";
  const reasoningText =
    typeof message?.reasoning_content === "string" ? stripThinkTags(message.reasoning_content) : "";
  const text = contentText || reasoningText;

  if (!text) {
    throw new AppError(502, "FPT_AI_EMPTY_RESPONSE", "FPT AI Factory returned an empty completion.");
  }

  return {
    status: res.status,
    ok: true,
    result: {
      text,
      model: typeof body.model === "string" && body.model ? body.model : model,
    },
  };
}

/**
 * Call FPT AI Factory (`neo.fpt.ai` Serverless Inference — `https://token-api.fpt.ai/v1/chat/completions`).
 * Automatically tunes `thinking` mode and `response_format` for DeepSeek-V4.1-Flash and performs
 * transparent sibling-region failover (`DeepSeek-V4.1-Flash-1214` <-> `VN:DeepSeek-V4.1-Flash`) on 429/5xx.
 */
export async function runFptChatCompletion(req: FptChatRequest): Promise<FptChatResult> {
  const url = buildChatCompletionsUrl(req.baseUrl, req.allowLocalDev);
  const primary = await invokeFptModel(url, req, req.model);
  if (primary.ok && primary.result) return primary.result;

  const fallbackModel = siblingFailoverModel(req.baseUrl, req.model);
  if (fallbackModel && (primary.retryable || primary.status === 429 || primary.status >= 500)) {
    log.warn("fpt_ai_sibling_failover", {
      primaryModel: req.model,
      fallbackModel,
      status: primary.status,
      ...(primary.error ? { error: primary.error } : {}),
    });
    const secondary = await invokeFptModel(url, req, fallbackModel);
    if (secondary.ok && secondary.result) return secondary.result;
    throw new AppError(
      502,
      "FPT_AI_UPSTREAM_ERROR",
      secondary.status === 0
        ? `FPT AI Factory request failed after sibling failover (${secondary.error ?? "network error"}).`
        : `FPT AI Factory returned HTTP ${secondary.status} after sibling failover.`,
    );
  }

  throw new AppError(
    502,
    "FPT_AI_UPSTREAM_ERROR",
    primary.status === 0
      ? `FPT AI Factory request failed (${primary.error ?? "network error"}).`
      : `FPT AI Factory returned HTTP ${primary.status}.`,
  );
}
