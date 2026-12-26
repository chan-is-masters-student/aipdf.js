/* Copyright 2026 Mozilla Foundation
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { internalOpt } from "./internal_evt.js";

const STORAGE_KEY = "aipdf.settings.v1";
const MAX_DOCUMENT_CONTEXT_CHARS = 48000;
const MAX_DOCUMENT_PAGES_SCAN = 80;

const DEFAULT_SYSTEM_PROMPT =
  "당신은 PDF 문서를 함께 읽고 분석해 주는 AI 어시스턴트입니다.\n" +
  "- 제공된 PDF 텍스트 컨텍스트를 우선 근거로 정확하고 명확하게 답변하세요.\n" +
  "- 특정 페이지의 내용을 인용하거나 언급할 때는 [p. 번호] 형식(예: [p. 3])으로 표기하세요.\n" +
  "- 수식, 전문 용어, 학술적 맥락이 나오면 이해하기 쉽게 풀어서 설명하세요.";

const AI_PROVIDERS = Object.freeze({
  openai: {
    label: "OpenAI",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    models: [
      { id: "gpt-4o-mini", label: "GPT-4o mini" },
      { id: "gpt-4o", label: "GPT-4o" },
      { id: "gpt-4.1-mini", label: "GPT-4.1 mini" },
      { id: "gpt-4.1", label: "GPT-4.1" },
      { id: "o3-mini", label: "o3-mini" },
    ],
  },
  gemini: {
    label: "Gemini",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-flash",
    models: [
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
      { id: "gemini-2.0-flash", label: "Gemini 2.0 Flash" },
    ],
  },
  anthropic: {
    label: "Claude",
    defaultBaseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-4-5",
    models: [
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
      { id: "claude-3-7-sonnet-latest", label: "Claude 3.7 Sonnet" },
      { id: "claude-3-5-haiku-latest", label: "Claude 3.5 Haiku" },
    ],
  },
});

function createDefaultSettings() {
  return {
    provider: "openai",
    targetLanguage: "한국어",
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    sidebarWidth: 360,
    providers: {
      openai: {
        apiKey: "",
        model: AI_PROVIDERS.openai.defaultModel,
        customModel: "",
        baseUrl: "",
      },
      gemini: {
        apiKey: "",
        model: AI_PROVIDERS.gemini.defaultModel,
        customModel: "",
        baseUrl: "",
      },
      anthropic: {
        apiKey: "",
        model: AI_PROVIDERS.anthropic.defaultModel,
        customModel: "",
        baseUrl: "",
      },
    },
  };
}

function loadAISettings() {
  const defaults = createDefaultSettings();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return defaults;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return defaults;
    }
    const provider = Object.hasOwn(AI_PROVIDERS, parsed.provider)
      ? parsed.provider
      : defaults.provider;
    const providers = { ...defaults.providers };
    if (parsed.providers && typeof parsed.providers === "object") {
      for (const key of Object.keys(AI_PROVIDERS)) {
        const saved = parsed.providers[key];
        if (saved && typeof saved === "object") {
          providers[key] = {
            apiKey: typeof saved.apiKey === "string" ? saved.apiKey : "",
            model:
              typeof saved.model === "string" && saved.model
                ? saved.model
                : defaults.providers[key].model,
            customModel:
              typeof saved.customModel === "string" ? saved.customModel : "",
            baseUrl: typeof saved.baseUrl === "string" ? saved.baseUrl : "",
          };
        }
      }
    }
    return {
      provider,
      targetLanguage:
        typeof parsed.targetLanguage === "string" && parsed.targetLanguage
          ? parsed.targetLanguage
          : defaults.targetLanguage,
      systemPrompt:
        typeof parsed.systemPrompt === "string"
          ? parsed.systemPrompt
          : defaults.systemPrompt,
      sidebarWidth:
        typeof parsed.sidebarWidth === "number" &&
        Number.isFinite(parsed.sidebarWidth)
          ? parsed.sidebarWidth
          : defaults.sidebarWidth,
      providers,
    };
  } catch {
    return defaults;
  }
}

function saveAISettings(settings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch (ex) {
    console.warn("Unable to save AI sidebar settings:", ex);
  }
}

function getActiveProviderConfig(settings) {
  const providerKey = Object.hasOwn(AI_PROVIDERS, settings.provider)
    ? settings.provider
    : "openai";
  const meta = AI_PROVIDERS[providerKey];
  const cfg = settings.providers?.[providerKey] || {};
  const model =
    cfg.model === "custom"
      ? cfg.customModel?.trim() || meta.defaultModel
      : cfg.model || meta.defaultModel;
  let baseUrl = cfg.baseUrl?.trim() || meta.defaultBaseUrl;
  while (baseUrl.endsWith("/")) {
    baseUrl = baseUrl.slice(0, -1);
  }
  return {
    providerKey,
    providerLabel: meta.label,
    apiKey: cfg.apiKey?.trim() || "",
    model,
    baseUrl,
  };
}

class AIPdfContextExtractor {
  #cachedDoc = null;

  #pageCache = new Map();

  constructor(eventBus) {
    eventBus?.on(
      "pagesdestroy",
      () => {
        this.reset();
      },
      internalOpt
    );
  }

  reset() {
    this.#cachedDoc = null;
    this.#pageCache.clear();
  }

  async getPageText(pdfDocument, pageNumber) {
    if (!pdfDocument || pageNumber < 1 || pageNumber > pdfDocument.numPages) {
      return "";
    }
    if (this.#cachedDoc !== pdfDocument) {
      this.#cachedDoc = pdfDocument;
      this.#pageCache.clear();
    }
    if (this.#pageCache.has(pageNumber)) {
      return this.#pageCache.get(pageNumber);
    }

    const page = await pdfDocument.getPage(pageNumber);
    const { items } = await page.getTextContent();
    const parts = [];
    for (const item of items) {
      if (item.str) {
        parts.push(item.str.replaceAll("\0", ""));
      }
      parts.push(item.hasEOL ? "\n" : " ");
    }
    const normalized = parts
      .join("")
      .replaceAll(/[ \t]{2,}/g, " ")
      .replaceAll(" \n", "\n")
      .replaceAll("\t\n", "\n")
      .replaceAll(/\n{3,}/g, "\n\n")
      .trim();
    this.#pageCache.set(pageNumber, normalized);
    return normalized;
  }

  async buildContext({ pdfDocument, currentPage, scope }) {
    if (!pdfDocument || scope === "selection") {
      return "";
    }
    const numPages = pdfDocument.numPages;
    const safePage =
      currentPage >= 1 && currentPage <= numPages ? currentPage : 1;

    if (scope === "page") {
      const text = await this.getPageText(pdfDocument, safePage);
      return !text
        ? `[현재 페이지: p. ${safePage} / 총 ${numPages}페이지 — 추출 가능한 텍스트가 없습니다.]`
        : `[현재 보고 있는 PDF 페이지: p. ${safePage} / 총 ${numPages}페이지]\n[p. ${safePage}]\n${text}`;
    }

    // Full document scope: prioritize pages nearest to currentPage when large,
    // then order ascending so page flow stays coherent.
    const candidateOrder = [safePage];
    for (let offset = 1; offset < numPages; offset++) {
      if (safePage - offset >= 1) {
        candidateOrder.push(safePage - offset);
      }
      if (safePage + offset <= numPages) {
        candidateOrder.push(safePage + offset);
      }
      if (candidateOrder.length >= MAX_DOCUMENT_PAGES_SCAN) {
        break;
      }
    }

    const selectedPages = new Map();
    let totalChars = 0;
    for (const pageNum of candidateOrder) {
      const pageText = await this.getPageText(pdfDocument, pageNum);
      if (!pageText) {
        continue;
      }
      const entryLen = pageText.length + 16;
      if (
        totalChars + entryLen > MAX_DOCUMENT_CONTEXT_CHARS &&
        selectedPages.size > 0
      ) {
        break;
      }
      selectedPages.set(pageNum, pageText);
      totalChars += entryLen;
    }

    if (selectedPages.size === 0) {
      return `[PDF 문서 (총 ${numPages}페이지) — 추출 가능한 텍스트가 없습니다.]`;
    }

    const sortedNums = [...selectedPages.keys()].sort((a, b) => a - b);
    const blocks = sortedNums.map(n => `[p. ${n}]\n${selectedPages.get(n)}`);
    const coverageNote =
      selectedPages.size < numPages
        ? `총 ${numPages}페이지 중 현재 페이지(p. ${safePage}) 주변 ${selectedPages.size}페이지 발췌`
        : `전체 ${numPages}페이지 (현재 보고 있는 페이지: p. ${safePage})`;
    return `[PDF 문서 컨텍스트 — ${coverageNote}]\n\n${blocks.join("\n\n")}`;
  }
}

async function readSSEStream(response, onEventData) {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("스트리밍 응답 본문을 읽을 수 없습니다.");
  }
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) {
        continue;
      }
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") {
        continue;
      }
      onEventData(payload);
    }
  }

  const tail = buffer.trim();
  if (tail.startsWith("data:")) {
    const payload = tail.slice(5).trim();
    if (payload && payload !== "[DONE]") {
      onEventData(payload);
    }
  }
}

async function parseErrorMessage(response, providerLabel) {
  let detail = "";
  try {
    const text = await response.text();
    if (text) {
      try {
        const json = JSON.parse(text);
        detail =
          json.error?.message ||
          json.message ||
          (typeof json.error === "string" ? json.error : "");
      } catch {
        detail = text.slice(0, 200);
      }
    }
  } catch {
    // Ignore body parse errors.
  }

  if (response.status === 401 || response.status === 403) {
    return `${providerLabel} API 키가 유효하지 않거나 권한이 없습니다 (${response.status}). 설정에서 API 키를 확인해 주세요.${detail ? ` (${detail})` : ""}`;
  }
  if (response.status === 429) {
    return `${providerLabel} 요청 한도 또는 크레딧을 초과했습니다 (429).${detail ? ` (${detail})` : ""}`;
  }
  return `${providerLabel} API 오류가 발생했습니다 (HTTP ${response.status})${detail ? `: ${detail}` : ""}`;
}

async function streamChatCompletion({
  settings,
  pdfContext,
  messages,
  onChunk,
  signal,
}) {
  const { providerKey, providerLabel, apiKey, model, baseUrl } =
    getActiveProviderConfig(settings);

  if (!apiKey) {
    throw new Error(
      `${providerLabel} API 키가 설정되지 않았습니다. 우측 상단 ⚙ 설정에서 API 키를 입력해 주세요.`
    );
  }

  const baseSystemPrompt =
    settings.systemPrompt?.trim() || DEFAULT_SYSTEM_PROMPT;
  const fullSystemPrompt = pdfContext
    ? `${baseSystemPrompt}\n\n---\n아래는 사용자가 열람 중인 PDF 문서의 텍스트 컨텍스트입니다:\n${pdfContext}`
    : baseSystemPrompt;

  if (providerKey === "openai") {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        stream: true,
        messages: [
          { role: "system", content: fullSystemPrompt },
          ...messages.map(m => ({
            role: m.role,
            content: m.apiContent ?? m.content,
          })),
        ],
      }),
      signal,
    });

    if (!response.ok) {
      throw new Error(await parseErrorMessage(response, providerLabel));
    }

    await readSSEStream(response, payload => {
      const parsed = JSON.parse(payload);
      const delta = parsed.choices?.[0]?.delta?.content;
      if (delta) {
        onChunk(delta);
      }
    });
    return;
  }

  if (providerKey === "gemini") {
    const endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: fullSystemPrompt }],
        },
        contents: messages.map(m => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.apiContent ?? m.content }],
        })),
      }),
      signal,
    });

    if (!response.ok) {
      throw new Error(await parseErrorMessage(response, providerLabel));
    }

    await readSSEStream(response, payload => {
      const parsed = JSON.parse(payload);
      const parts = parsed.candidates?.[0]?.content?.parts;
      if (Array.isArray(parts)) {
        for (const part of parts) {
          if (part.text) {
            onChunk(part.text);
          }
        }
      }
    });
    return;
  }

  if (providerKey === "anthropic") {
    const response = await fetch(`${baseUrl}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify({
        model,
        max_tokens: 4096,
        stream: true,
        system: fullSystemPrompt,
        messages: messages.map(m => ({
          role: m.role === "assistant" ? "assistant" : "user",
          content: m.apiContent ?? m.content,
        })),
      }),
      signal,
    });

    if (!response.ok) {
      throw new Error(await parseErrorMessage(response, providerLabel));
    }

    await readSSEStream(response, payload => {
      const parsed = JSON.parse(payload);
      if (parsed.type === "error") {
        throw new Error(
          parsed.error?.message || "Claude 스트리밍 중 오류가 발생했습니다."
        );
      }
      if (
        parsed.type === "content_block_delta" &&
        parsed.delta?.type === "text_delta" &&
        parsed.delta.text
      ) {
        onChunk(parsed.delta.text);
      }
    });
  }
}

export {
  AI_PROVIDERS,
  AIPdfContextExtractor,
  DEFAULT_SYSTEM_PROMPT,
  getActiveProviderConfig,
  loadAISettings,
  saveAISettings,
  streamChatCompletion,
};
