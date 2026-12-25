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

import {
  AI_PROVIDERS,
  AIPdfContextExtractor,
  DEFAULT_SYSTEM_PROMPT,
  getActiveProviderConfig,
  loadAISettings,
  streamChatCompletion,
} from "../../web/ai_service.js";

describe("ai_service", function () {
  describe("settings and provider configuration", function () {
    it("returns valid default settings", function () {
      const settings = loadAISettings();
      expect(settings.provider).toEqual("openai");
      expect(settings.systemPrompt).toEqual(DEFAULT_SYSTEM_PROMPT);
      expect(settings.providers.openai.model).toEqual(
        AI_PROVIDERS.openai.defaultModel
      );
      expect(settings.providers.gemini.model).toEqual(
        AI_PROVIDERS.gemini.defaultModel
      );
      expect(settings.providers.anthropic.model).toEqual(
        AI_PROVIDERS.anthropic.defaultModel
      );
    });

    it("resolves custom model and trims trailing slashes on baseUrl", function () {
      const settings = loadAISettings();
      settings.provider = "gemini";
      settings.providers.gemini = {
        apiKey: "  test-key  ",
        model: "custom",
        customModel: "  gemini-2.5-pro-preview  ",
        baseUrl: "https://example.com/v1beta///",
      };

      const resolved = getActiveProviderConfig(settings);
      expect(resolved).toEqual({
        providerKey: "gemini",
        providerLabel: "Gemini",
        apiKey: "test-key",
        model: "gemini-2.5-pro-preview",
        baseUrl: "https://example.com/v1beta",
      });
    });

    it("rejects streamChatCompletion when API key is missing", async function () {
      const settings = loadAISettings();
      settings.providers.openai.apiKey = "";

      await expectAsync(
        streamChatCompletion({
          settings,
          pdfContext: "",
          messages: [{ role: "user", content: "안녕" }],
          onChunk() {},
        })
      ).toBeRejectedWithError(/API 키가 설정되지 않았습니다/);
    });
  });

  describe("SSE streaming across providers", function () {
    let originalFetch;

    beforeEach(function () {
      originalFetch = globalThis.fetch;
    });

    afterEach(function () {
      globalThis.fetch = originalFetch;
    });

    function createSSEResponse(lines) {
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(controller) {
          for (const line of lines) {
            controller.enqueue(encoder.encode(line));
          }
          controller.close();
        },
      });
      return new Response(body, { status: 200 });
    }

    it("streams OpenAI chat completions with system prompt and PDF context", async function () {
      let capturedUrl = "";
      let capturedInit = null;
      globalThis.fetch = async (url, init) => {
        capturedUrl = url;
        capturedInit = init;
        return createSSEResponse([
          'data: {"choices":[{"delta":{"content":"안녕"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"하세요!"}}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      };

      const settings = loadAISettings();
      settings.provider = "openai";
      settings.systemPrompt = "커스텀 시스템 프롬프트";
      settings.providers.openai.apiKey = "sk-test-openai";

      const chunks = [];
      await streamChatCompletion({
        settings,
        pdfContext: "[p. 1]\nPDF 본문",
        messages: [{ role: "user", content: "요약해줘" }],
        onChunk: c => chunks.push(c),
      });

      expect(capturedUrl).toEqual("https://api.openai.com/v1/chat/completions");
      expect(capturedInit.headers.Authorization).toEqual(
        "Bearer sk-test-openai"
      );
      const parsedBody = JSON.parse(capturedInit.body);
      expect(parsedBody.messages[0].role).toEqual("system");
      expect(parsedBody.messages[0].content).toContain(
        "커스텀 시스템 프롬프트"
      );
      expect(parsedBody.messages[0].content).toContain("[p. 1]\nPDF 본문");
      expect(chunks.join("")).toEqual("안녕하세요!");
    });

    it("streams Gemini responses via SSE", async function () {
      let capturedHeaders = null;
      globalThis.fetch = async (_url, init) => {
        capturedHeaders = init.headers;
        return createSSEResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"번역 결과"}]}}]}\n\n',
        ]);
      };

      const settings = loadAISettings();
      settings.provider = "gemini";
      settings.providers.gemini.apiKey = "gem-key";

      let out = "";
      await streamChatCompletion({
        settings,
        pdfContext: "",
        messages: [{ role: "user", content: "Translate" }],
        onChunk: c => {
          out += c;
        },
      });

      expect(capturedHeaders["x-goog-api-key"]).toEqual("gem-key");
      expect(out).toEqual("번역 결과");
    });

    it("streams Anthropic responses with browser access header", async function () {
      let capturedHeaders = null;
      globalThis.fetch = async (_url, init) => {
        capturedHeaders = init.headers;
        return createSSEResponse([
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"설명입니다."}}\n\n',
        ]);
      };

      const settings = loadAISettings();
      settings.provider = "anthropic";
      settings.providers.anthropic.apiKey = "ant-key";

      let out = "";
      await streamChatCompletion({
        settings,
        pdfContext: "",
        messages: [{ role: "user", content: "Explain" }],
        onChunk: c => {
          out += c;
        },
      });

      expect(capturedHeaders["x-api-key"]).toEqual("ant-key");
      expect(
        capturedHeaders["anthropic-dangerous-direct-browser-access"]
      ).toEqual("true");
      expect(out).toEqual("설명입니다.");
    });
  });

  describe("AIPdfContextExtractor", function () {
    function createFakePdfDocument(pages) {
      let getPageCalls = 0;
      return {
        numPages: pages.length,
        get getPageCalls() {
          return getPageCalls;
        },
        async getPage(pageNumber) {
          getPageCalls++;
          const items = pages[pageNumber - 1] || [];
          return {
            getTextContent: async () => ({ items }),
          };
        },
      };
    }

    it("extracts and caches current page text and resets on pagesdestroy", async function () {
      const listeners = new Map();
      const fakeEventBus = {
        on(name, cb) {
          listeners.set(name, cb);
        },
      };
      const extractor = new AIPdfContextExtractor(fakeEventBus);
      const fakeDoc = createFakePdfDocument([
        [
          { str: "Hello", hasEOL: false },
          { str: "World", hasEOL: true },
          { str: "Second line", hasEOL: false },
        ],
        [{ str: "Page two text", hasEOL: false }],
      ]);

      const first = await extractor.buildContext({
        pdfDocument: fakeDoc,
        currentPage: 1,
        scope: "page",
      });
      expect(first).toContain("[p. 1]");
      expect(first).toContain("Hello World\nSecond line");
      expect(fakeDoc.getPageCalls).toEqual(1);

      const second = await extractor.buildContext({
        pdfDocument: fakeDoc,
        currentPage: 1,
        scope: "page",
      });
      expect(second).toEqual(first);
      expect(fakeDoc.getPageCalls).toEqual(1);

      listeners.get("pagesdestroy")();
      await extractor.buildContext({
        pdfDocument: fakeDoc,
        currentPage: 1,
        scope: "page",
      });
      expect(fakeDoc.getPageCalls).toEqual(2);
    });

    it("extracts full document text in ascending page order", async function () {
      const extractor = new AIPdfContextExtractor(null);
      const fakeDoc = createFakePdfDocument([
        [{ str: "Intro content", hasEOL: false }],
        [{ str: "Method content", hasEOL: false }],
        [{ str: "Conclusion content", hasEOL: false }],
      ]);

      const context = await extractor.buildContext({
        pdfDocument: fakeDoc,
        currentPage: 2,
        scope: "document",
      });
      const idx1 = context.indexOf("[p. 1]");
      const idx2 = context.indexOf("[p. 2]");
      const idx3 = context.indexOf("[p. 3]");
      expect(idx1).toBeGreaterThan(-1);
      expect(idx2).toBeGreaterThan(idx1);
      expect(idx3).toBeGreaterThan(idx2);
      expect(context).toContain("Method content");
    });

    it("returns empty string for selection-only scope", async function () {
      const extractor = new AIPdfContextExtractor(null);
      const fakeDoc = createFakePdfDocument([
        [{ str: "Some text", hasEOL: false }],
      ]);
      const context = await extractor.buildContext({
        pdfDocument: fakeDoc,
        currentPage: 1,
        scope: "selection",
      });
      expect(context).toEqual("");
      expect(fakeDoc.getPageCalls).toEqual(0);
    });
  });
});
