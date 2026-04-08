const STORAGE_KEYS = {
  draft: "draft:text",
  media: "draft:media",
  customSites: "sites:custom",
  removedBuiltinSiteKeys: "sites:removedBuiltins",
  pendingCustomSite: "sites:pendingAdd"
};

const BUILTIN_SITES = [
  {
    type: "builtin",
    id: "builtin:x",
    key: "x",
    label: "X",
    tag: "x.com",
    hosts: ["x.com", "twitter.com"]
  },
  {
    type: "builtin",
    id: "builtin:weibo",
    key: "weibo",
    label: "微博",
    tag: "weibo.com",
    hosts: ["weibo.com"]
  },
  {
    type: "builtin",
    id: "builtin:bsky",
    key: "bsky",
    label: "Bluesky",
    tag: "bsky.app",
    hosts: ["bsky.app"]
  }
];

const state = {
  draft: {
    body: "",
    link: "",
    hashtags: "",
    media: []
  },
  activeTabUrl: "",
  activeTabTitle: "",
  customSites: [],
  removedBuiltinSiteKeys: [],
  isAddSiteOpen: false
};

const bodyInput = document.querySelector("#bodyInput");
const linkInput = document.querySelector("#linkInput");
const hashtagsInput = document.querySelector("#hashtagsInput");
const mediaInput = document.querySelector("#mediaInput");
const mediaList = document.querySelector("#mediaList");
const mediaMeta = document.querySelector("#mediaMeta");
const mediaPickerTitle = document.querySelector("#mediaPickerTitle");
const mediaPickerHint = document.querySelector("#mediaPickerHint");
const mediaPickerAction = document.querySelector("#mediaPickerAction");
const draftStats = document.querySelector("#draftStats");
const clearDraftButton = document.querySelector("#clearDraftButton");
const copyTextButton = document.querySelector("#copyTextButton");
const siteList = document.querySelector("#siteList");
const toggleAddSiteButton = document.querySelector("#toggleAddSiteButton");
const addSiteForm = document.querySelector("#addSiteForm");
const siteNameInput = document.querySelector("#siteNameInput");
const siteUrlInput = document.querySelector("#siteUrlInput");
const cancelAddSiteButton = document.querySelector("#cancelAddSiteButton");

void init();

async function init() {
  await hydrateState();
  const recoveredSite = await recoverPendingCustomSite();
  bindEvents();
  renderAll();
  await refreshActiveTab();
  if (recoveredSite) {
    showBanner(`已完成 ${recoveredSite.label} 的授权并保存站点。`);
  }
}

function bindEvents() {
  bodyInput.addEventListener("input", handleDraftInput);
  linkInput.addEventListener("input", handleDraftInput);
  hashtagsInput.addEventListener("input", handleDraftInput);
  mediaInput.addEventListener("change", handleMediaSelect);
  mediaList.addEventListener("click", handleMediaListClick);
  clearDraftButton.addEventListener("click", handleClearDraft);
  copyTextButton.addEventListener("click", handleCopyText);
  toggleAddSiteButton.addEventListener("click", toggleAddSiteForm);
  addSiteForm.addEventListener("submit", handleAddSiteSubmit);
  cancelAddSiteButton.addEventListener("click", closeAddSiteForm);
  siteList.addEventListener("click", handleSiteListClick);
}

async function hydrateState() {
  const [textStore, mediaStore, siteStore, removedBuiltinStore, legacyHiddenBuiltinStore] = await Promise.all([
    chrome.storage.local.get(STORAGE_KEYS.draft),
    chrome.storage.session.get(STORAGE_KEYS.media),
    chrome.storage.local.get(STORAGE_KEYS.customSites),
    chrome.storage.local.get(STORAGE_KEYS.removedBuiltinSiteKeys),
    chrome.storage.local.get("sites:hiddenBuiltins")
  ]);

  const storedDraft = textStore[STORAGE_KEYS.draft] || {};
  const storedMedia = mediaStore[STORAGE_KEYS.media] || [];
  const storedSites = siteStore[STORAGE_KEYS.customSites] || [];
  const removedBuiltinSiteKeys =
    removedBuiltinStore[STORAGE_KEYS.removedBuiltinSiteKeys] ||
    legacyHiddenBuiltinStore["sites:hiddenBuiltins"] ||
    [];

  state.draft = {
    body: storedDraft.body || "",
    link: storedDraft.link || "",
    hashtags: storedDraft.hashtags || "",
    media: Array.isArray(storedMedia) ? storedMedia : []
  };
  state.customSites = Array.isArray(storedSites) ? storedSites : [];
  state.removedBuiltinSiteKeys = Array.isArray(removedBuiltinSiteKeys) ? removedBuiltinSiteKeys : [];
}

async function refreshActiveTab() {
  const [tab] = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });

  state.activeTabUrl = tab?.url || "";
  state.activeTabTitle = tab?.title || "";
  renderSites();
}

function handleDraftInput() {
  state.draft.body = bodyInput.value;
  state.draft.link = linkInput.value;
  state.draft.hashtags = hashtagsInput.value;
  syncBodyHeight();
  void persistTextDraft();
  renderStats();
}

async function handleMediaSelect(event) {
  const fileList = Array.from(event.target.files || []);
  if (!fileList.length) {
    return;
  }

  const encoded = await Promise.all(fileList.map(readFileAsDataUrl));
  const nextMedia = encoded.map((item) => ({
    id: crypto.randomUUID(),
    name: item.file.name,
    type: item.file.type || "application/octet-stream",
    dataUrl: item.dataUrl
  }));

  const totalSize = calculateDraftPayloadSize([...state.draft.media, ...nextMedia]);
  if (totalSize > 7_000_000) {
    showBanner("媒体内容过大，建议少选几张图或缩小文件后再试。", true);
    mediaInput.value = "";
    return;
  }

  state.draft.media = [...state.draft.media, ...nextMedia];
  mediaInput.value = "";
  await persistMediaDraft();
  renderMedia();
}

async function handleMediaListClick(event) {
  const trigger = event.target.closest("[data-remove-media-id]");
  if (!trigger) {
    return;
  }

  const mediaId = trigger.dataset.removeMediaId;
  state.draft.media = state.draft.media.filter((item) => item.id !== mediaId);
  await persistMediaDraft();
  renderMedia();
}

async function handleClearDraft() {
  state.draft = {
    body: "",
    link: "",
    hashtags: "",
    media: []
  };

  bodyInput.value = "";
  linkInput.value = "";
  hashtagsInput.value = "";
  mediaInput.value = "";
  await Promise.all([
    chrome.storage.local.remove(STORAGE_KEYS.draft),
    chrome.storage.session.remove(STORAGE_KEYS.media)
  ]);

  renderAll();
  showBanner("草稿已清空。");
}

async function handleCopyText() {
  const formatted = composeText(state.draft);
  if (!formatted) {
    showBanner("没有可复制的文案。", true);
    return;
  }

  try {
    await navigator.clipboard.writeText(formatted);
    showBanner("组合文案已复制。");
  } catch (error) {
    showBanner("复制失败，请检查浏览器剪贴板权限。", true);
  }
}

async function handleSiteListClick(event) {
  const button = event.target.closest("[data-action]");
  if (!button) {
    return;
  }

  const site = getSiteById(button.dataset.siteId);
  if (!site) {
    showBanner("未找到目标站点。", true);
    return;
  }

  if (button.dataset.action === "remove") {
    await removeSite(site);
    await refreshActiveTab();
    return;
  }

  try {
    const response = await dispatchSiteAction(button.dataset.action, site);
    showBanner(response?.message || "操作完成。", !response?.ok);
  } catch (error) {
    console.error("[popup] site action failed", error);
    showBanner("站点操作失败，请稍后重试。", true);
  }

  await refreshActiveTab();
}

async function dispatchSiteAction(action, site) {
  if (site.type === "custom") {
    return chrome.runtime.sendMessage({
      type: customActionToMessage(action),
      site,
      draft: getDraftPayload()
    });
  }

  return chrome.runtime.sendMessage({
    type: builtinActionToMessage(action),
    siteKey: site.key,
    draft: getDraftPayload()
  });
}

function renderAll() {
  bodyInput.value = state.draft.body;
  linkInput.value = state.draft.link;
  hashtagsInput.value = state.draft.hashtags;
  syncBodyHeight();
  renderMedia();
  renderStats();
  renderSites();
  renderAddSiteForm();
}

function syncBodyHeight() {
  bodyInput.style.height = "0px";
  bodyInput.style.height = `${bodyInput.scrollHeight}px`;
}

function renderMedia() {
  const media = state.draft.media;
  mediaMeta.textContent = media.length ? `${media.length} 个媒体文件` : "未选择媒体";
  mediaPickerTitle.textContent = media.length ? `已选择 ${media.length} 个文件` : "选择图片或视频";
  mediaPickerHint.textContent = media.length
    ? "还可以继续添加图片或视频，下面会同步显示预览。"
    : "支持多选，建议先准备好素材再发布。";
  mediaPickerAction.textContent = media.length ? "继续添加" : "浏览文件";

  if (!media.length) {
    mediaList.classList.add("empty");
    mediaList.innerHTML = '<p class="empty-state">先选好图片或视频，再到下方站点填充。</p>';
    return;
  }

  mediaList.classList.remove("empty");
  mediaList.innerHTML = media
    .map((item) => {
      const preview = item.type.startsWith("image/")
        ? `<img class="media-thumb" src="${item.dataUrl}" alt="${escapeHtml(item.name)}">`
        : `<div class="media-file">${escapeHtml(mediaKind(item.type))}</div>`;

      return `
        <article class="media-item">
          ${preview}
          <div class="media-info">
            <strong class="media-name">${escapeHtml(item.name)}</strong>
            <span class="media-type">${escapeHtml(item.type || "未知类型")}</span>
          </div>
          <button class="ghost-button icon-button" type="button" data-remove-media-id="${item.id}" aria-label="删除媒体">×</button>
        </article>
      `;
    })
    .join("");
}

function renderStats() {
  const text = composeText(state.draft);
  draftStats.textContent = `${text.length} 字`;
}

function renderSites() {
  const activeSiteId = detectActiveSiteId();
  const sites = getSortedSites(activeSiteId);

  siteList.innerHTML = sites
    .map((site) => renderSiteCard(site, site.id === activeSiteId))
    .join("");
}

function renderSiteCard(site, isCurrentSite) {
  return `
    <article class="site-card${isCurrentSite ? " is-current-site" : ""}" data-site-id="${escapeHtml(site.id)}">
      <div class="site-card-head">
        <h3>${escapeHtml(site.label)}</h3>
        <div class="site-card-meta">
          <span class="tag">${escapeHtml(site.tag)}</span>
          <button class="ghost-button site-remove-button" type="button" data-action="remove" data-site-id="${escapeHtml(site.id)}">删除</button>
        </div>
      </div>
      <div class="site-actions">
        <button class="ghost-button" type="button" data-action="open" data-site-id="${escapeHtml(site.id)}">打开站点</button>
        <button class="secondary-button" type="button" data-action="fill" data-site-id="${escapeHtml(site.id)}">填充当前页</button>
        <button class="primary-button" type="button" data-action="open-and-fill" data-site-id="${escapeHtml(site.id)}">打开并填充</button>
      </div>
    </article>
  `;
}

function renderAddSiteForm() {
  addSiteForm.hidden = !state.isAddSiteOpen;
  toggleAddSiteButton.textContent = state.isAddSiteOpen ? "收起" : "添加站点";
}

async function toggleAddSiteForm() {
  state.isAddSiteOpen = !state.isAddSiteOpen;
  if (state.isAddSiteOpen) {
    await refreshActiveTab();
    prefillAddSiteFormFromActiveTab();
  }
  renderAddSiteForm();

  if (state.isAddSiteOpen) {
    siteNameInput.focus();
  }
}

function closeAddSiteForm() {
  state.isAddSiteOpen = false;
  addSiteForm.reset();
  renderAddSiteForm();
}

function prefillAddSiteFormFromActiveTab() {
  if (!isPrefillableSiteUrl(state.activeTabUrl)) {
    return;
  }

  siteUrlInput.value = state.activeTabUrl;
  siteNameInput.value = buildSuggestedSiteLabel(state.activeTabTitle, state.activeTabUrl);
}

async function handleAddSiteSubmit(event) {
  event.preventDefault();

  let site;
  try {
    site = buildCustomSite(siteNameInput.value, siteUrlInput.value);
  } catch (error) {
    showBanner(error instanceof Error ? error.message : "站点信息无效。", true);
    return;
  }

  const builtinSite = findBuiltinSiteByUrl(site.url);
  if (builtinSite && !state.removedBuiltinSiteKeys.includes(builtinSite.key)) {
    showBanner("这个内置站点已经存在。", true);
    return;
  }

  if (state.customSites.some((item) => item.url === site.url)) {
    showBanner("这个站点已经添加过了。", true);
    return;
  }

  await chrome.storage.local.set({
    [STORAGE_KEYS.pendingCustomSite]: site
  });

  const granted = await chrome.permissions.request({
    origins: [site.originPattern]
  });
  if (!granted) {
    await chrome.storage.local.remove(STORAGE_KEYS.pendingCustomSite);
    showBanner("没有拿到该站点权限，无法保存。", true);
    return;
  }

  const result = await persistCustomSite(site);
  state.customSites = result.sites;
  await chrome.storage.local.remove(STORAGE_KEYS.pendingCustomSite);

  closeAddSiteForm();
  renderSites();
  showBanner(`已添加 ${result.site.label}。`);
}

async function removeSite(site) {
  if (site.type === "builtin") {
    if (!state.removedBuiltinSiteKeys.includes(site.key)) {
      state.removedBuiltinSiteKeys = [...state.removedBuiltinSiteKeys, site.key];
      await chrome.storage.local.set({
        [STORAGE_KEYS.removedBuiltinSiteKeys]: state.removedBuiltinSiteKeys
      });
    }
    renderSites();
    showBanner(`已删除 ${site.label}。`);
    return;
  }

  state.customSites = state.customSites.filter((item) => item.id !== site.id);
  await chrome.storage.local.set({
    [STORAGE_KEYS.customSites]: state.customSites
  });

  if (site.originPattern) {
    try {
      await chrome.permissions.remove({
        origins: [site.originPattern]
      });
    } catch (error) {
      console.warn("[popup] remove origin permission failed", error);
    }
  }

  renderSites();
  showBanner(`已删除 ${site.label}。`);
}

function getSiteById(siteId = "") {
  return getAllSites().find((site) => site.id === siteId) || null;
}

function getAllSites() {
  return [
    ...BUILTIN_SITES.filter((site) => !state.removedBuiltinSiteKeys.includes(site.key)),
    ...state.customSites
  ];
}

function getSortedSites(activeSiteId) {
  return getAllSites()
    .map((site, index) => ({ site, index }))
    .sort((left, right) => compareSites(left.site, right.site, activeSiteId, left.index, right.index))
    .map((entry) => entry.site);
}

function compareSites(leftSite, rightSite, activeSiteId, leftIndex, rightIndex) {
  if (leftSite.id === activeSiteId && rightSite.id !== activeSiteId) {
    return -1;
  }

  if (rightSite.id === activeSiteId && leftSite.id !== activeSiteId) {
    return 1;
  }

  return leftIndex - rightIndex;
}

function detectActiveSiteId() {
  if (!state.activeTabUrl) {
    return "";
  }

  return getAllSites().find((site) => matchesSite(state.activeTabUrl, site.hosts))?.id || "";
}

function showBanner() {}

async function recoverPendingCustomSite() {
  const siteStore = await chrome.storage.local.get(STORAGE_KEYS.pendingCustomSite);
  const pendingSite = siteStore[STORAGE_KEYS.pendingCustomSite];
  if (!pendingSite) {
    return null;
  }

  let site;
  try {
    site = normalizeCustomSiteRecord(pendingSite);
  } catch (error) {
    await chrome.storage.local.remove(STORAGE_KEYS.pendingCustomSite);
    return null;
  }

  const hasPermission = await chrome.permissions.contains({
    origins: [site.originPattern]
  });
  if (!hasPermission) {
    await chrome.storage.local.remove(STORAGE_KEYS.pendingCustomSite);
    return null;
  }

  const result = await persistCustomSite(site);
  state.customSites = result.sites;
  await chrome.storage.local.remove(STORAGE_KEYS.pendingCustomSite);
  return result.site;
}

async function persistCustomSite(site) {
  const normalizedSite = normalizeCustomSiteRecord(site);
  const siteStore = await chrome.storage.local.get(STORAGE_KEYS.customSites);
  const storedSites = Array.isArray(siteStore[STORAGE_KEYS.customSites]) ? siteStore[STORAGE_KEYS.customSites] : [];
  const existingSite = storedSites.find((item) => item?.url === normalizedSite.url) || null;
  if (existingSite) {
    return {
      added: false,
      site: existingSite,
      sites: storedSites
    };
  }

  const nextSites = [...storedSites, normalizedSite];
  await chrome.storage.local.set({
    [STORAGE_KEYS.customSites]: nextSites
  });

  return {
    added: true,
    site: normalizedSite,
    sites: nextSites
  };
}

async function persistTextDraft() {
  await chrome.storage.local.set({
    [STORAGE_KEYS.draft]: {
      body: state.draft.body,
      link: state.draft.link,
      hashtags: state.draft.hashtags
    }
  });
}

async function persistMediaDraft() {
  await chrome.storage.session.set({
    [STORAGE_KEYS.media]: state.draft.media
  });
}

function getDraftPayload() {
  return {
    body: state.draft.body.trim(),
    link: state.draft.link.trim(),
    hashtags: state.draft.hashtags.trim(),
    media: state.draft.media
  };
}

function composeText(draft) {
  const parts = [];
  if (draft.body?.trim()) {
    parts.push(draft.body.trim());
  }

  if (draft.link?.trim()) {
    parts.push(draft.link.trim());
  }

  const hashtags = normalizeHashtags(draft.hashtags);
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

function builtinActionToMessage(action) {
  switch (action) {
    case "open":
      return "OPEN_SITE";
    case "fill":
      return "FILL_ACTIVE_TAB";
    case "open-and-fill":
      return "OPEN_AND_FILL";
    default:
      throw new Error("未知站点动作。");
  }
}

function customActionToMessage(action) {
  switch (action) {
    case "open":
      return "OPEN_CUSTOM_SITE";
    case "fill":
      return "FILL_ACTIVE_CUSTOM_SITE";
    case "open-and-fill":
      return "OPEN_AND_FILL_CUSTOM_SITE";
    default:
      throw new Error("未知站点动作。");
  }
}

function matchesSite(urlString, hosts) {
  try {
    const hostname = new URL(urlString).hostname.replace(/^www\./, "");
    return hosts.some((host) => hostname === host || hostname.endsWith(`.${host}`));
  } catch (error) {
    return false;
  }
}

function buildCustomSite(labelValue, urlValue) {
  const label = `${labelValue || ""}`.trim();
  const rawUrl = `${urlValue || ""}`.trim();
  if (!label || !rawUrl) {
    throw new Error("站点名称和地址不能为空。");
  }

  return normalizeCustomSiteRecord({
    label,
    url: rawUrl
  });
}

function normalizeCustomSiteRecord(site = {}) {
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
    id: `${site.id || `custom:${crypto.randomUUID()}`}`,
    label,
    url: parsed.toString(),
    hosts: [hostname],
    tag: hostname,
    originPattern: `${parsed.protocol}//${parsed.hostname}/*`
  };
}

function isPrefillableSiteUrl(urlString = "") {
  return /^https?:\/\//i.test(`${urlString}`.trim());
}

function buildSuggestedSiteLabel(titleValue = "", urlString = "") {
  const normalizedTitle = `${titleValue || ""}`.trim();
  if (normalizedTitle) {
    const simplifiedTitle = normalizedTitle
      .split(/\s*[|\-·•]\s*/g)[0]
      .trim();
    if (simplifiedTitle) {
      return simplifiedTitle;
    }
  }

  try {
    const hostname = new URL(urlString).hostname.replace(/^www\./, "");
    const [firstPart] = hostname.split(".");
    return firstPart ? capitalizeWord(firstPart) : hostname;
  } catch (error) {
    return "";
  }
}

function capitalizeWord(value = "") {
  if (!value) {
    return "";
  }

  return value.charAt(0).toUpperCase() + value.slice(1);
}

function findBuiltinSiteByUrl(urlString) {
  return BUILTIN_SITES.find((site) => matchesSite(urlString, site.hosts)) || null;
}

function mediaKind(type) {
  if (type.startsWith("video/")) {
    return "VIDEO";
  }
  if (type.startsWith("audio/")) {
    return "AUDIO";
  }
  return "FILE";
}

function calculateDraftPayloadSize(mediaItems) {
  return mediaItems.reduce((total, item) => total + (item?.dataUrl?.length || 0), 0);
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      resolve({
        file,
        dataUrl: `${reader.result || ""}`
      });
    };
    reader.readAsDataURL(file);
  });
}

function escapeHtml(value) {
  return `${value}`
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
