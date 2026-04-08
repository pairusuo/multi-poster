const BUILTIN_SITES = {
  x: {
    type: "builtin",
    key: "x",
    label: "X",
    composeUrl: "https://x.com/compose/post",
    hosts: ["x.com", "twitter.com"]
  },
  weibo: {
    type: "builtin",
    key: "weibo",
    label: "微博",
    composeUrl: "https://weibo.com/",
    hosts: ["weibo.com"]
  },
  bsky: {
    type: "builtin",
    key: "bsky",
    label: "Bluesky",
    composeUrl: "https://bsky.app/intent/compose",
    hosts: ["bsky.app"]
  }
};

const PENDING_PREFIX = "pending-fill:";
const activePendingFills = new Set();
const STORAGE_KEYS = {
  customSites: "sites:custom",
  pendingCustomSite: "sites:pendingAdd"
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void handleMessage(message, sender)
    .then((result) => sendResponse(result))
    .catch((error) => {
      console.error("[background] request failed", error);
      sendResponse({
        ok: false,
        message: error instanceof Error ? error.message : "扩展后台执行失败。"
      });
    });

  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  activePendingFills.delete(tabId);
  void clearPendingFill(tabId);
});

chrome.permissions.onAdded.addListener((permissions) => {
  void maybePersistPendingCustomSite(permissions);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "complete") {
    void maybeFillPending(tabId);
  }
});

async function handleMessage(message, sender) {
  switch (message?.type) {
    case "OPEN_SITE":
      return openBuiltinSite(message.siteKey);
    case "OPEN_AND_FILL":
      return openAndFillBuiltinSite(message.siteKey, message.draft);
    case "FILL_ACTIVE_TAB":
      return fillBuiltinActiveTab(message.siteKey, message.draft);
    case "OPEN_CUSTOM_SITE":
      return openCustomSite(message.site);
    case "OPEN_AND_FILL_CUSTOM_SITE":
      return openAndFillCustomSite(message.site, message.draft);
    case "FILL_ACTIVE_CUSTOM_SITE":
      return fillCustomActiveTab(message.site, message.draft);
    case "PAGE_READY":
      return handlePageReady(sender.tab?.id, message.siteKey);
    default:
      return {
        ok: false,
        message: "未知请求。"
      };
  }
}

async function openBuiltinSite(siteKey) {
  const site = requireBuiltinSite(siteKey);
  const tab = await chrome.tabs.create({
    url: site.composeUrl,
    active: true
  });

  return {
    ok: true,
    message: `已打开 ${site.label}。`,
    tabId: tab.id
  };
}

async function openAndFillBuiltinSite(siteKey, draft) {
  const site = requireBuiltinSite(siteKey);
  const normalizedDraft = normalizeDraft(draft);
  if (!hasDraftContent(normalizedDraft)) {
    return {
      ok: false,
      message: "请先准备正文、链接或媒体内容。"
    };
  }

  const openUrl = buildBuiltinOpenAndFillUrl(siteKey, normalizedDraft);
  const tab = await chrome.tabs.create({
    url: openUrl,
    active: true
  });

  if (typeof tab.id !== "number") {
    return {
      ok: false,
      message: "无法创建目标标签页。"
    };
  }

  const pendingDraft = usesBuiltinIntentPrefill(siteKey)
    ? {
        body: "",
        link: "",
        hashtags: "",
        media: normalizedDraft.media
      }
    : normalizedDraft;

  if (hasDraftContent(pendingDraft)) {
    await chrome.storage.session.set({
      [pendingKey(tab.id)]: {
        mode: "builtin",
        siteKey,
        draft: pendingDraft,
        requestId: crypto.randomUUID(),
        createdAt: Date.now()
      }
    });
  }

  return {
    ok: true,
    message: `已打开 ${site.label}，页面准备好后会自动尝试填充草稿。`,
    tabId: tab.id
  };
}

async function fillBuiltinActiveTab(siteKey, draft) {
  const site = requireBuiltinSite(siteKey);
  const normalizedDraft = normalizeDraft(draft);
  if (!hasDraftContent(normalizedDraft)) {
    return {
      ok: false,
      message: "请先准备正文、链接或媒体内容。"
    };
  }

  const [tab] = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });

  if (!tab?.id || !tab.url) {
    return {
      ok: false,
      message: "当前没有可操作的标签页。"
    };
  }

  if (!matchesHosts(tab.url, site.hosts)) {
    return {
      ok: false,
      message: `当前页不在 ${site.label}，请先打开目标站点。`
    };
  }

  if (siteKey === "bsky") {
    return fillActiveBlueskyTab(tab.id, tab.url, normalizedDraft);
  }

  return sendBuiltinFillRequest(tab.id, siteKey, normalizedDraft, crypto.randomUUID());
}

async function openCustomSite(rawSite) {
  const site = normalizeCustomSite(rawSite);
  const tab = await chrome.tabs.create({
    url: site.url,
    active: true
  });

  return {
    ok: true,
    message: `已打开 ${site.label}。`,
    tabId: tab.id
  };
}

async function openAndFillCustomSite(rawSite, draft) {
  const site = normalizeCustomSite(rawSite);
  const normalizedDraft = normalizeDraft(draft);
  if (!hasDraftContent(normalizedDraft)) {
    return {
      ok: false,
      message: "请先准备正文、链接或媒体内容。"
    };
  }

  const tab = await chrome.tabs.create({
    url: site.url,
    active: true
  });

  if (typeof tab.id !== "number") {
    return {
      ok: false,
      message: "无法创建目标标签页。"
    };
  }

  await chrome.storage.session.set({
    [pendingKey(tab.id)]: {
      mode: "custom",
      site,
      draft: normalizedDraft,
      requestId: crypto.randomUUID(),
      createdAt: Date.now()
    }
  });

  return {
    ok: true,
    message: `已打开 ${site.label}，页面准备好后会自动尝试填充草稿。`,
    tabId: tab.id
  };
}

async function fillCustomActiveTab(rawSite, draft) {
  const site = normalizeCustomSite(rawSite);
  const normalizedDraft = normalizeDraft(draft);
  if (!hasDraftContent(normalizedDraft)) {
    return {
      ok: false,
      message: "请先准备正文、链接或媒体内容。"
    };
  }

  const [tab] = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });

  if (!tab?.id || !tab.url) {
    return {
      ok: false,
      message: "当前没有可操作的标签页。"
    };
  }

  if (!matchesHosts(tab.url, site.hosts)) {
    return {
      ok: false,
      message: `当前页不在 ${site.label}，请先打开目标站点。`
    };
  }

  return executeCustomFill(tab.id, site, normalizedDraft, crypto.randomUUID());
}

async function handlePageReady(tabId, siteKey) {
  if (typeof tabId !== "number") {
    return {
      ok: false,
      message: "无法识别当前标签页。"
    };
  }

  return maybeFillPending(tabId, siteKey);
}

async function maybeFillPending(tabId, siteKey = "") {
  if (activePendingFills.has(tabId)) {
    return {
      ok: true,
      message: "草稿正在填充中。"
    };
  }

  const stored = await chrome.storage.session.get(pendingKey(tabId));
  const pending = stored[pendingKey(tabId)];
  if (!pending) {
    return {
      ok: true,
      message: "当前页没有待填充草稿。"
    };
  }

  if (siteKey && (pending.mode !== "builtin" || pending.siteKey !== siteKey)) {
    return {
      ok: true,
      message: "待填充草稿与当前站点不匹配。"
    };
  }

  activePendingFills.add(tabId);
  try {
    let result;
    if (pending.mode === "custom") {
      result = await executeCustomFill(tabId, pending.site, pending.draft, pending.requestId);
    } else {
      result = await sendBuiltinFillRequest(tabId, pending.siteKey, pending.draft, pending.requestId);
    }

    if (result.ok) {
      await clearPendingFill(tabId);
    }

    return result;
  } finally {
    activePendingFills.delete(tabId);
  }
}

async function sendBuiltinFillRequest(tabId, siteKey, draft, requestId = "") {
  try {
    const response = await chrome.tabs.sendMessage(tabId, {
      type: "FILL_DRAFT",
      siteKey,
      draft,
      requestId
    });

    if (!response) {
      return {
        ok: false,
        message: "目标页面没有返回结果。"
      };
    }

    return response;
  } catch (error) {
    if (isMissingReceiverError(error)) {
      return {
        ok: false,
        message: "目标页面脚本尚未就绪，请等待页面完成加载后再试。"
      };
    }

    console.error("[background] send fill failed", error);
    return {
      ok: false,
      message: "目标页面暂时无法通信，请刷新页面后重试。"
    };
  }
}

async function executeCustomFill(tabId, site, draft, requestId = "") {
  try {
    const injections = await chrome.scripting.executeScript({
      target: { tabId },
      func: fillCustomSiteDraftInPage,
      args: [draft, requestId]
    });

    return injections[0]?.result || {
      ok: false,
      message: `${site.label} 页面没有返回结果。`
    };
  } catch (error) {
    console.error("[background] custom fill failed", error);
    return {
      ok: false,
      message: `${site.label} 当前页暂时无法填充，请确认已授权并已打开可编辑页面。`
    };
  }
}

async function maybePersistPendingCustomSite(permissions = {}) {
  const siteStore = await chrome.storage.local.get([
    STORAGE_KEYS.pendingCustomSite,
    STORAGE_KEYS.customSites
  ]);
  const pendingSite = siteStore[STORAGE_KEYS.pendingCustomSite];
  if (!pendingSite) {
    return;
  }

  let site;
  try {
    site = normalizeCustomSite(pendingSite);
  } catch (error) {
    await chrome.storage.local.remove(STORAGE_KEYS.pendingCustomSite);
    return;
  }
  const grantedOrigins = Array.isArray(permissions.origins) ? permissions.origins : [];
  const hasPermission = grantedOrigins.includes(site.originPattern)
    ? true
    : await chrome.permissions.contains({
        origins: [site.originPattern]
      });

  if (!hasPermission) {
    return;
  }

  const storedSites = Array.isArray(siteStore[STORAGE_KEYS.customSites]) ? siteStore[STORAGE_KEYS.customSites] : [];
  if (!storedSites.some((item) => item?.url === site.url)) {
    await chrome.storage.local.set({
      [STORAGE_KEYS.customSites]: [...storedSites, site]
    });
  }

  await chrome.storage.local.remove(STORAGE_KEYS.pendingCustomSite);
}

function fillCustomSiteDraftInPage(draft, requestId) {
  const handledKey = "__manual_multi_poster_custom_requests__";
  const handledRequests = Array.isArray(window[handledKey]) ? window[handledKey] : [];
  window[handledKey] = handledRequests;

  if (requestId && handledRequests.includes(requestId)) {
    return {
      ok: true,
      message: "草稿已在当前页面处理过。"
    };
  }

  const composedText = composeText(draft);
  const editor = findBestEditor();
  if (!editor) {
    return {
      ok: false,
      message: "当前页没找到可写入的输入框或编辑器。"
    };
  }

  fillEditable(editor, composedText);

  let mediaMessage = "";
  if (Array.isArray(draft.media) && draft.media.length) {
    const fileInput = findFileInput();
    if (fileInput) {
      return attachMedia(fileInput, draft.media).then(() => {
        if (requestId) {
          handledRequests.push(requestId);
        }
        mediaMessage = " 已尝试把媒体加入草稿。";
        return {
          ok: true,
          message: `草稿已填入，请检查内容后手动点击发布。${mediaMessage}`.trim()
        };
      });
    }

    mediaMessage = " 未找到媒体上传控件，请手动补充媒体。";
  }

  if (requestId) {
    handledRequests.push(requestId);
  }

  return {
    ok: true,
    message: `草稿已填入，请检查内容后手动点击发布。${mediaMessage}`.trim()
  };

  function composeText(sourceDraft) {
    const parts = [];
    const body = `${sourceDraft.body || ""}`.trim();
    const link = `${sourceDraft.link || ""}`.trim();
    const hashtags = normalizeHashtags(sourceDraft.hashtags);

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

  function normalizeHashtags(rawValue = "") {
    const seen = new Set();
    return rawValue
      .split(/[\s,\n,，]+/g)
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => `${item}`.replace(/^#+|#+$/g, "").trim())
      .filter(Boolean)
      .filter((item) => {
        const key = item.toLowerCase();
        if (seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      })
      .map((item) => `#${item}`);
  }

  function findBestEditor() {
    const selectors = [
      'textarea:not([disabled]):not([readonly])',
      'div[role="textbox"][contenteditable="true"]',
      'div[contenteditable="true"]',
      'input[type="text"]:not([disabled]):not([readonly])',
      'input:not([type]):not([disabled]):not([readonly])'
    ];
    const candidates = [];

    selectors.forEach((selector) => {
      document.querySelectorAll(selector).forEach((element) => {
        if (isVisible(element) && isEditable(element)) {
          candidates.push(element);
        }
      });
    });

    candidates.sort((left, right) => scoreEditor(right) - scoreEditor(left));
    return candidates[0] || null;
  }

  function fillEditable(element, value) {
    if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
      const prototype = Object.getPrototypeOf(element);
      const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
      if (descriptor?.set) {
        descriptor.set.call(element, value);
      } else {
        element.value = value;
      }
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }

    element.focus();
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

  function findFileInput() {
    return document.querySelector('input[type="file"]');
  }

  async function attachMedia(input, mediaItems) {
    const normalizedItems = input.multiple ? mediaItems : mediaItems.slice(0, 1);
    const dataTransfer = new DataTransfer();
    for (const media of normalizedItems) {
      const response = await fetch(media.dataUrl);
      const blob = await response.blob();
      dataTransfer.items.add(new File([blob], media.name, {
        type: media.type || blob.type || "application/octet-stream",
        lastModified: Date.now()
      }));
    }
    input.files = dataTransfer.files;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function isVisible(element) {
    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") {
      return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isEditable(element) {
    if (element instanceof HTMLTextAreaElement) {
      return !element.disabled && !element.readOnly;
    }
    if (element instanceof HTMLInputElement) {
      return !element.disabled && !element.readOnly;
    }
    return element instanceof HTMLElement && element.isContentEditable;
  }

  function scoreEditor(element) {
    const rect = element.getBoundingClientRect();
    let score = rect.width * rect.height;
    if (element.closest("[role='dialog']")) {
      score += 120_000;
    }
    if (element.getAttribute("role") === "textbox") {
      score += 60_000;
    }
    return score;
  }
}

function matchesHosts(urlString, hosts) {
  try {
    const hostname = new URL(urlString).hostname.replace(/^www\./, "");
    return hosts.some((host) => hostname === host || hostname.endsWith(`.${host}`));
  } catch (error) {
    return false;
  }
}

function normalizeDraft(draft = {}) {
  const media = Array.isArray(draft.media)
    ? draft.media
        .filter((item) => item && item.dataUrl && item.name)
        .map((item) => ({
          id: item.id || crypto.randomUUID(),
          name: item.name,
          type: item.type || "application/octet-stream",
          dataUrl: item.dataUrl
        }))
    : [];

  return {
    body: `${draft.body || ""}`.trim(),
    link: `${draft.link || ""}`.trim(),
    hashtags: `${draft.hashtags || ""}`.trim(),
    media
  };
}

function buildXOpenAndFillUrl(draft) {
  const text = composeDraftText(draft, "x");
  if (!text) {
    return BUILTIN_SITES.x.composeUrl;
  }

  const url = new URL("https://twitter.com/intent/tweet");
  url.searchParams.set("text", text);
  return url.toString();
}

function buildBlueskyOpenAndFillUrl(draft) {
  const text = composeDraftText(draft, "bsky");
  if (!text) {
    return BUILTIN_SITES.bsky.composeUrl;
  }

  const url = new URL(BUILTIN_SITES.bsky.composeUrl);
  url.searchParams.set("text", text);
  return url.toString();
}

function buildBuiltinOpenAndFillUrl(siteKey, draft) {
  if (siteKey === "x") {
    return buildXOpenAndFillUrl(draft);
  }

  if (siteKey === "bsky") {
    return buildBlueskyOpenAndFillUrl(draft);
  }

  return requireBuiltinSite(siteKey).composeUrl;
}

function usesBuiltinIntentPrefill(siteKey) {
  return siteKey === "x" || siteKey === "bsky";
}

async function fillActiveBlueskyTab(tabId, currentUrl, draft) {
  const targetUrl = buildBlueskyOpenAndFillUrl(draft);
  const pendingDraft = {
    body: "",
    link: "",
    hashtags: "",
    media: draft.media
  };

  if (hasDraftContent(pendingDraft)) {
    await chrome.storage.session.set({
      [pendingKey(tabId)]: {
        mode: "builtin",
        siteKey: "bsky",
        draft: pendingDraft,
        requestId: crypto.randomUUID(),
        createdAt: Date.now()
      }
    });
  } else {
    await clearPendingFill(tabId);
  }

  if (`${currentUrl || ""}` !== targetUrl) {
    await chrome.tabs.update(tabId, {
      url: targetUrl
    });

    return {
      ok: true,
      message: "已切到 Bluesky 发帖页并填好草稿，请检查后手动发布。"
    };
  }

  if (hasDraftContent(pendingDraft)) {
    const result = await maybeFillPending(tabId, "bsky");
    if (!result.ok) {
      return result;
    }
  }

  return {
    ok: true,
    message: "Bluesky 草稿已填好，请检查后手动发布。"
  };
}

function composeDraftText(draft = {}, siteKey = "") {
  const parts = [];
  const body = `${draft.body || ""}`.trim();
  const link = `${draft.link || ""}`.trim();
  const hashtags = normalizeHashtags(`${draft.hashtags || ""}`, siteKey);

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
    .map((item) => `${item}`.replace(/^#+|#+$/g, "").trim())
    .filter(Boolean)
    .filter((item) => {
      const key = item.toLowerCase();
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .map((item) => (siteKey === "weibo" ? `#${item}#` : `#${item}`));
}

function hasDraftContent(draft) {
  return Boolean(draft.body || draft.link || draft.hashtags || draft.media.length);
}

function requireBuiltinSite(siteKey) {
  const site = BUILTIN_SITES[siteKey];
  if (!site) {
    throw new Error("不支持的站点。");
  }

  return site;
}

function normalizeCustomSite(site = {}) {
  const label = `${site.label || ""}`.trim();
  const rawUrl = `${site.url || ""}`.trim();
  if (!label || !rawUrl) {
    throw new Error("站点名称和地址不能为空。");
  }

  const normalizedUrl = rawUrl.match(/^https?:\/\//i) ? rawUrl : `https://${rawUrl}`;
  const parsed = new URL(normalizedUrl);
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("只支持 http 或 https 站点。");
  }

  parsed.hash = "";
  const hostname = parsed.hostname.replace(/^www\./, "");
  return {
    type: "custom",
    id: `${site.id || crypto.randomUUID()}`,
    label,
    url: parsed.toString(),
    hosts: [hostname],
    tag: hostname,
    originPattern: `${parsed.protocol}//${parsed.hostname}/*`
  };
}

function pendingKey(tabId) {
  return `${PENDING_PREFIX}${tabId}`;
}

async function clearPendingFill(tabId) {
  await chrome.storage.session.remove(pendingKey(tabId));
}

function isMissingReceiverError(error) {
  const message = error instanceof Error ? error.message : `${error || ""}`;
  return message.includes("Could not establish connection. Receiving end does not exist.");
}
