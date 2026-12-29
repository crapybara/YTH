const $ = id => document.getElementById(id);
const el = (tag, cls = "", txt = "") => { const n = document.createElement(tag); if (cls) n.className = cls; if (txt !== "") n.textContent = txt; return n; };
const numFmt = n => Number(n || 0).toLocaleString();
const isActive = s => s === "listing" || s === "running" || s === "stopping";

const engineDot = $("engine-dot"), enginePill = $("engine-pill");
const proxyPill = $("proxy-pill"), proxyDot = $("proxy-dot"), proxyLabel = $("proxy-label");
const lanPill = $("lan-pill"), lanLabel = $("lan-label"), envBanner = $("env-banner");
const form = $("start-form"), urlIn = $("channel-url"), clearBtn = $("clear-btn"), goBtn = $("go-btn");
const langSel = $("lang"), optionsToggle = $("options-toggle"), optionsPanel = $("options-panel");
const tsCheck = $("timestamps"), fetchCommentsCheck = $("fetch-comments"), concSel = $("concurrency"), proxyModeSel = $("proxy-mode");

const jobPanel = $("job-panel"), jobChannel = $("job-channel"), jobState = $("job-state"), jobMsg = $("job-msg");
const jobRate = $("job-rate"), jobEta = $("job-eta"), jobWords = $("job-words"), jobMode = $("job-mode");
const dlAll = $("dl-all"), dlMd = $("dl-md"), dlZip = $("dl-zip"), dlParts = $("dl-parts"), retryBtn = $("retry-btn"), stopBtn = $("stop-btn");
const progressBar = $("progress-bar"), statPct = $("stat-pct");
const statDone = $("stat-done"), statSkip = $("stat-skip"), statErr = $("stat-err"), statTotal = $("stat-total");
const fcAll = $("fc-all"), fcDone = $("fc-done"), fcSkipped = $("fc-skipped"), fcError = $("fc-error");
const videoFilter = $("video-filter"), listCount = $("list-count"), videoList = $("video-list");
const videoMoreWrap = $("video-more-wrap"), videoMoreBtn = $("video-more-btn"), videoAllBtn = $("video-all-btn");

const runsPanel = $("runs-panel"), runsTotal = $("runs-total"), runsFilter = $("runs-filter"), savePath = $("save-path"), runsList = $("runs-list");
const searchForm = $("search-form"), searchQ = $("search-q"), searchGo = $("search-go"), searchMode = $("search-mode");
const searchSelBadge = $("search-sel-badge"), searchSelAll = $("search-sel-all"), searchClearSel = $("search-clear-sel");
const searchStart = $("search-start"), searchResults = $("search-results"), searchMore = $("search-more");
const dlg = $("preview-dlg"), dlgTitle = $("dlg-title"), dlgSub = $("dlg-sub"), dlgCopy = $("dlg-copy"), dlgDl = $("dlg-dl"), dlgClose = $("dlg-close");
const dlgSearch = $("dlg-search"), dlgMatchCount = $("dlg-match-count"), dlgBody = $("dlg-body");
const cDlg = $("comments-dlg"), cTitle = $("c-dlg-title"), cSub = $("c-dlg-sub"), cSort = $("c-sort"), cLimit = $("c-limit"), cRefresh = $("c-refresh");
const cCopy = $("c-copy"), cDlTxt = $("c-dl-txt"), cDlJson = $("c-dl-json"), cClose = $("c-close");
const cSearch = $("c-search"), cCount = $("c-count"), cBody = $("c-body"), cMoreWrap = $("c-more-wrap"), cMoreBtn = $("c-more-btn"), cAllBtn = $("c-all-btn");
const proxyDlg = $("proxy-dlg"), proxyUpdated = $("proxy-updated"), proxyRefreshBtn = $("proxy-refresh-btn"), proxyClose = $("proxy-close");
const pxTotal = $("px-total"), pxHealthy = $("px-healthy"), pxProven = $("px-proven"), pxCooling = $("px-cooling");
const proxyAddForm = $("proxy-add-form"), proxyCustomText = $("proxy-custom-text"), proxyAddBtn = $("proxy-add-btn"), proxyAddMsg = $("proxy-add-msg");
const toasts = $("toasts");

let scope = "all", filter = "all", currentJobId = "", lastJob = null, lastRuns = [];
let pollTimer = null, renderCap = 120, armedDeleteId = "", armedTimer = null;
let previewRawText = "", activeCommentsData = null, activeCommentsCtx = { jobId: "", video: null }, cRenderCap = 250;
let searchShown = [], searchBuffer = [], searchCont = "", lastSearchQ = "", lastSearchMode = "relevance";
const selectedVideos = new Map();

const toast = (msg, tone = "blue") => {
  const t = el("div", `toast ${tone}`, msg);
  toasts.append(t);
  setTimeout(() => t.remove(), tone === "red" ? 5500 : 3500);
};
async function api(path, opts = {}) {
  const r = await fetch(path, { headers: { "Content-Type": "application/json" }, ...opts });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(data.error || `Request failed (${r.status}).`);
  return data;
}
async function copyText(text) {
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; } } catch {}
  try { const ta = el("textarea", "sr"); ta.value = text; document.body.append(ta); ta.select(); const ok = document.execCommand("copy"); ta.remove(); return ok; } catch { return false; }
}
function formatEta(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return "";
  const s = Math.round(sec), m = Math.floor(s / 60), h = Math.floor(m / 60);
  if (h > 0) return `~${h}h ${m % 60}m left`;
  return m > 0 ? `~${m}m ${s % 60}s left` : `~${s}s left`;
}
function formatRelTime(iso) {
  if (!iso) return "Not fetched yet";
  const diff = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (diff < 60) return `Updated ${diff}s ago`;
  if (diff < 3600) return `Updated ${Math.floor(diff / 60)}m ago`;
  return `Updated ${Math.floor(diff / 3600)}h ago`;
}

// Controls
optionsToggle.onclick = () => { optionsPanel.hidden = !optionsPanel.hidden; optionsToggle.setAttribute("aria-expanded", String(!optionsPanel.hidden)); };
for (const b of document.querySelectorAll("[data-scope]")) b.onclick = () => {
  scope = b.dataset.scope;
  for (const x of document.querySelectorAll("[data-scope]")) x.classList.toggle("active", x === b);
};
for (const b of document.querySelectorAll("[data-filter]")) b.onclick = () => {
  filter = b.dataset.filter; renderCap = 120;
  for (const x of document.querySelectorAll("[data-filter]")) x.classList.toggle("active", x === b);
  if (lastJob) renderVideos(lastJob);
};
videoFilter.oninput = () => { renderCap = 120; if (lastJob) renderVideos(lastJob); };
runsFilter.oninput = () => renderRuns(lastRuns);
videoMoreBtn.onclick = () => { renderCap += 200; if (lastJob) renderVideos(lastJob); };
videoAllBtn.onclick = () => { renderCap = Number.MAX_SAFE_INTEGER; if (lastJob) renderVideos(lastJob); };
urlIn.oninput = () => { clearBtn.hidden = !urlIn.value; };
clearBtn.onclick = () => { urlIn.value = ""; clearBtn.hidden = true; urlIn.focus(); };

for (const [d, btn] of [[dlg, dlgClose], [cDlg, cClose], [proxyDlg, proxyClose]]) {
  btn.onclick = () => d.close();
  d.addEventListener("click", e => { if (e.target === d) d.close(); });
}
document.addEventListener("keydown", e => {
  if (e.key === "/" && !dlg.open && !cDlg.open && !proxyDlg.open && !["input", "textarea", "select"].includes((document.activeElement?.tagName || "").toLowerCase())) {
    e.preventDefault(); urlIn.focus(); urlIn.select();
  }
});

function updateProxyPill(total = 0, healthy = 0, proven = 0) {
  proxyDot.className = !total ? "dot" : (healthy > 0 ? "dot dot-ok" : "dot dot-warn");
  proxyLabel.textContent = total ? `${numFmt(healthy)} / ${numFmt(total)}` : "Proxies: 0";
  proxyPill.title = `${healthy} healthy of ${total} (${proven} proven)`;
}

function triggerDownload(url, filename) {
  const a = document.createElement("a");
  a.href = url;
  if (filename) a.download = filename;
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
}

async function downloadCombined(jobId, format) {
  try {
    const info = await api(`/api/job/parts?id=${encodeURIComponent(jobId)}&format=${encodeURIComponent(format)}`);
    const files = info.files || [];
    if (!files.length) return toast("No subtitles saved yet.", "warn");
    if (files.length === 1) return triggerDownload(files[0].url, files[0].filename);
    toast(`Exceeds ${numFmt(info.maxWordsPerPart)} words (${numFmt(info.totalWords)} words) — downloading ${files.length} ${format.toUpperCase()} parts…`);
    for (let i = 0; i < files.length; i++) {
      if (i > 0) await new Promise(r => setTimeout(r, 250));
      triggerDownload(files[i].url, files[i].filename);
    }
  } catch (e) { toast(e.message, "red"); }
}

function renderVideos(j) {
  const videos = j.videos || [], term = videoFilter.value.trim().toLowerCase(), c = j.counts || {};
  fcAll.textContent = numFmt(c.total); fcDone.textContent = numFmt(c.done);
  fcSkipped.textContent = numFmt(c.skipped); fcError.textContent = numFmt(c.error);

  const filtered = videos.filter(v =>
    (filter === "all" || v.status === filter) &&
    (!term || (v.title || "").toLowerCase().includes(term) || v.id.toLowerCase().includes(term))
  );
  if (!filtered.length) {
    videoList.replaceChildren(el("div", "empty", videos.length ? "No videos match this filter." : "Scanning videos…"));
    listCount.textContent = ""; videoMoreWrap.hidden = true; return;
  }

  const visible = filtered.slice(0, renderCap);
  listCount.textContent = filtered.length > visible.length ? `${numFmt(visible.length)} of ${numFmt(filtered.length)}` : `${numFmt(filtered.length)} videos`;

  const frag = document.createDocumentFragment();
  for (const v of visible) {
    const row = el("div", "v-row");
    const main = el("div", "v-main");
    main.append(el("span", "v-num", String(v.index)));
    const info = el("div", "v-info");
    const a = el("a", "v-title", v.title || v.id);
    a.href = `https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}`; a.target = "_blank"; a.rel = "noopener noreferrer";
    info.append(a);
    const note = v.status === "done"
      ? [v.lang, v.source, v.cues ? `${v.cues} cues` : "", v.words ? `${numFmt(v.words)} words` : ""].filter(Boolean).join(" · ") + (v.note ? ` — ${v.note}` : "")
      : (v.status === "error" ? (v.error || "Failed") : (v.note || ""));
    if (note) info.append(el("span", `v-note${v.status === "error" ? " err" : ""}`, note));
    main.append(info);

    const acts = el("div", "v-acts");
    acts.append(el("span", `tag tag-${v.status}`, { done: "Saved", fetching: "Fetching", pending: "Queued", skipped: "Skipped", error: "Failed" }[v.status] || v.status));
    if (v.status === "done" && v.file) {
      const pv = el("button", "btn btn-ghost btn-xs", "Read"); pv.type = "button"; pv.onclick = () => void openPreview(j.id, v.id);
      const dl = el("a", "btn btn-soft btn-xs", ".txt"); dl.href = `/files/${encodeURIComponent(j.id)}/${encodeURIComponent(v.id)}.txt`;
      acts.append(pv, dl);
    }
    const cBtn = el("button", "btn btn-ghost btn-xs", v.commentsCount !== undefined ? `Comments (${numFmt(v.commentsCount)})` : "Comments");
    cBtn.type = "button"; cBtn.onclick = () => void openComments(j.id, v);
    acts.append(cBtn);
    row.append(main, acts);
    frag.append(row);
  }
  videoList.replaceChildren(frag);
  const rem = filtered.length - visible.length;
  videoMoreWrap.hidden = rem <= 0;
  if (rem > 0) videoMoreBtn.textContent = `Show ${numFmt(Math.min(200, rem))} more (${numFmt(rem)} left)`;
}

function renderJob(j) {
  if (!lastJob || lastJob.id !== j.id) renderCap = 120;
  lastJob = j;
  jobPanel.hidden = false;
  jobChannel.textContent = j.channel || "Channel";
  jobState.textContent = { listing: "Scanning", running: "Fetching", paused: "Paused", stopping: "Stopping", stopped: "Stopped", complete: "Complete", error: "Error" }[j.state] || j.state;
  jobState.className = `pill ${j.state}`;
  jobMsg.textContent = j.message || "";

  const c = j.counts || { total: 0, done: 0, skipped: 0, error: 0, processed: 0, pending: 0 };
  const pct = c.total ? Math.round((c.processed / c.total) * 100) : 0;
  progressBar.value = pct; statPct.textContent = `${pct}%`;

  const active = isActive(j.state);
  jobRate.hidden = !(active && j.rate > 0);
  if (!jobRate.hidden) jobRate.textContent = `${j.rate} vid/s`;
  const eta = active ? formatEta(j.etaSec) : "";
  jobEta.hidden = !eta;
  if (eta) jobEta.textContent = eta;

  const totalWords = Number(j.totalWords || 0), partsCount = Number(j.partsCount || 0);
  jobWords.hidden = totalWords <= 0;
  if (totalWords > 0) jobWords.textContent = partsCount > 1 ? `${numFmt(totalWords)} words · ${partsCount} parts` : `${numFmt(totalWords)} words`;

  jobMode.hidden = !j.concurrency;
  if (j.concurrency) jobMode.textContent = `${j.concurrency}× · ${j.proxyMode || "failover"}`;

  statDone.textContent = numFmt(c.done); statSkip.textContent = numFmt(c.skipped);
  statErr.textContent = numFmt(c.error); statTotal.textContent = numFmt(c.total);

  const hasSaved = c.done >= 1, hasComments = (j.videos || []).some(v => (v.commentsCount || 0) > 0);
  dlAll.hidden = !hasSaved; dlMd.hidden = !hasSaved; dlZip.hidden = !(hasSaved || hasComments);
  if (hasSaved) {
    dlAll.href = `/files/${encodeURIComponent(j.id)}/all.txt`;
    dlMd.href = `/files/${encodeURIComponent(j.id)}/all.md`;
    dlAll.textContent = partsCount > 1 ? `All (.txt · ${partsCount} parts)` : "All (.txt)";
    dlMd.textContent = partsCount > 1 ? `All (.md · ${partsCount} parts)` : "All (.md)";
    dlAll.onclick = e => { e.preventDefault(); void downloadCombined(j.id, "txt"); };
    dlMd.onclick = e => { e.preventDefault(); void downloadCombined(j.id, "md"); };
  }
  if (hasSaved || hasComments) dlZip.href = `/files/${encodeURIComponent(j.id)}/archive.zip`;

  if (hasSaved && partsCount > 1) {
    const pFrag = document.createDocumentFragment();
    pFrag.append(el("span", "sub", `Split at ${numFmt(j.maxWordsPerPart || 500000)} words:`));
    for (let i = 1; i <= Math.min(partsCount, 8); i++) {
      const pt = el("a", "btn btn-ghost btn-xs", `Part ${i} .txt`); pt.href = `/files/${encodeURIComponent(j.id)}/all.txt?part=${i}`;
      const pm = el("a", "btn btn-soft btn-xs", `Part ${i} .md`); pm.href = `/files/${encodeURIComponent(j.id)}/all.md?part=${i}`;
      pFrag.append(pt, pm);
    }
    dlParts.replaceChildren(pFrag); dlParts.hidden = false;
  } else { dlParts.hidden = true; dlParts.replaceChildren(); }

  stopBtn.hidden = !active; stopBtn.disabled = j.state === "stopping";
  retryBtn.hidden = active || !(c.error > 0 || c.pending > 0 || c.skipped > 0 || ["error", "paused", "stopped"].includes(j.state));
  goBtn.disabled = active;
  updateSearchSelectionUi();
  renderVideos(j);
}

// Transcript preview
function renderPreviewFilter() {
  const q = dlgSearch.value.trim().toLowerCase();
  if (!q) { dlgBody.textContent = previewRawText; dlgMatchCount.textContent = ""; return; }
  const lines = previewRawText.split("\n").filter(l => l.toLowerCase().includes(q));
  dlgMatchCount.textContent = `${numFmt(lines.length)} matching lines`;
  dlgBody.textContent = lines.length ? lines.join("\n") : "No matching lines.";
}
dlgSearch.oninput = renderPreviewFilter;

async function openPreview(jobId, vid) {
  previewRawText = ""; dlgTitle.textContent = "Loading…"; dlgSub.textContent = "";
  dlgSearch.value = ""; dlgMatchCount.textContent = ""; dlgBody.textContent = "";
  dlg.showModal();
  try {
    const d = await api(`/api/job/video?id=${encodeURIComponent(jobId)}&vid=${encodeURIComponent(vid)}`);
    dlgTitle.textContent = d.title || vid;
    dlgSub.textContent = [d.lang, d.source ? `(${d.source})` : "", d.note].filter(Boolean).join(" · ");
    previewRawText = d.text || ""; dlgBody.textContent = previewRawText;
    dlgDl.href = `/files/${encodeURIComponent(jobId)}/${encodeURIComponent(vid)}.txt`;
    dlgCopy.onclick = async () => toast((await copyText(previewRawText)) ? "Transcript copied." : "Copy blocked.", "ok");
  } catch (e) { dlgTitle.textContent = "Error"; dlgBody.textContent = e.message; }
}

// Comments modal
function renderCommentsList() {
  if (!activeCommentsData) return;
  const q = cSearch.value.trim().toLowerCase(), list = activeCommentsData.comments || [];
  const filtered = q ? list.filter(c => (c.author || "").toLowerCase().includes(q) || (c.text || "").toLowerCase().includes(q)) : list;
  cCount.textContent = q ? `${numFmt(filtered.length)} / ${numFmt(list.length)}` : `${numFmt(list.length)} comments`;
  if (!filtered.length) { cBody.replaceChildren(el("div", "empty", list.length ? "No matches." : "No comments found.")); cMoreWrap.hidden = true; return; }

  const visible = filtered.slice(0, cRenderCap), frag = document.createDocumentFragment();
  for (const c of visible) {
    const item = el("div", `c-item${c.parent !== "root" ? " is-reply" : ""}`);
    const head = el("div", "c-head");
    head.append(el("strong", "", c.author || "Unknown"));
    if (c.pinned) head.append(el("span", "tag tag-fetching", "Pinned"));
    if (c.uploader) head.append(el("span", "tag tag-done", "Creator"));
    if (c.time) head.append(el("span", "sub", c.time));
    if (c.likes > 0) head.append(el("span", "sub", `♥ ${numFmt(c.likes)}`));
    item.append(head, el("div", "c-text", c.text || ""));
    frag.append(item);
  }
  cBody.replaceChildren(frag);
  const rem = filtered.length - visible.length;
  cMoreWrap.hidden = rem <= 0;
  if (rem > 0) cMoreBtn.textContent = `Show ${numFmt(Math.min(250, rem))} more (${numFmt(rem)} left)`;
}
function setCommentsData(jobId, vid, data) {
  activeCommentsData = data; cRenderCap = 250;
  cTitle.textContent = data.title || vid;
  cSub.textContent = `${numFmt(data.total)} comments · ${data.sort === "new" ? "Newest" : "Top"} · ${formatRelTime(data.fetchedAt)}`;
  cSort.value = data.sort || "top"; cLimit.value = String(data.limit ?? "all"); cRefresh.textContent = "Refresh";
  cCopy.hidden = cDlTxt.hidden = cDlJson.hidden = !data.comments?.length;
  cDlTxt.href = `/files/${encodeURIComponent(jobId)}/${encodeURIComponent(vid)}-comments.txt`;
  cDlJson.href = `/files/${encodeURIComponent(jobId)}/${encodeURIComponent(vid)}-comments.json`;
  cCopy.onclick = async () => toast((await copyText((data.comments || []).map(c => `${c.parent !== "root" ? "  ↳ " : ""}${c.author}: ${c.text}`).join("\n\n"))) ? "Copied." : "Copy blocked.", "ok");
  renderCommentsList();
}
async function fetchComments(jobId, v) {
  cRefresh.disabled = true; cRefresh.textContent = "Fetching…"; cSub.textContent = "Fetching comments from YouTube…";
  cMoreWrap.hidden = true; cBody.replaceChildren(el("div", "empty", "Fetching comments…"));
  try {
    const data = await api(`/api/job/comments?id=${encodeURIComponent(jobId)}&vid=${encodeURIComponent(v.id)}`, {
      method: "POST", body: JSON.stringify({ sort: cSort.value, limit: cLimit.value === "all" ? "all" : Number(cLimit.value), proxyMode: proxyModeSel.value })
    });
    setCommentsData(jobId, v.id, data); void pollOnce(false); void refreshRuns();
    toast(`Fetched ${numFmt(data.total)} comments.`, "ok");
  } catch (e) { cSub.textContent = e.message; cBody.replaceChildren(el("div", "empty", e.message)); toast(e.message, "red"); }
  finally { cRefresh.disabled = false; cRefresh.textContent = activeCommentsData ? "Refresh" : "Fetch"; }
}
async function openComments(jobId, v) {
  activeCommentsData = null; activeCommentsCtx = { jobId, video: v }; cRenderCap = 250;
  cSort.value = "top"; cLimit.value = "all"; cTitle.textContent = v.title || v.id; cSub.textContent = "Loading…";
  cSearch.value = ""; cCount.textContent = ""; cCopy.hidden = cDlTxt.hidden = cDlJson.hidden = cMoreWrap.hidden = true;
  cBody.replaceChildren(el("div", "empty", "Checking cached comments…")); cDlg.showModal();
  try { setCommentsData(jobId, v.id, await api(`/api/job/comments?id=${encodeURIComponent(jobId)}&vid=${encodeURIComponent(v.id)}`)); }
  catch { await fetchComments(jobId, v); }
}
cRefresh.onclick = () => { if (activeCommentsCtx.video) void fetchComments(activeCommentsCtx.jobId, activeCommentsCtx.video); };
cSearch.oninput = () => { cRenderCap = 250; renderCommentsList(); };
cMoreBtn.onclick = () => { cRenderCap += 250; renderCommentsList(); };
cAllBtn.onclick = () => { cRenderCap = Number.MAX_SAFE_INTEGER; renderCommentsList(); };

// Proxy modal
function renderProxySummary(d) {
  updateProxyPill(d.total, d.healthy, d.proven);
  pxTotal.textContent = numFmt(d.total); pxHealthy.textContent = numFmt(d.healthy);
  pxProven.textContent = numFmt(d.proven); pxCooling.textContent = numFmt(d.cooling);
  proxyUpdated.textContent = `${formatRelTime(d.updatedAt)}${d.customCount ? ` · ${numFmt(d.customCount)} custom` : ""}`;
}
proxyPill.onclick = async () => {
  proxyAddMsg.textContent = ""; proxyDlg.showModal();
  try { renderProxySummary(await api("/api/proxies")); } catch (e) { proxyUpdated.textContent = e.message; }
};
proxyRefreshBtn.onclick = async () => {
  proxyRefreshBtn.disabled = true;
  try { const d = await api("/api/proxies/refresh", { method: "POST", body: "{}" }); renderProxySummary(d); toast(`Refreshed (${numFmt(d.healthy)} healthy).`, "ok"); }
  catch (e) { toast(e.message, "red"); } finally { proxyRefreshBtn.disabled = false; }
};
proxyAddForm.onsubmit = async e => {
  e.preventDefault();
  const text = proxyCustomText.value.trim();
  if (!text) return (proxyAddMsg.textContent = "Paste at least one proxy.");
  proxyAddBtn.disabled = true;
  try {
    const d = await api("/api/proxies", { method: "POST", body: JSON.stringify({ text }) });
    renderProxySummary(d); proxyCustomText.value = "";
    proxyAddMsg.textContent = d.added ? `Added ${numFmt(d.added)} custom proxies.` : "No new unique proxies.";
  } catch (err) { proxyAddMsg.textContent = err.message; } finally { proxyAddBtn.disabled = false; }
};

// Saved history
function renderRuns(list) {
  lastRuns = list; runsPanel.hidden = !list.length;
  if (!list.length) return;
  const totalSaved = list.reduce((a, r) => a + Number(r.counts?.done || 0), 0);
  runsTotal.textContent = `${numFmt(totalSaved)} transcripts`;
  runsFilter.hidden = list.length <= 3;
  const q = runsFilter.value.trim().toLowerCase();
  const filtered = q ? list.filter(r => (r.channel || "").toLowerCase().includes(q) || (r.url || "").toLowerCase().includes(q)) : list;
  if (!filtered.length) return void runsList.replaceChildren(el("div", "empty", "No saved runs match."));

  const frag = document.createDocumentFragment();
  for (const r of filtered) {
    const c = r.counts || {}, row = el("div", `run-row${currentJobId === r.id ? " is-selected" : ""}`);
    const main = el("div", "run-main");
    const tl = el("div", "row"); tl.append(el("strong", "", r.channel || "Channel"));
    if (isActive(r.state) || r.state === "paused" || r.state === "error") tl.append(el("span", `pill ${r.state}`, r.state));
    main.append(tl, el("span", "sub", `${numFmt(c.done)} saved${c.total ? ` / ${numFmt(c.total)}` : ""}${r.totalWords ? ` · ${numFmt(r.totalWords)} words` : ""} · ${new Date(r.updatedAt).toLocaleDateString()}`));
    main.onclick = () => { currentJobId = r.id; void pollOnce(true); renderRuns(lastRuns); };

    const acts = el("div", "row");
    if (c.done > 0) {
      const txt = el("a", "btn btn-soft btn-xs", "TXT"); txt.href = `/files/${encodeURIComponent(r.id)}/all.txt`; txt.onclick = e => { e.preventDefault(); void downloadCombined(r.id, "txt"); };
      const md = el("a", "btn btn-ghost btn-xs", "MD"); md.href = `/files/${encodeURIComponent(r.id)}/all.md`; md.onclick = e => { e.preventDefault(); void downloadCombined(r.id, "md"); };
      const zip = el("a", "btn btn-ghost btn-xs", "ZIP"); zip.href = `/files/${encodeURIComponent(r.id)}/archive.zip`;
      acts.append(txt, md, zip);
    }
    if (!isActive(r.state) && (c.error > 0 || c.pending > 0 || c.skipped > 0 || ["error", "paused", "stopped"].includes(r.state))) {
      const rt = el("button", "btn btn-ghost btn-xs", "Retry"); rt.type = "button"; rt.onclick = () => void retryJob(r.id); acts.append(rt);
    }
    if (!isActive(r.state)) {
      const armed = armedDeleteId === r.id;
      const del = el("button", `btn btn-danger btn-xs${armed ? " armed" : ""}`, armed ? "Confirm?" : "Delete");
      del.type = "button";
      del.onclick = async () => {
        if (armedDeleteId !== r.id) {
          clearTimeout(armedTimer); armedDeleteId = r.id; renderRuns(lastRuns);
          armedTimer = setTimeout(() => { armedDeleteId = ""; renderRuns(lastRuns); }, 3000);
          return;
        }
        armedDeleteId = ""; del.disabled = true;
        try {
          await api(`/api/job?id=${encodeURIComponent(r.id)}`, { method: "DELETE" });
          if (currentJobId === r.id) { currentJobId = ""; lastJob = null; jobPanel.hidden = true; }
          toast("Deleted."); void refreshRuns();
        } catch (e) { toast(e.message, "red"); del.disabled = false; }
      };
      acts.append(del);
    }
    row.append(main, acts); frag.append(row);
  }
  runsList.replaceChildren(frag);
}
async function refreshRuns() { try { renderRuns(await api("/api/jobs")); } catch {} }

// Polling & job actions
async function pollOnce(scroll = false) {
  if (!currentJobId) return;
  try {
    const j = await api(`/api/job?id=${encodeURIComponent(currentJobId)}`);
    const wasActive = Boolean(lastJob && lastJob.id === j.id && isActive(lastJob.state));
    renderJob(j);
    if (scroll) jobPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
    if (wasActive && !isActive(j.state)) { void refreshRuns(); toast(j.message || "Finished.", j.state === "complete" ? "ok" : "warn"); }
    clearTimeout(pollTimer);
    if (isActive(j.state)) pollTimer = setTimeout(() => void pollOnce(false), 450);
  } catch {}
}
async function retryJob(id) {
  await api(`/api/job/retry?id=${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ concurrency: Number(concSel.value), proxyMode: proxyModeSel.value }) });
  currentJobId = id; await pollOnce(true); void refreshRuns();
}
form.onsubmit = async e => {
  e.preventDefault();
  const url = urlIn.value.trim(); if (!url) return;
  goBtn.disabled = true;
  try {
    const { id } = await api("/api/start", {
      method: "POST", body: JSON.stringify({ url, scope, lang: langSel.value, timestamps: tsCheck.checked, fetchComments: fetchCommentsCheck.checked, concurrency: Number(concSel.value), proxyMode: proxyModeSel.value })
    });
    currentJobId = id; filter = "all"; renderCap = 120;
    for (const x of document.querySelectorAll("[data-filter]")) x.classList.toggle("active", x.dataset.filter === "all");
    await pollOnce(true); void refreshRuns();
  } catch (err) { toast(err.message, "red"); goBtn.disabled = false; }
};
stopBtn.onclick = async () => { stopBtn.disabled = true; try { await api(`/api/job/stop?id=${encodeURIComponent(currentJobId)}`, { method: "POST" }); await pollOnce(false); } catch (e) { toast(e.message, "red"); stopBtn.disabled = false; } };
retryBtn.onclick = async () => { retryBtn.disabled = true; try { await retryJob(currentJobId); } catch (e) { toast(e.message, "red"); } finally { retryBtn.disabled = false; } };

// Manual Search Mode (left sidebar)
function updateSearchSelectionUi() {
  const n = selectedVideos.size;
  searchSelBadge.textContent = `${numFmt(n)} selected`;
  searchClearSel.hidden = n === 0;
  searchSelAll.hidden = searchShown.length === 0;
  searchStart.textContent = `Start (${numFmt(n)} selected)`;
  searchStart.disabled = n === 0 || Boolean(lastJob && isActive(lastJob.state));
}

function renderSearchResults() {
  if (!searchShown.length) {
    searchResults.replaceChildren(el("div", "empty", lastSearchQ ? "No videos found for this query." : "Search any keyword to browse videos, tick the ones you want, and click Start."));
    searchMore.hidden = true;
    updateSearchSelectionUi();
    return;
  }
  const frag = document.createDocumentFragment();
  for (const v of searchShown) {
    const checked = selectedVideos.has(v.id);
    const card = el("label", `s-item${checked ? " is-checked" : ""}`);
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = checked;
    cb.onchange = () => {
      if (cb.checked) selectedVideos.set(v.id, v);
      else selectedVideos.delete(v.id);
      card.classList.toggle("is-checked", cb.checked);
      updateSearchSelectionUi();
    };
    const img = document.createElement("img");
    img.className = "s-thumb";
    img.src = v.thumb;
    img.alt = "";
    img.loading = "lazy";
    const info = el("div", "s-info");
    const title = el("a", "s-title", v.title || v.id);
    title.href = `https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}`;
    title.target = "_blank";
    title.rel = "noopener noreferrer";
    title.onclick = e => e.stopPropagation();
    const meta = [v.channel, v.duration, v.published, v.views].filter(Boolean).join(" · ");
    info.append(title, el("span", "s-meta", meta || v.id));
    card.append(cb, img, info);
    frag.append(card);
  }
  searchResults.replaceChildren(frag);
  searchMore.hidden = !searchBuffer.length && !searchCont;
  updateSearchSelectionUi();
}

async function runManualSearch(append = false) {
  const q = searchQ.value.trim();
  if (!q) return;
  if (!append) {
    lastSearchQ = q;
    lastSearchMode = searchMode.value;
    searchShown = [];
    searchBuffer = [];
    searchCont = "";
    searchGo.disabled = true;
    searchResults.replaceChildren(el("div", "empty", "Searching YouTube…"));
    searchMore.hidden = true;
  } else {
    searchMore.disabled = true;
    searchMore.textContent = "Loading…";
  }
  try {
    if (searchBuffer.length < 10 && (!append || searchCont)) {
      const data = await api(`/api/search?q=${encodeURIComponent(lastSearchQ)}&mode=${encodeURIComponent(lastSearchMode)}${searchCont ? `&continuation=${encodeURIComponent(searchCont)}` : ""}`);
      const seen = new Set([...searchShown.map(x => x.id), ...searchBuffer.map(x => x.id)]);
      for (const it of data.items || []) if (!seen.has(it.id)) { seen.add(it.id); searchBuffer.push(it); }
      searchCont = data.continuation || "";
    }
    const take = searchBuffer.splice(0, 10);
    searchShown.push(...take);
    renderSearchResults();
  } catch (e) {
    if (!append) searchResults.replaceChildren(el("div", "empty", e.message));
    toast(e.message, "red");
  } finally {
    searchGo.disabled = false;
    searchMore.disabled = false;
    searchMore.textContent = "Load more";
  }
}

searchForm.onsubmit = e => { e.preventDefault(); void runManualSearch(false); };
searchMode.onchange = () => { if (searchQ.value.trim()) void runManualSearch(false); };
searchMore.onclick = () => void runManualSearch(true);
searchSelAll.onclick = () => {
  for (const v of searchShown) selectedVideos.set(v.id, v);
  renderSearchResults();
};
searchClearSel.onclick = () => {
  selectedVideos.clear();
  renderSearchResults();
};
searchStart.onclick = async () => {
  if (!selectedVideos.size) return;
  searchStart.disabled = true;
  try {
    const videos = [...selectedVideos.values()].map(v => ({ id: v.id, title: v.title }));
    const { id } = await api("/api/start", {
      method: "POST",
      body: JSON.stringify({
        videos,
        title: lastSearchQ ? `Search: ${lastSearchQ} (${videos.length})` : `Manual (${videos.length})`,
        lang: langSel.value,
        timestamps: tsCheck.checked,
        fetchComments: fetchCommentsCheck.checked,
        concurrency: Number(concSel.value),
        proxyMode: proxyModeSel.value
      })
    });
    currentJobId = id; filter = "all"; renderCap = 120;
    for (const x of document.querySelectorAll("[data-filter]")) x.classList.toggle("active", x.dataset.filter === "all");
    await pollOnce(true); void refreshRuns();
  } catch (e) {
    toast(e.message, "red");
    updateSearchSelectionUi();
  }
};

(async () => {
  try {
    const s = await api("/api/status");
    engineDot.className = s.ytdlp ? "dot dot-ok" : "dot dot-err";
    enginePill.title = s.ytdlp ? `yt-dlp ${s.ytdlpVersion || ""}` : "yt-dlp not found";
    updateProxyPill(s.proxies, s.healthyProxies, s.provenProxies);
    savePath.textContent = s.dlRoot || "";
    const u = s.lanUrls?.[0];
    if (u) { lanPill.hidden = false; lanLabel.textContent = u.replace(/^https?:\/\//, ""); lanPill.onclick = async () => toast((await copyText(u)) ? `Copied ${u}` : u, "ok"); }
    if (!s.ytdlp) { envBanner.hidden = false; envBanner.textContent = "yt-dlp is not installed. Install yt-dlp to scan channels and fetch comments."; }
    await refreshRuns();
    if (s.activeJobId) { currentJobId = s.activeJobId; await pollOnce(false); }
  } catch {}
})();
