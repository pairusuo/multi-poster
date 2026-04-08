(function initContentScript() {
  const SITE_HANDLERS = {
    x: createXHandler(),
    weibo: createWeiboHandler(),
    bsky: createBlueskyHandler()
  };
  const handledRequestIds = new Set();
  const inFlightRequestIds = new Set();

  const siteKey = detectSiteKey(window.location.hostname);
  if (!siteKey) {
    return;
  }

  void chrome.runtime.sendMessage({
    type: "PAGE_READY",
    siteKey
  }).catch(() => {});

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "FILL_DRAFT" || message.siteKey !== siteKey) {
      return false;
    }

    const requestId = `${message.requestId || ""}`.trim();
    if (requestId && (handledRequestIds.has(requestId) || inFlightRequestIds.has(requestId))) {
      sendResponse({
        ok: true,
        message: "草稿已在当前页面处理过。"
      });
      return false;
    }

    if (requestId) {
      inFlightRequestIds.add(requestId);
    }

    void fillDraft(siteKey, message.draft)
      .then((result) => {
        if (requestId) {
          inFlightRequestIds.delete(requestId);
          if (result.ok) {
            handledRequestIds.add(requestId);
          }
        }
        sendResponse(result);
      })
      .catch((error) => {
        if (requestId) {
          inFlightRequestIds.delete(requestId);
        }
        console.error("[content] fill draft failed", error);
        const result = {
          ok: false,
          message: error instanceof Error ? error.message : "填充草稿失败。"
        };
        showToast(result.message, "error");
        sendResponse(result);
      });

    return true;
  });

  async function fillDraft(currentSiteKey, draft) {
    const handler = SITE_HANDLERS[currentSiteKey];
    if (!handler) {
      return {
        ok: false,
        message: "当前站点还没有适配。"
      };
    }

    const composedText = composeText(draft, currentSiteKey);
    const editor = await handler.ensureEditor();
    if (!editor) {
      const message = "没找到可写入的发帖编辑器，请先打开对应站点的发帖界面。";
      showToast(message, "error");
      return {
        ok: false,
        message
      };
    }

    if (composedText) {
      if (typeof handler.fillText === "function") {
        await handler.fillText(editor, composedText);
      } else {
        await fillEditable(editor, composedText);
      }
    }

    let mediaMessage = "";
    if (Array.isArray(draft.media) && draft.media.length) {
      const attachmentResult = await handler.attachMedia(draft.media);
      mediaMessage = attachmentResult.message ? ` ${attachmentResult.message}` : "";
    }

    const message = `草稿已填入，请检查内容后手动点击发布。${mediaMessage}`.trim();
    showToast(message, "success");
    return {
      ok: true,
      message
    };
  }

  function createXHandler() {
    const editorSelectors = [
      'div[data-testid="tweetTextarea_0"]',
      'div[role="textbox"][contenteditable="true"]'
    ];

    return {
      ensureEditor: async () => {
        const existing = findBestEditor(editorSelectors);
        if (existing) {
          return existing;
        }

        clickFirst([
          '[data-testid="SideNav_NewTweet_Button"]',
          'a[href="/compose/post"]',
          'a[href="/compose/tweet"]'
        ]);

        return waitForEditor(editorSelectors, 12_000);
      },
      fillText: async (editor, text) => {
        await overwriteEditable(editor, text);
        if (editableMatches(editor, text)) {
          return;
        }

        await sleep(220);
        const latestEditor = findBestEditor(editorSelectors) || editor;
        await overwriteEditable(latestEditor, text);
        if (!editableMatches(latestEditor, text)) {
          throw new Error("X 文本填充未完全生效，请重试。");
        }
      },
      attachMedia: async (mediaItems) => {
        const input = await waitForElement([
          'input[data-testid="fileInput"]',
          'input[type="file"][accept*="image"]',
          'input[type="file"]'
        ], 8_000);

        if (!input) {
          return {
            ok: false,
            message: "未找到媒体上传控件，请手动上传图片或视频。"
          };
        }

        await assignFiles(input, mediaItems);
        return {
          ok: true,
          message: "已尝试把媒体加入草稿。"
        };
      }
    };
  }

  function createWeiboHandler() {
    const editorSelectors = [
      'textarea[placeholder*="微博"]',
      'textarea[placeholder*="新鲜事"]',
      'textarea[aria-label*="微博"]',
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]',
      "textarea"
    ];

    return {
      ensureEditor: async () => {
        const existing = findBestEditor(editorSelectors);
        if (existing) {
          return existing;
        }

        clickByText([
          "发微博",
          "写微博",
          "发布",
          "有什么新鲜事想告诉大家"
        ]);

        return waitForEditor(editorSelectors, 12_000);
      },
      attachMedia: async (mediaItems) => {
        const input = await waitForElement([
          'input[type="file"][accept*="image"]',
          'input[type="file"]'
        ], 8_000);

        if (!input) {
          return {
            ok: false,
            message: "微博页面未找到媒体上传控件，请手动补充图片。"
          };
        }

        await assignFiles(input, mediaItems);
        return {
          ok: true,
          message: "已尝试把媒体加入微博草稿。"
        };
      }
    };
  }

  function createBlueskyHandler() {
    const editorSelectors = [
      'div[role="textbox"][contenteditable="true"]',
      'div[contenteditable="true"]',
      "textarea"
    ];
    const composeButtonSelectors = [
      'button[aria-label*="New post"]',
      'button[aria-label*="Compose"]',
      'button[aria-label*="新帖文"]',
      'button[aria-label*="发帖"]',
      'a[href="/intent/compose"]',
      'a[href="/compose/post"]'
    ];
    const composeButtonTexts = [
      "New post",
      "Compose",
      "Post",
      "发帖",
      "发布",
      "新帖文",
      "写点什么"
    ];
    const postActionTexts = [
      "Post",
      "发布",
      "发帖",
      "Reply",
      "回复"
    ];

    return {
      ensureEditor: async () => {
        const existing = findBlueskyComposeEditor();
        if (existing) {
          return existing;
        }

        clickFirst(composeButtonSelectors);
        clickByText(composeButtonTexts, "button, a, div[role='button']");

        const editor = await waitForTruthy(findBlueskyComposeEditor, 12_000, 250);
        if (editor) {
          return editor;
        }

        return null;
      },
      attachMedia: async (mediaItems) => {
        const input = await waitForElement([
          'input[type="file"][accept*="image"]',
          'input[type="file"]'
        ], 8_000);

        if (!input) {
          return {
            ok: false,
            message: "Bluesky 页面未找到媒体上传控件，请手动添加图片。"
          };
        }

        await assignFiles(input, mediaItems);
        return {
          ok: true,
          message: "已尝试把媒体加入 Bluesky 草稿。"
        };
      }
    };

    function findBlueskyComposeEditor() {
      const modalRoots = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]')).filter(isVisible);
      for (const root of modalRoots) {
        const editor = findBestEditorInRoot(root, editorSelectors, isBlueskyComposeEditor);
        if (editor) {
          return editor;
        }
      }

      return findBestEditor(editorSelectors, isBlueskyComposeEditor);
    }

    function isBlueskyComposeEditor(element) {
      if (isLikelySearchField(element) || element.closest("header, nav, aside")) {
        return false;
      }

      const rect = element.getBoundingClientRect();
      const hintText = collectElementHintText(element);
      const isComposePath = window.location.pathname.startsWith("/intent/compose") || window.location.pathname.startsWith("/compose/post");

      if (element.closest("[role='dialog'], [aria-modal='true']")) {
        return true;
      }

      if (isComposePath) {
        return true;
      }

      if (
        hintText.includes("post") ||
        hintText.includes("reply") ||
        hintText.includes("what") ||
        hintText.includes("帖") ||
        hintText.includes("发帖")
      ) {
        return true;
      }

      return rect.width >= 220 && rect.height >= 40 && hasNearbyActionButton(element, postActionTexts, 2);
    }
  }

  function detectSiteKey(hostname) {
    const normalized = hostname.replace(/^www\./, "");
    if (normalized === "x.com" || normalized.endsWith(".x.com")) {
      return "x";
    }
    if (normalized === "twitter.com" || normalized.endsWith(".twitter.com")) {
      return "x";
    }
    if (normalized === "weibo.com" || normalized.endsWith(".weibo.com")) {
      return "weibo";
    }
    if (normalized === "bsky.app" || normalized.endsWith(".bsky.app")) {
      return "bsky";
    }
    return null;
  }

  function composeText(draft = {}, siteKey = "") {
    const parts = [];
    const body = `${draft.body || ""}`.trim();
    const link = `${draft.link || ""}`.trim();
    const hashtags = normalizeHashtags(draft.hashtags, siteKey);

    if (body) {
      parts.push(body);
    }
    if (link) {
      parts.push(link);
    }
    if (hashtags.length) {
      parts.push(hashtags.join(" "));
    }

    return parts.join("\n\n").trim();
  }

  function normalizeHashtags(rawValue = "", siteKey = "") {
    const seen = new Set();
    return rawValue
      .split(/[\s,\n,，]+/g)
      .map((item) => item.trim())
      .filter(Boolean)
      .map(cleanHashtagToken)
      .filter(Boolean)
      .filter((item) => {
        const key = item.toLowerCase();
        if (seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      })
      .map((item) => formatHashtag(item, siteKey));
  }

  function cleanHashtagToken(value) {
    return `${value || ""}`.replace(/^#+|#+$/g, "").trim();
  }

  function formatHashtag(value, siteKey) {
    if (siteKey === "weibo") {
      return `#${value}#`;
    }

    return `#${value}`;
  }

  function findBestEditor(selectors, predicate = null) {
    return findBestEditorInRoot(document, selectors, predicate);
  }

  function findBestEditorInRoot(root, selectors, predicate = null) {
    const unique = new Set();
    const candidates = [];
    selectors.forEach((selector) => {
      root.querySelectorAll(selector).forEach((element) => {
        if (!unique.has(element) && isEditable(element) && isVisible(element) && (!predicate || predicate(element))) {
          unique.add(element);
          candidates.push(element);
        }
      });
    });

    candidates.sort((left, right) => scoreEditor(right) - scoreEditor(left));
    return candidates[0] || null;
  }

  async function waitForEditor(selectors, timeoutMs, predicate = null) {
    return waitForTruthy(() => findBestEditor(selectors, predicate), timeoutMs, 250);
  }

  async function waitForElement(selectors, timeoutMs) {
    return waitForTruthy(() => {
      for (const selector of selectors) {
        const match = Array.from(document.querySelectorAll(selector)).find((element) => isVisible(element) || element.type === "file");
        if (match) {
          return match;
        }
      }
      return null;
    }, timeoutMs, 250);
  }

  function clickFirst(selectors) {
    for (const selector of selectors) {
      const candidate = Array.from(document.querySelectorAll(selector)).find(isVisible);
      if (candidate) {
        candidate.click();
        return true;
      }
    }
    return false;
  }

  function clickByText(patterns, selector = "button, a, div[role='button'], span, div") {
    const candidates = Array.from(document.querySelectorAll(selector));
    for (const element of candidates) {
      if (!isVisible(element)) {
        continue;
      }

      const text = normalizeText(element.innerText);
      if (!text) {
        continue;
      }

      if (patterns.some((pattern) => text.includes(normalizeText(pattern)))) {
        element.click();
        return true;
      }
    }
    return false;
  }

  function hasNearbyActionButton(element, patterns, maxDepth = 5) {
    let current = element;
    for (let depth = 0; current && depth < maxDepth; depth += 1, current = current.parentElement) {
      const buttons = Array.from(current.querySelectorAll("button, div[role='button'], a"));
      const matched = buttons.some((button) => {
        if (button === element || !isVisible(button)) {
          return false;
        }

        const text = normalizeText(button.innerText || button.getAttribute("aria-label") || "");
        return Boolean(text) && patterns.some((pattern) => text.includes(normalizeText(pattern)));
      });

      if (matched) {
        return true;
      }
    }

    return false;
  }

  function collectElementHintText(element) {
    const parts = [
      element.getAttribute("placeholder"),
      element.getAttribute("aria-label"),
      element.getAttribute("name"),
      element.getAttribute("id"),
      element.getAttribute("title"),
      element.getAttribute("data-testid")
    ];

    if (typeof element.className === "string") {
      parts.push(element.className);
    }

    return normalizeText(parts.filter(Boolean).join(" "));
  }

  function isLikelySearchField(element) {
    const searchPatterns = ["search", "搜索", "discover", "explore", "find"];
    let current = element;

    for (let depth = 0; current && depth < 3; depth += 1, current = current.parentElement) {
      const hintText = collectElementHintText(current);
      if (searchPatterns.some((pattern) => hintText.includes(normalizeText(pattern)))) {
        return true;
      }
    }

    return false;
  }

  async function fillEditable(element, text) {
    if (editableMatches(element, text)) {
      return;
    }

    if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
      setInputValue(element, text);
      return;
    }

    if (!element.isContentEditable) {
      element.focus();
      element.textContent = text;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }

    element.focus();
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(element);
      selection.removeAllRanges();
      selection.addRange(range);
    }

    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, text);
    } catch (error) {
      inserted = false;
    }

    if (!inserted || normalizeText(element.innerText) !== normalizeText(text)) {
      element.innerHTML = "";
      text.split("\n").forEach((line, index, lines) => {
        element.appendChild(document.createTextNode(line));
        if (index < lines.length - 1) {
          element.appendChild(document.createElement("br"));
        }
      });
    }

    element.dispatchEvent(new InputEvent("input", {
      bubbles: true,
      inputType: "insertText",
      data: text
    }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  async function overwriteEditable(element, text) {
    if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
      setInputValue(element, text);
      return;
    }

    if (!element.isContentEditable) {
      element.focus();
      element.textContent = text;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }

    element.focus();
    setContentEditableText(element, text);
  }

  async function assignFiles(input, mediaItems) {
    const normalizedItems = input.multiple ? mediaItems : mediaItems.slice(0, 1);
    const dataTransfer = new DataTransfer();

    for (const media of normalizedItems) {
      const file = await dataUrlToFile(media);
      dataTransfer.items.add(file);
    }

    input.files = dataTransfer.files;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  async function dataUrlToFile(media) {
    const response = await fetch(media.dataUrl);
    const blob = await response.blob();
    return new File([blob], media.name, {
      type: media.type || blob.type || "application/octet-stream",
      lastModified: Date.now()
    });
  }

  function setInputValue(element, value) {
    const prototype = Object.getPrototypeOf(element);
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
    if (descriptor?.set) {
      descriptor.set.call(element, value);
    } else {
      element.value = value;
    }

    element.focus();
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function setContentEditableText(element, value) {
    element.focus();
    element.click();
    element.innerHTML = "";
    value.split("\n").forEach((line, index, lines) => {
      element.appendChild(document.createTextNode(line));
      if (index < lines.length - 1) {
        element.appendChild(document.createElement("br"));
      }
    });
    element.dispatchEvent(new InputEvent("input", {
      bubbles: true,
      inputType: "insertReplacementText",
      data: value
    }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function editableMatches(element, expectedText) {
    return normalizeComparableText(readEditableText(element)) === normalizeComparableText(expectedText);
  }

  function readEditableText(element) {
    if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
      return element.value || "";
    }

    return element.innerText || element.textContent || "";
  }

  function normalizeComparableText(value) {
    return `${value || ""}`.replace(/\r\n/g, "\n").replace(/\u00a0/g, " ").trim();
  }

  function isEditable(element) {
    if (!(element instanceof HTMLElement)) {
      return false;
    }

    if (element instanceof HTMLTextAreaElement) {
      return !element.disabled && !element.readOnly;
    }

    if (element instanceof HTMLInputElement) {
      return ["text", "search", "url"].includes(element.type) && !element.disabled && !element.readOnly;
    }

    return element.isContentEditable;
  }

  function isVisible(element) {
    if (!(element instanceof HTMLElement)) {
      return false;
    }

    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }

    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function scoreEditor(element) {
    const rect = element.getBoundingClientRect();
    const placeholder = normalizeText(element.getAttribute("placeholder") || "");
    const role = normalizeText(element.getAttribute("role") || "");
    const label = normalizeText(element.getAttribute("aria-label") || "");
    let score = rect.width * rect.height;

    if (element.closest("[role='dialog']")) {
      score += 120_000;
    }
    if (role.includes("textbox")) {
      score += 90_000;
    }
    if (placeholder.includes("微博") || placeholder.includes("post") || placeholder.includes("what")) {
      score += 40_000;
    }
    if (label.includes("post") || label.includes("微博")) {
      score += 30_000;
    }

    return score;
  }

  async function waitForTruthy(factory, timeoutMs, intervalMs) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      const result = factory();
      if (result) {
        return result;
      }
      await sleep(intervalMs);
    }
    return null;
  }

  function sleep(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  function normalizeText(value) {
    return `${value || ""}`.replace(/\s+/g, " ").trim().toLowerCase();
  }

  function showToast(message, tone = "success") {
    const existing = document.getElementById("__manual_multi_poster_toast__");
    existing?.remove();

    const toast = document.createElement("div");
    toast.id = "__manual_multi_poster_toast__";
    toast.textContent = message;
    toast.style.position = "fixed";
    toast.style.right = "20px";
    toast.style.bottom = "20px";
    toast.style.zIndex = "2147483647";
    toast.style.maxWidth = "360px";
    toast.style.padding = "12px 14px";
    toast.style.borderRadius = "14px";
    toast.style.color = "#ffffff";
    toast.style.background = tone === "error" ? "rgba(176, 44, 44, 0.94)" : "rgba(20, 95, 87, 0.94)";
    toast.style.boxShadow = "0 14px 30px rgba(0, 0, 0, 0.18)";
    toast.style.font = '13px/1.45 "Segoe UI", sans-serif';
    document.documentElement.appendChild(toast);

    window.setTimeout(() => {
      toast.remove();
    }, 3600);
  }
})();
