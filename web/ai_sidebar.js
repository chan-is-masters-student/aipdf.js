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
  saveAISettings,
  streamChatCompletion,
} from "./ai_service.js";
import {
  docStyle,
  PresentationModeState,
  toggleExpandedBtn,
} from "./ui_utils.js";
import { MathClamp, noContextMenu, stopEvent } from "pdfjs-lib";
import { internalOpt } from "./internal_evt.js";

const SIDEBAR_WIDTH_VAR = "--aiSidebar-width";
const MIN_SIDEBAR_WIDTH = 280;
const MAX_SIDEBAR_WIDTH = 640;
const KEYBOARD_RESIZE_TIMEOUT = 400;

function renderInlineFormatting(text, onJumpToPage) {
  const fragment = document.createDocumentFragment();
  // Tokenize inline code (`...`), bold (**...**), or page citations ([p. 12]).
  const tokenRegex =
    /`([^`\n]+)`|\*\*([^*]+)\*\*|(?:\[|\()(?:p\.?|page)\s*(\d+)(?:\]|\))/gi;
  let lastIndex = 0;
  let match;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      fragment.append(text.slice(lastIndex, match.index));
    }
    if (match[1] !== undefined) {
      const code = document.createElement("code");
      code.textContent = match[1];
      fragment.append(code);
    } else if (match[2] !== undefined) {
      const strong = document.createElement("strong");
      strong.textContent = match[2];
      fragment.append(strong);
    } else if (match[3] !== undefined) {
      const pageNum = Number.parseInt(match[3], 10);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "aiPageLink";
      btn.textContent = `p. ${pageNum}`;
      btn.title = `${pageNum}페이지로 이동`;
      btn.addEventListener("click", () => {
        onJumpToPage?.(pageNum);
      });
      fragment.append(btn);
    }
    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    fragment.append(text.slice(lastIndex));
  }
  return fragment;
}

function renderFormattedText(markdownText, onJumpToPage) {
  const root = document.createDocumentFragment();
  if (!markdownText) {
    return root;
  }

  // Split out fenced code blocks first.
  const segments = markdownText.split(/(```[\s\S]*?```)/g);
  for (const segment of segments) {
    if (!segment) {
      continue;
    }
    if (segment.startsWith("```") && segment.endsWith("```")) {
      const inner = segment.slice(3, -3).replace(/^[^\n]*\n/, "");
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = inner.replace(/\n$/, "");
      pre.append(code);
      root.append(pre);
      continue;
    }

    const lines = segment.split("\n");
    let currentList = null;
    let currentListType = null;
    let paragraphLines = [];

    const flushParagraph = () => {
      if (paragraphLines.length === 0) {
        return;
      }
      const p = document.createElement("p");
      paragraphLines.forEach((line, idx) => {
        if (idx > 0) {
          p.append(document.createElement("br"));
        }
        p.append(renderInlineFormatting(line, onJumpToPage));
      });
      root.append(p);
      paragraphLines = [];
    };

    const flushList = () => {
      if (currentList) {
        root.append(currentList);
        currentList = null;
        currentListType = null;
      }
    };

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        flushParagraph();
        flushList();
        continue;
      }

      const headingMatch = /^(#{1,4})\s+(\S.*)$/.exec(trimmed);
      if (headingMatch) {
        flushParagraph();
        flushList();
        const level = MathClamp(headingMatch[1].length + 1, 2, 4);
        const h = document.createElement(`h${level}`);
        h.append(renderInlineFormatting(headingMatch[2], onJumpToPage));
        root.append(h);
        continue;
      }

      const ulMatch = /^[-*•]\s+(\S.*)$/.exec(trimmed);
      if (ulMatch) {
        flushParagraph();
        if (currentListType !== "ul") {
          flushList();
          currentList = document.createElement("ul");
          currentListType = "ul";
        }
        const li = document.createElement("li");
        li.append(renderInlineFormatting(ulMatch[1], onJumpToPage));
        currentList.append(li);
        continue;
      }

      const olMatch = /^\d+\.\s+(\S.*)$/.exec(trimmed);
      if (olMatch) {
        flushParagraph();
        if (currentListType !== "ol") {
          flushList();
          currentList = document.createElement("ol");
          currentListType = "ol";
        }
        const li = document.createElement("li");
        li.append(renderInlineFormatting(olMatch[1], onJumpToPage));
        currentList.append(li);
        continue;
      }

      flushList();
      paragraphLines.push(rawLine);
    }

    flushParagraph();
    flushList();
  }

  return root;
}

class AISidebar {
  isOpen = false;

  onToggled = null;

  #elements;

  #pdfViewer;

  #eventBus;

  #ltr;

  #abortSignal;

  #settings;

  #draftProviders;

  #activeFormProvider;

  #contextExtractor;

  #messages = [];

  #attachedSelection = null;

  #pendingPopoverSelection = null;

  #streamAbortController = null;

  #width = 360;

  #resizeKeyboardTimer = null;

  #isShowingSettings = false;

  #statusTimer = null;

  constructor({
    elements,
    pdfViewer,
    eventBus,
    ltr = true,
    globalAbortSignal,
  }) {
    this.#elements = elements;
    this.#pdfViewer = pdfViewer;
    this.#eventBus = eventBus;
    this.#ltr = ltr;
    this.#abortSignal = globalAbortSignal;

    this.#settings = loadAISettings();
    this.#draftProviders = structuredClone(this.#settings.providers);
    this.#activeFormProvider = this.#settings.provider;
    this.#contextExtractor = new AIPdfContextExtractor(eventBus);

    this.#width = MathClamp(
      this.#settings.sidebarWidth || 360,
      MIN_SIDEBAR_WIDTH,
      MAX_SIDEBAR_WIDTH
    );
    this.#applyWidth(this.#width);

    this.#syncSettingsFormFromState();
    this.#updateHeaderBadgeAndBanner();
    this.#updatePageBadge();
    this.#makeResizable();
    this.#bindEvents();
  }

  open() {
    if (this.isOpen) {
      return;
    }
    this.isOpen = true;
    this.#applyWidth(this.#width);
    this.#elements.sidebar.hidden = false;
    toggleExpandedBtn(this.#elements.toggleButton, true);
    this.#elements.toggleButton.classList.add("toggled");
    this.#elements.outerContainer.classList.add("aiSidebarOpen");
    this.#updatePageBadge();
    this.#updateHeaderBadgeAndBanner();
    this.onToggled?.();
    this.#eventBus.dispatch("resize", { source: this });
  }

  close() {
    if (!this.isOpen) {
      return;
    }
    this.isOpen = false;
    this.#elements.sidebar.hidden = true;
    toggleExpandedBtn(this.#elements.toggleButton, false);
    this.#elements.toggleButton.classList.remove("toggled");
    this.#elements.outerContainer.classList.remove("aiSidebarOpen");
    this.onToggled?.();
    this.#eventBus.dispatch("resize", { source: this });
  }

  toggle() {
    if (this.isOpen) {
      this.close();
      return;
    }
    this.open();
    if (!this.#isShowingSettings) {
      this.#elements.chatInput.focus();
    }
  }

  #applyWidth(width) {
    const maxAllowed = MathClamp(
      window.innerWidth - 40,
      MIN_SIDEBAR_WIDTH,
      MAX_SIDEBAR_WIDTH
    );
    const clamped = MathClamp(Math.round(width), MIN_SIDEBAR_WIDTH, maxAllowed);
    this.#width = clamped;
    this.#elements.sidebar.style.width = `${clamped}px`;
    docStyle.setProperty(SIDEBAR_WIDTH_VAR, `${clamped}px`);
    this.#elements.resizer.ariaValueMin = String(MIN_SIDEBAR_WIDTH);
    this.#elements.resizer.ariaValueMax = String(MAX_SIDEBAR_WIDTH);
    this.#elements.resizer.ariaValueNow = String(clamped);
  }

  #persistWidth() {
    this.#settings.sidebarWidth = this.#width;
    saveAISettings(this.#settings);
  }

  #makeResizable() {
    const { resizer, sidebar, outerContainer } = this.#elements;
    const signal = this.#abortSignal;
    const coefficient = this.#ltr ? -1 : 1;
    let pointerAC = null;

    const finishResize = () => {
      clearTimeout(this.#resizeKeyboardTimer);
      this.#resizeKeyboardTimer = null;
      sidebar.classList.remove("resizing");
      outerContainer.classList.remove("aiSidebarResizing");
      pointerAC?.abort();
      pointerAC = null;
      this.#persistWidth();
      this.#eventBus.dispatch("resize", { source: this });
    };

    resizer.addEventListener(
      "pointerdown",
      e => {
        if (pointerAC) {
          finishResize();
          return;
        }
        stopEvent(e);
        const startX = e.clientX;
        const startWidth = this.#width;
        pointerAC = new AbortController();
        const moveSignal = pointerAC.signal;

        sidebar.classList.add("resizing");
        outerContainer.classList.add("aiSidebarResizing");

        window.addEventListener("contextmenu", noContextMenu, {
          signal: moveSignal,
        });
        window.addEventListener(
          "pointermove",
          ev => {
            stopEvent(ev);
            const delta = (ev.clientX - startX) * coefficient;
            this.#applyWidth(startWidth + delta);
          },
          { signal: moveSignal, capture: true }
        );
        window.addEventListener("blur", finishResize, { signal: moveSignal });
        window.addEventListener(
          "pointerup",
          ev => {
            stopEvent(ev);
            finishResize();
          },
          { signal: moveSignal }
        );
      },
      { signal }
    );

    resizer.addEventListener(
      "keydown",
      e => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") {
          return;
        }
        stopEvent(e);
        sidebar.classList.add("resizing");
        outerContainer.classList.add("aiSidebarResizing");
        const step = e.ctrlKey || e.metaKey ? 16 : 6;
        const dir = e.key === "ArrowLeft" ? -1 : 1;
        this.#applyWidth(this.#width + dir * step * coefficient);
        clearTimeout(this.#resizeKeyboardTimer);
        this.#resizeKeyboardTimer = setTimeout(
          finishResize,
          KEYBOARD_RESIZE_TIMEOUT
        );
      },
      { signal }
    );
  }

  #switchPanel(showSettings) {
    this.#isShowingSettings = showSettings;
    this.#elements.chatPanel.hidden = showSettings;
    this.#elements.settingsPanel.hidden = !showSettings;
    this.#elements.settingsToggleButton.classList.toggle(
      "active",
      showSettings
    );
    this.#elements.settingsToggleButton.setAttribute(
      "aria-pressed",
      String(showSettings)
    );
    if (showSettings) {
      this.#draftProviders = structuredClone(this.#settings.providers);
      this.#activeFormProvider = this.#settings.provider;
      this.#syncSettingsFormFromState();
      this.#elements.settingsStatus.textContent = "";
    } else {
      this.#elements.chatInput.focus();
    }
  }

  #stashCurrentProviderFormFields() {
    const key = this.#activeFormProvider;
    if (!key || !Object.hasOwn(AI_PROVIDERS, key)) {
      return;
    }
    this.#draftProviders[key] = {
      apiKey: this.#elements.apiKeyInput.value.trim(),
      model: this.#elements.modelSelect.value,
      customModel: this.#elements.customModelInput.value.trim(),
      baseUrl: this.#elements.baseUrlInput.value.trim(),
    };
  }

  #populateProviderFields(providerKey) {
    const meta = AI_PROVIDERS[providerKey] || AI_PROVIDERS.openai;
    const saved = this.#draftProviders[providerKey] || {};
    const { modelSelect, customModelRow, customModelInput } = this.#elements;

    modelSelect.replaceChildren();
    let matchedPreset = false;
    for (const preset of meta.models) {
      const opt = document.createElement("option");
      opt.value = preset.id;
      opt.textContent = `${preset.label} (${preset.id})`;
      if (saved.model === preset.id) {
        matchedPreset = true;
      }
      modelSelect.append(opt);
    }
    const customOpt = document.createElement("option");
    customOpt.value = "custom";
    customOpt.textContent = "직접 입력 (Custom)...";
    modelSelect.append(customOpt);

    if (saved.model === "custom" || (saved.model && !matchedPreset)) {
      modelSelect.value = "custom";
      customModelInput.value =
        saved.model === "custom" ? saved.customModel || "" : saved.model;
      customModelRow.hidden = false;
    } else {
      modelSelect.value = matchedPreset ? saved.model : meta.defaultModel;
      customModelInput.value = saved.customModel || "";
      customModelRow.hidden = true;
    }

    this.#elements.apiKeyInput.value = saved.apiKey || "";
    this.#elements.baseUrlInput.value = saved.baseUrl || "";
    this.#elements.baseUrlInput.placeholder = meta.defaultBaseUrl;
  }

  #syncSettingsFormFromState() {
    this.#elements.providerSelect.value = this.#settings.provider;
    this.#elements.targetLangSelect.value = this.#settings.targetLanguage;
    this.#elements.systemPromptInput.value = this.#settings.systemPrompt;
    this.#populateProviderFields(this.#settings.provider);
  }

  #commitSettingsFromForm(showStatus = true) {
    this.#stashCurrentProviderFormFields();
    this.#settings.provider = this.#elements.providerSelect.value;
    this.#settings.providers = structuredClone(this.#draftProviders);
    this.#settings.targetLanguage = this.#elements.targetLangSelect.value;
    this.#settings.systemPrompt =
      this.#elements.systemPromptInput.value.trim() || DEFAULT_SYSTEM_PROMPT;
    this.#elements.systemPromptInput.value = this.#settings.systemPrompt;
    saveAISettings(this.#settings);
    this.#updateHeaderBadgeAndBanner();

    if (showStatus) {
      this.#elements.settingsStatus.textContent = "✓ 저장되었습니다";
      clearTimeout(this.#statusTimer);
      this.#statusTimer = setTimeout(() => {
        this.#elements.settingsStatus.textContent = "";
      }, 2400);
    }
  }

  #updateHeaderBadgeAndBanner() {
    const { providerLabel, model, apiKey } = getActiveProviderConfig(
      this.#settings
    );
    this.#elements.modelBadgeButton.textContent = `${providerLabel} · ${model}`;
    this.#elements.apiKeyBanner.hidden = Boolean(apiKey);
  }

  #updatePageBadge() {
    const numPages = this.#pdfViewer.pagesCount;
    const current = this.#pdfViewer.currentPageNumber || 1;
    this.#elements.currentPageBadge.textContent = numPages
      ? `p. ${current} / ${numPages}`
      : "문서 없음";
  }

  #jumpToPage(pageNumber) {
    const count = this.#pdfViewer.pagesCount;
    if (!count || pageNumber < 1 || pageNumber > count) {
      return;
    }
    this.#pdfViewer.currentPageNumber = pageNumber;
  }

  #attachSelectionQuote(selectionInfo) {
    this.#attachedSelection = selectionInfo;
    if (!selectionInfo) {
      this.#elements.selectionQuoteCard.hidden = true;
      this.#elements.selectionQuoteText.textContent = "";
      return;
    }
    this.#elements.selectionQuoteMeta.textContent = selectionInfo.pageNumber
      ? `선택한 텍스트 · p. ${selectionInfo.pageNumber}`
      : "선택한 텍스트";
    this.#elements.selectionQuoteText.textContent = selectionInfo.text;
    this.#elements.selectionQuoteCard.hidden = false;
  }

  #clearConversation() {
    this.#streamAbortController?.abort();
    this.#streamAbortController = null;
    this.#messages = [];
    this.#elements.messagesList.replaceChildren();
    this.#elements.welcomeState.hidden = false;
    this.#setStreamingUIState(false);
  }

  #setStreamingUIState(isStreaming) {
    this.#elements.sendButton.hidden = isStreaming;
    this.#elements.stopButton.hidden = !isStreaming;
  }

  #autoResizeComposer() {
    const { chatInput } = this.#elements;
    chatInput.style.height = "auto";
    const nextHeight = Math.min(chatInput.scrollHeight, 120);
    chatInput.style.height = `${nextHeight}px`;
    chatInput.style.overflowY =
      chatInput.scrollHeight > 120 ? "auto" : "hidden";
  }

  #scrollToBottom() {
    const { messagesContainer } = this.#elements;
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
  }

  #appendUserMessageDOM({ text, badge, quote }) {
    this.#elements.welcomeState.hidden = true;

    const wrapper = document.createElement("div");
    wrapper.className = "aiMessage aiMessageUser";

    const bubble = document.createElement("div");
    bubble.className = "aiMessageBubble";

    if (badge) {
      const badgeEl = document.createElement("div");
      badgeEl.className = "aiMessageBadge";
      badgeEl.textContent = badge;
      bubble.append(badgeEl);
    }

    if (quote?.text) {
      const quoteEl = document.createElement("div");
      quoteEl.className = "aiMessageQuote";
      quoteEl.textContent = quote.pageNumber
        ? `[p. ${quote.pageNumber}] "${quote.text}"`
        : `"${quote.text}"`;
      bubble.append(quoteEl);
    }

    const p = document.createElement("p");
    p.textContent = text;
    bubble.append(p);

    wrapper.append(bubble);
    this.#elements.messagesList.append(wrapper);
    this.#scrollToBottom();
  }

  #createAssistantMessageDOM() {
    this.#elements.welcomeState.hidden = true;

    const wrapper = document.createElement("div");
    wrapper.className = "aiMessage aiMessageAssistant";

    const bubble = document.createElement("div");
    bubble.className = "aiMessageBubble";

    const contentBox = document.createElement("div");
    const cursor = document.createElement("span");
    cursor.className = "aiStreamingIndicator";
    cursor.setAttribute("aria-hidden", "true");
    bubble.append(contentBox, cursor);

    const footer = document.createElement("div");
    footer.className = "aiMessageFooter";
    footer.hidden = true;

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.textContent = "복사";

    footer.append(copyBtn);
    wrapper.append(bubble, footer);
    this.#elements.messagesList.append(wrapper);
    this.#scrollToBottom();

    return { wrapper, contentBox, cursor, footer, copyBtn };
  }

  async #sendMessage({
    displayPrompt,
    apiPrompt,
    badge = "",
    quote = null,
    forcePageNumber = null,
  }) {
    if (this.#streamAbortController) {
      this.#streamAbortController.abort();
      this.#streamAbortController = null;
    }

    const { apiKey } = getActiveProviderConfig(this.#settings);
    if (!apiKey) {
      this.open();
      this.#switchPanel(true);
      this.#elements.apiKeyInput.focus();
      this.#elements.settingsStatus.textContent =
        "먼저 API 키를 입력하고 저장해 주세요.";
      return;
    }

    if (!this.isOpen) {
      this.open();
    }
    if (this.#isShowingSettings) {
      this.#switchPanel(false);
    }

    this.#appendUserMessageDOM({ text: displayPrompt, badge, quote });
    this.#messages.push({
      role: "user",
      content: displayPrompt,
      apiContent: apiPrompt,
    });

    const assistantUI = this.#createAssistantMessageDOM();
    const ac = new AbortController();
    this.#streamAbortController = ac;
    this.#setStreamingUIState(true);

    let accumulated = "";
    let rafPending = false;

    const renderNow = () => {
      rafPending = false;
      assistantUI.contentBox.replaceChildren(
        renderFormattedText(accumulated, page => this.#jumpToPage(page))
      );
      this.#scrollToBottom();
    };

    try {
      const scope = this.#elements.contextScopeSelect.value;
      const targetPage =
        forcePageNumber || this.#pdfViewer.currentPageNumber || 1;
      const pdfContext = await this.#contextExtractor.buildContext({
        pdfDocument: this.#pdfViewer.pdfDocument,
        currentPage: targetPage,
        scope,
      });

      await streamChatCompletion({
        settings: this.#settings,
        pdfContext,
        messages: this.#messages,
        signal: ac.signal,
        onChunk: delta => {
          accumulated += delta;
          if (!rafPending) {
            rafPending = true;
            requestAnimationFrame(renderNow);
          }
        },
      });

      assistantUI.cursor.remove();
      if (!accumulated.trim()) {
        accumulated = "(응답이 비어 있습니다.)";
      }
      renderNow();

      this.#messages.push({
        role: "assistant",
        content: accumulated,
        apiContent: accumulated,
      });

      assistantUI.footer.hidden = false;
      assistantUI.copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(accumulated);
          assistantUI.copyBtn.textContent = "✓ 복사됨";
          setTimeout(() => {
            assistantUI.copyBtn.textContent = "복사";
          }, 1600);
        } catch {
          // Ignore clipboard errors.
        }
      });
    } catch (err) {
      assistantUI.cursor.remove();
      if (ac.signal.aborted) {
        if (accumulated.trim()) {
          accumulated += "\n\n*(생성이 중단되었습니다.)*";
          renderNow();
          this.#messages.push({
            role: "assistant",
            content: accumulated,
            apiContent: accumulated,
          });
        } else {
          assistantUI.wrapper.remove();
        }
      } else {
        assistantUI.wrapper.classList.add("aiMessageError");
        const errP = document.createElement("p");
        errP.textContent =
          err instanceof Error
            ? err.message
            : "AI 요청 중 오류가 발생했습니다.";
        assistantUI.contentBox.replaceChildren(errP);
        // Pop the failed user turn from API history if no response came back.
        this.#messages.pop();
      }
    } finally {
      if (this.#streamAbortController === ac) {
        this.#streamAbortController = null;
        this.#setStreamingUIState(false);
      }
    }
  }

  #handleComposerSubmit() {
    const text = this.#elements.chatInput.value.trim();
    const quote = this.#attachedSelection;
    if (!text && !quote) {
      return;
    }

    const displayPrompt = text || "선택한 텍스트에 대해 설명해 주세요.";
    let apiPrompt = displayPrompt;
    if (quote?.text) {
      const pageRef = quote.pageNumber ? ` (p. ${quote.pageNumber})` : "";
      apiPrompt =
        `사용자가 PDF 문서${pageRef}에서 선택한 텍스트:\n"""\n${quote.text}\n"""\n\n` +
        `질문: ${displayPrompt}`;
    }

    this.#elements.chatInput.value = "";
    this.#autoResizeComposer();
    this.#attachSelectionQuote(null);

    this.#sendMessage({
      displayPrompt,
      apiPrompt,
      quote,
      forcePageNumber: quote?.pageNumber || null,
    });
  }

  #hideSelectionPopover() {
    this.#elements.selectionPopover.hidden = true;
    this.#pendingPopoverSelection = null;
  }

  #evaluatePdfTextSelection() {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      this.#hideSelectionPopover();
      return;
    }

    const anchorNode = selection.anchorNode;
    const focusNode = selection.focusNode;
    const anchorEl =
      anchorNode?.nodeType === Node.ELEMENT_NODE
        ? anchorNode
        : anchorNode?.parentElement;
    const focusEl =
      focusNode?.nodeType === Node.ELEMENT_NODE
        ? focusNode
        : focusNode?.parentElement;

    if (
      !anchorEl ||
      !focusEl ||
      !this.#elements.viewerContainer.contains(anchorEl) ||
      !this.#elements.viewerContainer.contains(focusEl) ||
      (!anchorEl.closest(".textLayer") && !focusEl.closest(".textLayer"))
    ) {
      this.#hideSelectionPopover();
      return;
    }

    const selectedText = selection.toString().replaceAll(/\s+/g, " ").trim();
    if (!selectedText) {
      this.#hideSelectionPopover();
      return;
    }

    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      this.#hideSelectionPopover();
      return;
    }

    const pageEl =
      anchorEl.closest(".page[data-page-number]") ||
      focusEl.closest(".page[data-page-number]");
    const pageNumber =
      Number.parseInt(pageEl?.dataset.pageNumber || "", 10) ||
      this.#pdfViewer.currentPageNumber ||
      1;

    this.#pendingPopoverSelection = {
      text: selectedText,
      pageNumber,
    };

    const { selectionPopover } = this.#elements;
    selectionPopover.hidden = false;
    const popWidth = selectionPopover.offsetWidth || 160;
    const popHeight = selectionPopover.offsetHeight || 36;

    const left = MathClamp(
      Math.round(rect.left + rect.width / 2 - popWidth / 2),
      8,
      Math.max(8, window.innerWidth - popWidth - 8)
    );
    const preferTop = rect.top - popHeight - 8;
    const top =
      preferTop >= 44
        ? Math.round(preferTop)
        : Math.min(
            window.innerHeight - popHeight - 8,
            Math.round(rect.bottom + 8)
          );

    selectionPopover.style.left = `${left}px`;
    selectionPopover.style.top = `${top}px`;
  }

  #triggerSelectionAction(action) {
    const info = this.#pendingPopoverSelection;
    if (!info?.text) {
      return;
    }
    this.#hideSelectionPopover();

    if (action === "ask") {
      this.open();
      if (this.#isShowingSettings) {
        this.#switchPanel(false);
      }
      this.#attachSelectionQuote(info);
      this.#elements.chatInput.focus();
      return;
    }

    const isShortTerm =
      info.text.length <= 45 && info.text.split(/\s+/).length <= 4;
    const targetLang = this.#settings.targetLanguage || "한국어";

    if (action === "translate") {
      const apiPrompt = isShortTerm
        ? `PDF 문서 [p. ${info.pageNumber}]에서 선택한 단어/표현입니다:\n"""\n${info.text}\n"""\n\n` +
          `현재 페이지의 문맥에 맞는 정확한 ${targetLang} 번역과 핵심 의미(품사·전문용어 맥락 포함)를 간결하게 알려주세요. 만약 이미 ${targetLang}라면 자연스러운 영어로 번역해 주세요.`
        : `PDF 문서 [p. ${info.pageNumber}]에서 선택한 문장입니다:\n"""\n${info.text}\n"""\n\n` +
          `현재 페이지의 문맥을 반영해 자연스럽고 정확하게 ${targetLang}로 번역해 주세요(이미 ${targetLang}인 경우 영어로 번역). 번역문 아래에 핵심 용어나 구문 포인트가 있으면 짧게 덧붙여 주세요.`;

      this.#sendMessage({
        displayPrompt: isShortTerm
          ? `선택한 단어·표현을 ${targetLang}로 번역해 줘.`
          : `선택한 문장을 ${targetLang}로 번역해 줘.`,
        apiPrompt,
        badge: `번역 · p. ${info.pageNumber}`,
        quote: info,
        forcePageNumber: info.pageNumber,
      });
      return;
    }

    if (action === "explain") {
      const apiPrompt = isShortTerm
        ? `PDF 문서 [p. ${info.pageNumber}]에서 선택한 단어/용어입니다:\n"""\n${info.text}\n"""\n\n` +
          `이 문서의 맥락에서 이 용어가 무엇을 의미하는지, 왜 중요한지 알기 쉽게 설명해 주세요.`
        : `PDF 문서 [p. ${info.pageNumber}]에서 선택한 구절입니다:\n"""\n${info.text}\n"""\n\n` +
          `이 구절의 핵심 내용과 문서 내 맥락적 의미를 이해하기 쉽게 풀어서 설명해 주세요.`;

      this.#sendMessage({
        displayPrompt: "선택한 내용을 문서 맥락에 맞게 쉽게 설명해 줘.",
        apiPrompt,
        badge: `설명 · p. ${info.pageNumber}`,
        quote: info,
        forcePageNumber: info.pageNumber,
      });
    }
  }

  #bindEvents() {
    const el = this.#elements;
    const signal = this.#abortSignal;

    el.toggleButton.addEventListener("click", () => this.toggle(), { signal });
    el.closeButton.addEventListener("click", () => this.close(), { signal });
    el.newChatButton.addEventListener(
      "click",
      () => this.#clearConversation(),
      { signal }
    );

    el.settingsToggleButton.addEventListener(
      "click",
      () => this.#switchPanel(!this.#isShowingSettings),
      { signal }
    );
    el.modelBadgeButton.addEventListener(
      "click",
      () => this.#switchPanel(!this.#isShowingSettings),
      { signal }
    );
    el.openSettingsFromBannerButton.addEventListener(
      "click",
      () => this.#switchPanel(true),
      { signal }
    );
    el.settingsBackButton.addEventListener(
      "click",
      () => {
        this.#commitSettingsFromForm(false);
        this.#switchPanel(false);
      },
      { signal }
    );

    el.providerSelect.addEventListener(
      "change",
      () => {
        this.#stashCurrentProviderFormFields();
        this.#activeFormProvider = el.providerSelect.value;
        this.#populateProviderFields(this.#activeFormProvider);
      },
      { signal }
    );

    el.modelSelect.addEventListener(
      "change",
      () => {
        const isCustom = el.modelSelect.value === "custom";
        el.customModelRow.hidden = !isCustom;
        if (isCustom) {
          el.customModelInput.focus();
        }
      },
      { signal }
    );

    el.apiKeyToggleVisButton.addEventListener(
      "click",
      () => {
        const isHidden = el.apiKeyInput.type === "password";
        el.apiKeyInput.type = isHidden ? "text" : "password";
        el.apiKeyToggleVisButton.textContent = isHidden ? "숨김" : "보기";
      },
      { signal }
    );

    el.resetSystemPromptButton.addEventListener(
      "click",
      () => {
        el.systemPromptInput.value = DEFAULT_SYSTEM_PROMPT;
      },
      { signal }
    );

    el.saveSettingsButton.addEventListener(
      "click",
      () => this.#commitSettingsFromForm(true),
      { signal }
    );

    el.selectionQuoteRemoveButton.addEventListener(
      "click",
      () => this.#attachSelectionQuote(null),
      { signal }
    );

    el.chatInput.addEventListener("input", () => this.#autoResizeComposer(), {
      signal,
    });

    el.chatInput.addEventListener(
      "keydown",
      e => {
        if (e.isComposing || e.keyCode === 229) {
          return;
        }
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          this.#handleComposerSubmit();
        }
      },
      { signal }
    );

    el.sendButton.addEventListener(
      "click",
      () => this.#handleComposerSubmit(),
      { signal }
    );

    el.stopButton.addEventListener(
      "click",
      () => {
        this.#streamAbortController?.abort();
      },
      { signal }
    );

    el.quickSummarizePageButton.addEventListener(
      "click",
      () => {
        const page = this.#pdfViewer.currentPageNumber || 1;
        this.#sendMessage({
          displayPrompt: `현재 페이지(p. ${page})의 핵심 내용을 요약해 줘.`,
          apiPrompt: `현재 보고 있는 PDF 페이지 [p. ${page}]의 핵심 내용을 구조화하여 요약해 주세요.`,
          forcePageNumber: page,
        });
      },
      { signal }
    );

    el.quickKeyPointsButton.addEventListener(
      "click",
      () => {
        const page = this.#pdfViewer.currentPageNumber || 1;
        this.#sendMessage({
          displayPrompt: "주요 개념과 핵심 용어를 정리해 줘.",
          apiPrompt: `제공된 PDF 컨텍스트(특히 [p. ${page}] 중심)에서 등장하는 주요 개념과 핵심 용어를 알기 쉽게 정리해 주세요.`,
          forcePageNumber: page,
        });
      },
      { signal }
    );

    // Prevent clicking popover buttons from collapsing selection prematurely.
    el.selectionPopover.addEventListener(
      "pointerdown",
      e => {
        e.preventDefault();
      },
      { signal }
    );

    el.selectionTranslateButton.addEventListener(
      "click",
      () => this.#triggerSelectionAction("translate"),
      { signal }
    );
    el.selectionExplainButton.addEventListener(
      "click",
      () => this.#triggerSelectionAction("explain"),
      { signal }
    );
    el.selectionAskButton.addEventListener(
      "click",
      () => this.#triggerSelectionAction("ask"),
      { signal }
    );

    // Detect drag text selection inside PDF viewer pages.
    document.addEventListener(
      "pointerup",
      e => {
        if (el.selectionPopover.contains(e.target)) {
          return;
        }
        setTimeout(() => this.#evaluatePdfTextSelection(), 15);
      },
      { signal }
    );

    document.addEventListener(
      "pointerdown",
      e => {
        if (!el.selectionPopover.contains(e.target)) {
          this.#hideSelectionPopover();
        }
      },
      { signal }
    );

    el.viewerContainer.addEventListener(
      "keyup",
      e => {
        if (e.key === "Escape") {
          this.#hideSelectionPopover();
          return;
        }
        setTimeout(() => this.#evaluatePdfTextSelection(), 15);
      },
      { signal }
    );

    el.viewerContainer.addEventListener(
      "scroll",
      () => this.#hideSelectionPopover(),
      { signal, passive: true }
    );

    window.addEventListener(
      "resize",
      () => {
        this.#hideSelectionPopover();
        if (this.isOpen) {
          this.#applyWidth(this.#width);
        }
      },
      { signal }
    );

    this.#eventBus.on(
      "pagesinit",
      () => {
        this.#updatePageBadge();
      },
      { signal, ...internalOpt }
    );

    this.#eventBus.on(
      "pagechanging",
      () => {
        this.#updatePageBadge();
      },
      { signal, ...internalOpt }
    );

    this.#eventBus.on(
      "pagesdestroy",
      () => {
        this.#hideSelectionPopover();
        this.#updatePageBadge();
      },
      { signal, ...internalOpt }
    );

    this.#eventBus.on(
      "presentationmodechanged",
      evt => {
        if (evt.state !== PresentationModeState.NORMAL) {
          this.#hideSelectionPopover();
        }
      },
      { signal, ...internalOpt }
    );
  }
}

export { AISidebar };
