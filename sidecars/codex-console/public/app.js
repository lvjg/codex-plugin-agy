(function () {
  const EXPECTED_SERVER_VERSION = "2026.12.08-v2";

  const apiFetch = (url, init) =>
    (window.sidecar && typeof window.sidecar.fetch === "function")
      ? window.sidecar.fetch(url, init)
      : fetch(url, init);

  const state = {
    activeView: "jobs", // jobs | diff
    viewScope: "session", // session | project
    userPickedScope: false,
    hostWorkspace: "",
    browseWorkspace: "",
    settingsWorkspace: "",
    settingsConfigByWs: new Map(),
    statusCacheByWs: new Map(),
    pollSeq: 0,
    lastStatusVersion: "",
    settingsOpen: false,
    versionDismissed: false,
    initialUiRevision: "",
    uiStale: false,
    conversationId: "",
    models: [],
    lastStatus: null,
    diffJobId: "",
    diffWorkspace: "",
    diffLoadedForWs: "",
    expandedJobs: new Set(),
    expandedTraceGroups: new Set(),
    expandedDiffFiles: new Set(),
    jobsRenderSig: "",
    renderDeferred: false,
    steerDrafts: new Map(),
    answerDrafts: new Map(),
    inlineComposer: null, // { jobId, threadId, workspaceRoot, mode: "resume"|"fork"|"retry", draft }
    renameTarget: null, // { jobId, threadId, workspaceRoot, draft }
    confirmCleanupJobId: "",
    pollTimer: null,
    tickTimer: null
  };

  const $ = (id) => document.getElementById(id);

  // ── Unified Custom SVG Icon Registry ──
  const ICONS = {
    rowChev: '<svg class="h-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 4l4 4-4 4"/></svg>',
    ok: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5 6.5 11.5 12.5 5"/></svg>',
    err: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 5l6 6M11 5l-6 6"/></svg>',
    stop: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="8" cy="8" r="5"/><path d="M5.2 10.8 10.8 5.2"/></svg>',
    alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    plug: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>',
    close: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>',
    code: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
    shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>',
    flame: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></svg>',
    eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>',
    folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
    branch: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>',
    copy: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M3.5 10.5H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3v.5"/></svg>',
    edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>',
    chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    fork: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><path d="M18 9v1a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V9"/><path d="M12 12v3"/></svg>',
    retry: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
    compass: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>',
    spark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3L12 3Z"/></svg>',
    diff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v14"/><path d="M5 10h14"/><path d="M5 21h14"/></svg>',
    pulse: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>'
  };

  const EFFORT_LABELS = {
    ultra: "极限 · Ultra",
    max: "极高 · Max",
    xhigh: "超高 · XHigh",
    high: "高 · High",
    medium: "中 · Medium",
    low: "低 · Low"
  };
  const EFFORT_ORDER = ["ultra", "max", "xhigh", "high", "medium", "low"];
  const TIER_ITEMS = [
    { id: "", label: "继承" },
    { id: "default", label: "标准" },
    { id: "priority", label: "极速" },
    { id: "flex", label: "省流" }
  ];

  // ── Core State, Transport & Formatting Helpers ──
  function readHostConversationId() {
    if (window.sidecar && typeof window.sidecar.conversationId === "string" && window.sidecar.conversationId.trim()) {
      return window.sidecar.conversationId.trim();
    }
    const injected = window.__ANTIGRAVITY_SIDECAR_CONFIG__;
    if (injected && typeof injected.conversationId === "string" && injected.conversationId.trim()) {
      return injected.conversationId.trim();
    }
    const rawSearch =
      (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === "string" && window.__ANTIGRAVITY_SIDECAR_SEARCH__) ||
      window.location.search ||
      "";
    if (rawSearch) {
      try {
        const fromQuery = new URLSearchParams(rawSearch.startsWith("?") ? rawSearch : `?${rawSearch}`).get("conversationId");
        if (fromQuery && fromQuery.trim()) return fromQuery.trim();
      } catch {
        // Ignore malformed search query.
      }
    }
    return "";
  }

  function syncConversationId() {
    const live = readHostConversationId();
    if (live) {
      state.conversationId = live;
    }
    return state.conversationId;
  }

  function getTargetWorkspaceForPoll() {
    return state.viewScope === "project"
      ? (state.browseWorkspace || state.hostWorkspace || "")
      : (state.hostWorkspace || "");
  }

  function getActiveWorkspace() {
    if (state.viewScope === "project" && state.browseWorkspace) {
      return state.browseWorkspace;
    }
    return state.lastStatus?.workspaceRoot || state.hostWorkspace || state.browseWorkspace || "";
  }

  function getSettingsWorkspace() {
    return state.settingsWorkspace || getActiveWorkspace() || (state.lastStatus?.projects?.[0]?.path || "");
  }

  function resetDiffState(clearExpanded = false) {
    state.diffJobId = "";
    state.diffWorkspace = "";
    state.diffLoadedForWs = "";
    if (clearExpanded) state.expandedDiffFiles.clear();
  }

  function pathBasename(p) {
    const s = String(p || "");
    return s.split("/").filter(Boolean).pop() || s;
  }

  function disambiguateRepoName(name, fullPath, counts) {
    const base = String(name || "");
    if (!base) return "";
    if ((counts.get(base) || 0) > 1 && fullPath) {
      const parts = String(fullPath).split("/").filter(Boolean);
      if (parts.length >= 2) return `${parts[parts.length - 2]} / ${base}`;
    }
    return base;
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove("show"), 2300);
  }

  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
      showToast("已复制" + (label ? " " + label : ""));
    } catch {
      showToast(String(text || "").slice(0, 48));
    }
  }

  async function sendToChat(message) {
    if (window.sidecar?.agent && typeof window.sidecar.agent.sendMessage === "function") {
      await window.sidecar.agent.sendMessage(message);
      showToast("已发送到当前 Antigravity 对话");
      return true;
    }
    try {
      await navigator.clipboard.writeText(message);
      showToast("已复制给主对话，粘贴发送即可");
    } catch {
      showToast(message.slice(0, 48));
    }
    return false;
  }

  async function postBackendAction(endpoint, payload) {
    const r = await apiFetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (r.status === 404) {
      return { ok: false, error: "后台服务尚未更新至此接口，请重载 codex-bridge 插件" };
    }
    try {
      return await r.json();
    } catch {
      return { ok: false, error: `请求失败 (${r.status})` };
    }
  }

  async function runBtnAction(btn, endpoint, payload, { loadingText, okMsg, errMsg, onOk } = {}) {
    const prevHtml = btn ? btn.innerHTML : "";
    if (btn) {
      btn.disabled = true;
      if (loadingText) btn.textContent = loadingText;
    }
    try {
      const d = await postBackendAction(endpoint, payload);
      if (d.ok) {
        if (onOk) onOk(d);
        const msg = typeof okMsg === "function" ? okMsg(d) : okMsg;
        if (msg) showToast(msg);
        pollNow(true, { fast: true });
      } else {
        showToast(d.error || errMsg || "操作失败");
      }
      return d;
    } catch {
      showToast(errMsg || "请求失败");
      return { ok: false };
    } finally {
      if (btn) {
        btn.disabled = false;
        if (loadingText) btn.innerHTML = prevHtml;
      }
    }
  }

  function bindEnterEscape(input, onEnter, onEscape) {
    input.onkeydown = (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        onEnter();
      } else if (e.key === "Escape" && onEscape) {
        onEscape();
      }
    };
  }

  function switchView(viewName) {
    state.activeView = viewName;
    const isJobs = viewName === "jobs";
    $("navJobs").classList.toggle("active", isJobs);
    $("navJobs").setAttribute("aria-selected", isJobs ? "true" : "false");
    $("navDiff").classList.toggle("active", !isJobs);
    $("navDiff").setAttribute("aria-selected", !isJobs ? "true" : "false");
    $("viewJobs").classList.toggle("active", isJobs);
    $("viewDiff").classList.toggle("active", !isJobs);
    if (!isJobs) {
      loadDiff();
    }
  }

  function formatDuration(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return "0s";
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + "s";
    return Math.floor(s / 60) + "m " + (s % 60) + "s";
  }

  function formatTokens(usage, compact = false) {
    if (!usage || !usage.totalTokens) return "";
    const n = usage.totalTokens;
    const val = n >= 1_000_000
      ? (n / 1_000_000).toFixed(1) + "M"
      : (n >= 1_000 ? (n / 1_000).toFixed(1) + "k" : String(n));
    return compact ? val : val + " tok";
  }

  function formatRelativeTime(isoStr) {
    if (!isoStr) return "";
    const ts = Date.parse(isoStr);
    if (!Number.isFinite(ts)) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 45) return "刚刚";
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return mins + "分钟前";
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + "小时前";
    const days = Math.floor(hrs / 24);
    if (days === 1) return "昨天";
    if (days < 7) return days + "天前";
    const d = new Date(ts);
    return (d.getMonth() + 1) + "/" + d.getDate();
  }

  function formatResetCountdown(resetsAt) {
    if (!resetsAt) return "";
    const diffSec = Math.max(0, resetsAt - Math.floor(Date.now() / 1000));
    if (diffSec < 3600) return Math.max(1, Math.round(diffSec / 60)) + "m";
    if (diffSec < 86400) return Math.round(diffSec / 3600) + "h";
    return Math.round(diffSec / 86400) + "d";
  }

  // ── Lightweight XSS-Safe Markdown Renderer + Clickable Local File Pills ──
  const FILE_EXT = "(?:mjs|cjs|js|jsx|ts|tsx|py|go|rs|java|kt|swift|rb|php|sh|zsh|json|ya?ml|toml|md|css|scss|html|sql|vue|svelte|c|cc|cpp|h|hpp)";
  const FILE_LOC = "(?::\\d+(?:-\\d+)?|#L\\d+(?:-L?\\d+)?)?";
  const FILE_PATH_RE = new RegExp(`(?:^|[\\s(（【"'\\\`])((?:[A-Za-z0-9_@.-]+\\/)*[A-Za-z0-9_.-]+\\.${FILE_EXT}${FILE_LOC})(?=$|[\\s,.;:)）】"'\\\`])`, "g");
  const EXACT_FILE_PATH_RE = new RegExp(`^(?:~\\/|\\/)?(?:[A-Za-z0-9_@.-]+\\/)*[A-Za-z0-9_.-]+\\.${FILE_EXT}${FILE_LOC}$`);

  function renderInlineMarkdown(raw) {
    const tokens = [];
    const withPlaceholders = String(raw ?? "").replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = tokens.length;
      const trimmed = code.trim();
      tokens.push(
        EXACT_FILE_PATH_RE.test(trimmed)
          ? `<button type="button" class="md-file-pill" data-copy="${esc(trimmed)}" title="点击复制文件路径">${ICONS.file}<span>${esc(trimmed)}</span></button>`
          : `<code class="md-inline-code">${esc(code)}</code>`
      );
      return `\u0000CODE${idx}\u0000`;
    });

    let safe = esc(withPlaceholders);

    safe = safe.replace(FILE_PATH_RE, (full, fp) => {
      if (/^https?:\/\//i.test(full.trim())) return full;
      const prefixLen = full.indexOf(fp);
      const idx = tokens.length;
      tokens.push(`<button type="button" class="md-file-pill" data-copy="${esc(fp)}" title="点击复制文件路径">${ICONS.file}<span>${esc(fp)}</span></button>`);
      return `${full.slice(0, prefixLen)}\u0000CODE${idx}\u0000${full.slice(prefixLen + fp.length)}`;
    });

    safe = safe.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    safe = safe.replace(/(^|[\s(（])\*([^*\n]+)\*(?=$|[\s,.;:)）])/g, "$1<em>$2</em>");

    return safe.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] || "");
  }

  function renderProseBlock(text) {
    const lines = String(text || "").split(/\r?\n/);
    const out = [];
    let i = 0;

    const isTableSep = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
    const splitCells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) { i += 1; continue; }

      if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        out.push('<hr class="md-hr" />');
        i += 1;
        continue;
      }

      const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (hMatch) {
        out.push(`<div class="md-h md-h${hMatch[1].length}">${renderInlineMarkdown(hMatch[2])}</div>`);
        i += 1;
        continue;
      }

      if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const headers = splitCells(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          rows.push(splitCells(lines[i]));
          i += 1;
        }
        const thead = `<thead><tr>${headers.map((h) => `<th>${renderInlineMarkdown(h)}</th>`).join("")}</tr></thead>`;
        const tbody = `<tbody>${rows.map((r) => `<tr>${headers.map((_, ci) => `<td>${renderInlineMarkdown(r[ci] || "")}</td>`).join("")}</tr>`).join("")}</tbody>`;
        out.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
        continue;
      }

      if (/^>\s?/.test(trimmed)) {
        const qLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
          qLines.push(lines[i].trim().replace(/^>\s?/, ""));
          i += 1;
        }
        out.push(`<blockquote class="md-quote">${qLines.map(renderInlineMarkdown).join("<br/>")}</blockquote>`);
        continue;
      }

      if (/^[-*•]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
          items.push(lines[i].trim().replace(/^[-*•]\s+/, ""));
          i += 1;
        }
        out.push(`<ul class="md-list">${items.map((it) => `<li>${renderInlineMarkdown(it)}</li>`).join("")}</ul>`);
        continue;
      }

      if (/^\d+\.\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          items.push(lines[i].trim().replace(/^\d+\.\s+/, ""));
          i += 1;
        }
        out.push(`<ol class="md-list">${items.map((it) => `<li>${renderInlineMarkdown(it)}</li>`).join("")}</ol>`);
        continue;
      }

      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(?:#{1,4}\s+|[-*•]\s+|\d+\.\s+|>\s?|(?:-{3,}|\*{3,}|_{3,})$)/.test(lines[i].trim()) &&
        !(lines[i].includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]))
      ) {
        pLines.push(lines[i]);
        i += 1;
      }
      if (pLines.length > 0) {
        out.push(`<p class="md-p">${pLines.map(renderInlineMarkdown).join("<br/>")}</p>`);
      } else {
        i += 1;
      }
    }
    return out.join("");
  }

  function renderMarkdown(rawText, { streaming = false } = {}) {
    let src = String(rawText ?? "").trim();
    if (!src) return "";
    if (streaming) {
      const fenceCount = (src.match(/^```/gm) || []).length;
      if (fenceCount % 2 === 1) src += "\n```";
    }
    const fenceRe = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
    let lastIdx = 0;
    let match;
    const parts = [];
    while ((match = fenceRe.exec(src)) !== null) {
      if (match.index > lastIdx) parts.push(renderProseBlock(src.slice(lastIdx, match.index)));
      const lang = (match[1] || "code").trim();
      const codeBody = match[2].replace(/\n$/, "");
      parts.push(`<div class="md-code-block">
        <div class="md-code-head">
          <span>${esc(lang)}</span>
          <button type="button" class="md-code-copy" data-copy="${esc(codeBody)}">复制代码</button>
        </div>
        <pre>${esc(codeBody)}</pre>
      </div>`);
      lastIdx = fenceRe.lastIndex;
    }
    if (lastIdx < src.length) parts.push(renderProseBlock(src.slice(lastIdx)));
    return parts.join("");
  }

  // ── Quota, Version Banner & Alerts ──
  function renderQuota(quota) {
    const pill = $("quotaPill");
    const fill = $("quotaFill");
    const text = $("quotaText");
    pill.className = "quota-pill";
    if (!quota || (!quota.primary && !quota.secondary)) {
      pill.classList.add("empty");
      fill.style.width = "0%";
      text.innerHTML = '<span class="quota-pct">查额度</span>';
      pill.title = "按需查询 Codex 实时剩余额度（不常驻后台进程）";
      return;
    }
    const win = quota.primary || quota.secondary;
    const rem = Math.max(0, Math.min(100, Math.round(win.remainingPercent)));
    const used = typeof win.usedPercent === "number" ? Math.round(win.usedPercent) : (100 - rem);
    const reset = formatResetCountdown(win.resetsAt);
    fill.style.width = rem + "%";
    text.innerHTML = `<span class="quota-pct">${rem}%</span>${reset ? `<span class="quota-reset"> · ${esc(reset)}</span>` : ""}`;
    if (quota.spendControlReached || rem <= 15) pill.classList.add("err");
    else if (rem <= 40) pill.classList.add("warn");

    const hints = [`剩余 ${rem}%（已用 ${used}%）`];
    if (reset) hints.push(reset + " 后重置");
    if (quota.planType) hints.push("套餐: " + quota.planType);
    if (quota.resetCreditsAvailable > 0) hints.push("免费重置: " + quota.resetCreditsAvailable + " 次");
    if (quota.credits && quota.credits.balance) hints.push("余额: " + quota.credits.balance);
    hints.push("点击刷新");
    pill.title = hints.join(" · ");
  }

  function renderVersionBanner(data) {
    const el = $("versionBanner");
    const serverMismatch = Boolean(data && data.serverVersion !== EXPECTED_SERVER_VERSION);
    const uiUpdated = Boolean(state.uiStale);
    if (!data || state.versionDismissed || (!serverMismatch && !uiUpdated)) {
      el.className = "alert warn";
      el.innerHTML = "";
      return;
    }
    const title = serverMismatch
      ? `后台服务版本未同步（${data.serverVersion ? `服务端 ${data.serverVersion}` : "旧版服务端"}）`
      : "控制台前端已更新";
    const desc = serverMismatch
      ? "跨项目会话聚合、原地重命名与默认参数持久化需要重启 Sidecar 服务。请在插件管理中重载 <code>codex-bridge</code> 或重启 Antigravity。"
      : "检测到新版控制台页面，关闭并重新打开右侧「Codex 控制台」标签页（或点击重载）即可生效。";
    el.className = "alert warn show";
    el.innerHTML = `<div class="alert-main">
      ${ICONS.plug}
      <div>
        <div class="alert-title">${esc(title)}</div>
        <div class="alert-desc">${desc}</div>
      </div>
    </div>
    <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
      ${uiUpdated ? '<button class="btn xs soft" id="reloadUiBtn" type="button">重载</button>' : ""}
      <button class="alert-close" id="dismissVersionBtn" type="button" title="暂时关闭提示">${ICONS.close}</button>
    </div>`;
    const reloadBtn = $("reloadUiBtn");
    if (reloadBtn) reloadBtn.onclick = () => window.location.reload();
    const closeBtn = $("dismissVersionBtn");
    if (closeBtn) {
      closeBtn.onclick = () => {
        state.versionDismissed = true;
        renderVersionBanner(data);
      };
    }
  }

  function renderAlerts(data) {
    const bar = $("alertBar");
    bar.className = "alert";
    bar.innerHTML = "";
    if (!data) return;
    let kind = "";
    let msg = "";
    if (data.available === false) {
      kind = "err";
      msg = "未检测到 Codex CLI：" + (data.auth?.detail || "请先安装 @openai/codex");
    } else if (data.auth && data.auth.loggedIn === false) {
      kind = "err";
      msg = "Codex 未登录：" + (data.auth.detail || "请在终端运行 codex login");
    } else if (data.quota && (data.quota.spendControlReached || (data.quota.primary && data.quota.primary.remainingPercent === 0))) {
      const reset = formatResetCountdown(data.quota.primary?.resetsAt);
      const creditNote = data.quota.resetCreditsAvailable > 0
        ? `（可用免费重置: ${data.quota.resetCreditsAvailable} 次）`
        : "";
      kind = "warn";
      msg = "Codex 配额已达上限" + (reset ? "，" + reset + " 后重置" : "") + creditNote;
    } else if (data.otherConversationWriteConflict) {
      kind = "warn";
      msg = "检测到其他会话正在同一工作区执行写入任务，建议开启 worktree 隔离避免冲突。";
    }
    if (kind) {
      bar.className = "alert " + kind + " show";
      bar.innerHTML = `<div class="alert-main">${ICONS.alert}<span>${esc(msg)}</span></div>`;
    }
  }

  // ── Project Selector & Settings Popover ──
  function buildProjectOptionsHtml(projects, fallbackName) {
    if (!Array.isArray(projects) || projects.length === 0) {
      return `<option value="">${esc(fallbackName || "暂无项目记录")}</option>`;
    }
    const nameCounts = new Map();
    for (const p of projects) nameCounts.set(p.name, (nameCounts.get(p.name) || 0) + 1);
    const labelFor = (p) => {
      const base = disambiguateRepoName(p.name, p.path, nameCounts);
      const cnt = typeof p.jobCount === "number" && p.jobCount > 0 ? ` (${p.jobCount})` : "";
      return base + cnt;
    };
    const wsItems = projects.filter((p) => p.source === "workspace");
    const trackedItems = projects.filter((p) => p.source !== "workspace" && (p.jobCount > 0 || p.source === "codex-bridge"));
    const otherItems = projects.filter((p) => p.source !== "workspace" && !(p.jobCount > 0 || p.source === "codex-bridge"));
    const renderGroup = (label, items) => items.length
      ? `<optgroup label="${esc(label)}">${items.map((p) => `<option value="${esc(p.path)}">${esc(labelFor(p))}</option>`).join("")}</optgroup>`
      : "";
    return renderGroup("当前工作区", wsItems) + renderGroup("有任务记录", trackedItems) + renderGroup("其他 Codex 项目", otherItems);
  }

  function groupModelsByGen(models) {
    const groups = new Map();
    for (const m of models) {
      const match = (m.id || "").match(/^gpt-([0-9]+(?:\.[0-9]+)?)-(.+)$/i);
      const gen = match ? "GPT-" + match[1] : "其他模型";
      if (!groups.has(gen)) groups.set(gen, []);
      groups.get(gen).push(m);
    }
    return [...groups.entries()];
  }

  function renderSettingsBadge(data) {
    const cfg = data?.config || {};
    $("settingsActiveDot").classList.toggle("show", Boolean(cfg.stopReviewGate || cfg.defaultModel || cfg.defaultEffort || cfg.defaultServiceTier));
  }

  function renderSettingsPopover() {
    const data = state.lastStatus || {};
    const projects = Array.isArray(data.projects) ? data.projects : [];
    const defs = data.defaults || {};
    const targetWs = getSettingsWorkspace();
    const cfg = (targetWs && state.settingsConfigByWs.get(targetWs))
      || ((data.workspaceRoot && targetWs === data.workspaceRoot && data.config) ? data.config : {});

    const wsSel = $("cfgWorkspaceSelect");
    const wsSig = projects.map((p) => `${p.path}:${p.source}:${p.jobCount || 0}`).join("|");
    if (wsSel.dataset.sig !== wsSig) {
      wsSel.innerHTML = buildProjectOptionsHtml(projects, "未选择项目");
      wsSel.dataset.sig = wsSig;
    }
    if (targetWs && [...wsSel.options].some((o) => o.value === targetWs)) wsSel.value = targetWs;
    wsSel.disabled = projects.length === 0;

    const models = state.models || [];
    const modelSel = $("cfgModelSelect");
    const curModel = cfg.defaultModel || "";
    const defModelLabel = defs.model ? `继承 (${defs.model})` : "继承 config.toml";
    let modelOpts = `<option value="">${esc(defModelLabel)}</option>`;
    if (models.length > 0) {
      modelOpts += groupModelsByGen(models)
        .map(([gen, items]) => `<optgroup label="${esc(gen)}">${items
          .map((m) => `<option value="${esc(m.id)}">${esc(m.id)}${defs.model === m.id ? " · 全局" : ""}</option>`)
          .join("")}</optgroup>`)
        .join("");
    } else if (curModel) {
      modelOpts += `<option value="${esc(curModel)}">${esc(curModel)}</option>`;
    }
    modelSel.innerHTML = modelOpts;
    modelSel.value = curModel;
    modelSel.classList.toggle("is-default", !curModel);
    modelSel.disabled = !targetWs;

    const effModel = curModel || defs.model || "";
    const activeModelObj = models.find((m) => m.id === effModel) || models[0];
    const rawEfforts = (activeModelObj && Array.isArray(activeModelObj.supportedReasoningEfforts) && activeModelObj.supportedReasoningEfforts.length)
      ? activeModelObj.supportedReasoningEfforts
      : EFFORT_ORDER;
    const sortedEfforts = [...rawEfforts].sort((a, b) => {
      const ia = EFFORT_ORDER.indexOf(a);
      const ib = EFFORT_ORDER.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
    const curEffort = cfg.defaultEffort || "";
    const defEff = defs.effort || activeModelObj?.defaultReasoningEffort || "";
    const defEffLabel = defEff ? `继承 (${(EFFORT_LABELS[defEff] || defEff).split(" · ").pop()})` : "继承默认";
    const effSel = $("cfgEffortSelect");
    effSel.innerHTML = `<option value="">${esc(defEffLabel)}</option>` +
      sortedEfforts.map((e) => `<option value="${esc(e)}">${esc(EFFORT_LABELS[e] || e)}</option>`).join("");
    effSel.value = sortedEfforts.includes(curEffort) ? curEffort : "";
    effSel.classList.toggle("is-default", !curEffort);
    effSel.disabled = !targetWs;

    const curTier = cfg.defaultServiceTier || "";
    const tierSeg = $("cfgTierSeg");
    tierSeg.innerHTML = TIER_ITEMS
      .map((t) => `<button type="button" class="${curTier === t.id ? "active" : ""}" data-cfg-tier="${esc(t.id)}" ${!targetWs ? "disabled" : ""}>${esc(t.label)}</button>`)
      .join("");
    tierSeg.querySelectorAll("[data-cfg-tier]").forEach((btn) => {
      btn.onclick = () => saveWorkspaceConfig({ defaultServiceTier: btn.getAttribute("data-cfg-tier") || null });
    });

    const gateSw = $("cfgStopGateSwitch");
    gateSw.setAttribute("aria-pressed", cfg.stopReviewGate ? "true" : "false");
    gateSw.disabled = !targetWs;

    $("cfgResetBtn").style.display = Boolean((cfg.defaultModel || cfg.defaultEffort || cfg.defaultServiceTier) && targetWs) ? "inline-flex" : "none";
    $("cfgFootHint").textContent = targetWs
      ? "持久化至工作区，/codex 与右侧续聊共享"
      : "打开或选择一个项目后可保存工作区偏好";
  }

  async function loadSettingsWorkspaceConfig(ws) {
    if (!ws) return;
    try {
      const qs = ["workspace=" + encodeURIComponent(ws), "scope=session", "fast=1"];
      if (state.hostWorkspace) qs.push("hostWorkspace=" + encodeURIComponent(state.hostWorkspace));
      const r = await apiFetch("/api/status?" + qs.join("&"));
      const d = await r.json();
      if (d?.workspaceRoot && d.config) {
        state.settingsConfigByWs.set(ws, d.config);
        state.settingsConfigByWs.set(d.workspaceRoot, d.config);
      }
      if (state.settingsOpen) renderSettingsPopover();
    } catch {
      // Best-effort settings config load.
    }
  }

  async function saveWorkspaceConfig(patch) {
    const ws = getSettingsWorkspace();
    if (!ws) return showToast("请先选择目标项目");
    await runBtnAction(null, "/api/config", { workspace: ws, ...patch }, {
      okMsg: "工作区配置已保存",
      errMsg: "保存配置失败",
      onOk: (d) => {
        state.settingsConfigByWs.set(ws, d.config);
        if (state.lastStatus && state.lastStatus.workspaceRoot === ws) {
          state.lastStatus.config = d.config;
        }
        renderSettingsBadge(state.lastStatus);
        renderSettingsPopover();
      }
    });
  }

  function toggleSettings(forceState) {
    const next = typeof forceState === "boolean" ? forceState : !state.settingsOpen;
    state.settingsOpen = next;
    $("settingsPopover").classList.toggle("open", next);
    $("settingsBackdrop").classList.toggle("open", next);
    $("settingsBtn").classList.toggle("active", next);
    $("settingsBtn").setAttribute("aria-expanded", next ? "true" : "false");
    if (next) {
      if (state.models.length === 0) loadOptions(false);
      const targetWs = getSettingsWorkspace();
      renderSettingsPopover();
      if (targetWs && !state.settingsConfigByWs.has(targetWs)) {
        loadSettingsWorkspaceConfig(targetWs);
      }
    }
  }

  // ── Navigation Badges & Context Strip ──
  function getPrimaryJobPool(data) {
    const convId = syncConversationId();
    if (state.viewScope === "session" && convId) {
      return Array.isArray(data.conversationJobs)
        ? data.conversationJobs
        : (data.jobs || []).filter((j) => j.conversationId === convId || j.isCurrentConversation);
    }
    return Array.isArray(data.jobs) ? data.jobs : [];
  }

  function renderMastheadBadges(data) {
    const convId = syncConversationId();
    const liveCount = (state.viewScope === "session" && convId)
      ? (typeof data.conversationActiveCount === "number" ? data.conversationActiveCount : (data.activeCount || 0))
      : (data.sameWorkspaceActiveCount || 0);

    const badge = $("navJobsBadge");
    badge.style.display = liveCount > 0 ? "inline-flex" : "none";
    badge.textContent = String(liveCount);
    badge.classList.toggle("live", liveCount > 0);

    $("navDiffBadge").textContent = String(
      data.workingTree && typeof data.workingTree.filesCount === "number" ? data.workingTree.filesCount : 0
    );
    renderSettingsBadge(data);
  }

  function renderContextStrip(data) {
    const strip = $("ctxStrip");
    const convId = syncConversationId();
    const hasConv = Boolean(convId);
    const projects = Array.isArray(data.projects) ? data.projects : [];
    const activeCount = state.viewScope === "session"
      ? (typeof data.conversationActiveCount === "number" ? data.conversationActiveCount : (data.activeCount || 0))
      : (data.sameWorkspaceActiveCount || 0);
    const pool = getPrimaryJobPool(data);
    const uniqueRepos = [...new Set(pool.map((j) => j.workspaceRoot || j.workspaceName).filter(Boolean))];
    const curWs = state.browseWorkspace || data.workspaceRoot || "";

    if (document.activeElement && document.activeElement.id === "ctxProjectSelect") {
      const dot = strip.querySelector(".ctx-dot");
      if (dot) dot.classList.toggle("live", activeCount > 0);
      return;
    }

    const sig = [
      state.viewScope,
      hasConv ? "1" : "0",
      activeCount,
      data.workspaceName || "",
      uniqueRepos.join(","),
      curWs,
      projects.map((p) => `${p.path}:${p.source}:${p.jobCount || 0}`).join("|")
    ].join("::");
    if (strip.dataset.sig === sig) return;
    strip.dataset.sig = sig;

    let leftHtml = "";
    if (state.viewScope === "session" && hasConv) {
      const subText = uniqueRepos.length > 1 ? `跨 ${uniqueRepos.length} 个项目` : (data.workspaceName || "");
      leftHtml = `<div class="ctx-left">
        <span class="ctx-dot ${activeCount > 0 ? "live" : "idle"}"></span>
        <span class="ctx-label">${activeCount > 0 ? `进行中 ${activeCount} 项` : "当前主会话"}</span>
        ${subText ? `<span class="ctx-sub" title="${esc(data.workspaceRoot || subText)}">${esc(subText)}</span>` : ""}
      </div>`;
    } else {
      const hasMatchedProject = Boolean(curWs && projects.some((p) => p.path === curWs));
      const placeholderOpt = projects.length > 0 && !hasMatchedProject
        ? '<option value="" disabled selected>请选择项目…</option>'
        : "";
      leftHtml = `<div class="ctx-left">
        <span class="ctx-dot ${activeCount > 0 ? "live" : ""}"></span>
        <div class="ctx-select-wrap">
          <select class="ctx-select" id="ctxProjectSelect" aria-label="选择要浏览的项目">${placeholderOpt}${buildProjectOptionsHtml(projects, data.workspaceName)}</select>
          <svg class="select-caret" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 6.5 8 10l3.5-3.5"/></svg>
        </div>
      </div>`;
    }

    const rightHtml = hasConv
      ? `<div class="seg-sm">
          <button type="button" class="${state.viewScope === "session" ? "active" : ""}" data-view-scope="session">本会话</button>
          <button type="button" class="${state.viewScope === "project" ? "active" : ""}" data-view-scope="project">按项目</button>
        </div>`
      : "";

    strip.innerHTML = leftHtml + rightHtml;

    const projSel = $("ctxProjectSelect");
    if (projSel) {
      if (curWs && [...projSel.options].some((o) => o.value === curWs)) projSel.value = curWs;
      projSel.onchange = () => { if (projSel.value) selectBrowseProject(projSel.value); };
    }

    strip.querySelectorAll("[data-view-scope]").forEach((btn) => {
      btn.onclick = () => {
        const next = btn.getAttribute("data-view-scope") || "session";
        if (next === state.viewScope) return;
        state.userPickedScope = true;
        state.viewScope = next;
        if (next === "project" && !state.browseWorkspace) {
          state.browseWorkspace = state.hostWorkspace
            || data.workspaceRoot
            || projects.find((p) => (p.jobCount || 0) > 0)?.path
            || projects[0]?.path
            || "";
        }
        resetDiffState();
        state.lastStatusVersion = "";
        state.inlineComposer = null;
        state.renameTarget = null;
        pollNow(true, { fast: true });
      };
    });
  }

  function selectBrowseProject(nextPath) {
    state.userPickedScope = true;
    state.viewScope = "project";
    state.browseWorkspace = nextPath || "";
    state.settingsWorkspace = nextPath || "";
    state.lastStatusVersion = "";
    resetDiffState(true);
    state.inlineComposer = null;
    state.renameTarget = null;

    const cached = nextPath ? state.statusCacheByWs.get(nextPath) : null;
    if (cached && state.lastStatus) {
      const optimistic = { ...state.lastStatus, ...cached };
      state.lastStatus = optimistic;
      renderMastheadBadges(optimistic);
      renderContextStrip(optimistic);
      renderJobs(optimistic, { forceRender: true });
    } else if (nextPath) {
      state.jobsRenderSig = "";
      const name = pathBasename(nextPath);
      $("jobsList").innerHTML = `<div class="empty-state" style="padding:18px 14px;">
        <div class="empty-title">正在切换至 ${esc(name)}…</div>
        <div class="empty-desc">正在读取本地任务记录</div>
      </div>`;
    }
    pollNow(true, { fast: true });
  }

  // ── Full Codex Stream & Job Cards ──
  function getKindBadge(job) {
    if (job.kind === "review") {
      return job.mode === "adversarial"
        ? { label: "对抗审查", cls: "amber", icon: ICONS.flame }
        : { label: "代码审查", cls: "cyan", icon: ICONS.shield };
    }
    return job.mode === "read-only"
      ? { label: "只读分析", cls: "sky", icon: ICONS.eye }
      : { label: "编码任务", cls: "indigo", icon: ICONS.code };
  }

  function cleanHeadline(raw) {
    const text = String(raw || "").trim();
    if (!text) return "";
    const line = text
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, "").replace(/^[-*]\s*/, "").replace(/\*\*/g, "").replace(/`/g, "").trim())
      .find((l) => l && !l.startsWith("```"));
    return (line || text).replace(/\s+/g, " ").trim();
  }

  function formatFilesHeadline(files) {
    if (!Array.isArray(files) || files.length === 0) return "";
    const names = files.map(pathBasename).filter(Boolean);
    if (names.length === 0) return "";
    return names.length === 1 ? names[0] : `${names[0]} 等 ${names.length} 个文件`;
  }

  function getJobHeadline(job) {
    const isLive = job.status === "running" || job.status === "awaiting_input";
    return cleanHeadline(job.threadName)
      || cleanHeadline(job.title)
      || (isLive ? (cleanHeadline(job.lastEvent) || (job.kind === "review" ? "审查当前工作区改动" : "正在执行 Codex 任务")) : "")
      || cleanHeadline(job.structuredReview?.summary)
      || cleanHeadline(job.reviewText || job.finalMessage)
      || cleanHeadline(job.error)
      || formatFilesHeadline(job.filesChanged)
      || cleanHeadline(job.lastEvent)
      || job.jobId;
  }

  function renderStructuredReview(rev) {
    if (!rev || !Array.isArray(rev.findings)) return "";
    let html = `<div class="verdict-box"><strong>${esc(rev.verdict || "审查结论")}</strong>${rev.summary ? ` — ${esc(rev.summary)}` : ""}</div>`;
    if (rev.findings.length > 0) {
      html += `<div class="findings-list">${rev.findings
        .map((f) => {
          const loc = f.file ? f.file + (f.line_start ? ":" + f.line_start : "") : "";
          return `<div class="finding">
            <div class="finding-title-row">
              <span class="sev ${esc(f.severity || "low")}">${esc(f.severity || "info")}</span>
              <strong>${esc(f.title || "")}</strong>
              ${loc ? `<button type="button" class="file-pill" data-copy="${esc(loc)}" title="点击复制位置">${esc(loc)}</button>` : ""}
            </div>
            ${f.recommendation ? `<div class="finding-body">${renderInlineMarkdown(f.recommendation)}</div>` : ""}
          </div>`;
        })
        .join("")}</div>`;
    }
    return html;
  }

  function appendStreamCursor(html) {
    const cursor = '<span class="stream-cursor" aria-hidden="true"></span>';
    return /<\/(p|li|blockquote|div)>$/.test(html)
      ? html.replace(/(<\/(?:p|li|blockquote|div)>)$/, `${cursor}$1`)
      : `${html}${cursor}`;
  }

  function cleanShellDisplay(raw) {
    let text = String(raw ?? "").trim();
    const shellPrefix = text.match(/^(?:\/(?:usr\/)?bin\/)?(?:z?sh|bash)\s+-(?:l?c)\s+([\s\S]+)$/);
    if (shellPrefix) {
      text = shellPrefix[1].trim();
      if ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"'))) {
        text = text.slice(1, -1);
      }
    }
    return text.replace(/\s+/g, " ").trim();
  }

  function convertRecentEventsToStream(events) {
    if (!Array.isArray(events) || events.length === 0) return [];
    const out = [];
    for (const ev of events) {
      if (!ev || !ev.summary) continue;
      const st = ev.status === "running" || ev.status === "inProgress"
        ? "running"
        : (ev.status === "failed" ? "failed" : "completed");
      if (ev.type === "message") {
        out.push({ id: ev.id, kind: "message", phase: "commentary", text: ev.summary, status: "completed" });
      } else if (ev.type === "command") {
        const mExit = ev.summary.match(/\s+\(exit\s+(\d+|\?)\)$/);
        const rawCmd = mExit ? ev.summary.slice(0, mExit.index) : ev.summary;
        const exitCode = mExit && /^\d+$/.test(mExit[1]) ? Number(mExit[1]) : null;
        out.push({ id: ev.id, kind: "command", text: cleanShellDisplay(rawCmd), status: st, exitCode });
      } else if (ev.type === "file_change") {
        const files = ev.summary.split(",").map((s) => s.trim()).filter((s) => s && !s.startsWith("("));
        out.push({ id: ev.id, kind: "file_change", label: "修改文件", text: ev.summary, files, status: st });
      } else if (ev.type === "steer") {
        out.push({ id: ev.id, kind: "steer", label: "纠偏", text: ev.summary, status: "completed" });
      } else if (ev.type === "error") {
        out.push({ id: ev.id, kind: "error", label: "错误", text: ev.summary, status: "failed" });
      } else {
        const lbl = ev.type === "search" ? "检索" : (ev.type === "review" ? "审查" : "工具");
        out.push({ id: ev.id, kind: "tool", label: lbl, text: ev.summary, status: st });
      }
    }
    return out;
  }

  function renderTraceRow(item, isLive) {
    const isRunning = isLive && (item.status === "running" || item.status === "streaming");
    const isFailed = item.status === "failed" || (typeof item.exitCode === "number" && item.exitCode !== 0);
    const stateHtml = isRunning
      ? '<span class="stream-trace-state"><span class="stream-trace-dot"></span></span>'
      : isFailed
        ? `<span class="stream-trace-state fail">${typeof item.exitCode === "number" ? `exit ${item.exitCode}` : "失败"}</span>`
        : `<span class="stream-trace-state ok">${ICONS.ok}</span>`;

    if (item.kind === "command") {
      const cmd = cleanShellDisplay(item.text);
      return `<div class="stream-trace-row">
        <div class="stream-trace-main">
          <span class="stream-sigil">$</span>
          <span class="stream-trace-cmd" title="${esc(cmd)}">${esc(cmd)}</span>
          ${stateHtml}
        </div>
        ${item.output ? `<pre class="stream-cmd-out">${esc(item.output)}</pre>` : ""}
      </div>`;
    }
    if (item.kind === "file_change") {
      const files = Array.isArray(item.files) && item.files.length > 0 ? item.files : [];
      const bodyHtml = files.length > 0
        ? `<div class="stream-trace-files">${files.map((fp) => `<button type="button" class="md-file-pill" data-copy="${esc(fp)}" title="点击复制文件路径">${ICONS.file}<span>${esc(fp)}</span></button>`).join("")}</div>`
        : `<span class="stream-trace-text">${esc(item.text)}</span>`;
      return `<div class="stream-trace-row">
        <div class="stream-trace-main">
          <span class="stream-sigil file_change">✎</span>
          <span class="stream-trace-tag">修改</span>
          ${bodyHtml}
          ${stateHtml}
        </div>
      </div>`;
    }
    const sigilMap = { subagent: "◈", tool: "⚙", steer: "↳", error: "!" };
    const defaultLabelMap = { subagent: "子代理", tool: "工具", steer: "纠偏", error: "错误" };
    const sigil = sigilMap[item.kind] || "•";
    const label = item.label || defaultLabelMap[item.kind] || "输出";
    return `<div class="stream-trace-row">
      <div class="stream-trace-main">
        <span class="stream-sigil ${esc(item.kind)}">${sigil}</span>
        <span class="stream-trace-tag">${esc(label)}</span>
        <span class="stream-trace-text">${esc(item.text)}</span>
        ${stateHtml}
      </div>
    </div>`;
  }

  function summarizeTraceGroup(traceItems, isLive) {
    let cmds = 0;
    let fileChangeOps = 0;
    const touchedFiles = new Set();
    let subs = 0;
    let tools = 0;
    let failedCount = 0;
    let runningItem = null;

    for (const it of traceItems) {
      const running = isLive && (it.status === "running" || it.status === "streaming");
      const failed = it.status === "failed" || (typeof it.exitCode === "number" && it.exitCode !== 0);
      if (running) runningItem = it;
      if (failed) failedCount += 1;
      if (it.kind === "command") cmds += 1;
      else if (it.kind === "file_change") {
        fileChangeOps += 1;
        if (Array.isArray(it.files)) {
          for (const f of it.files) if (f) touchedFiles.add(f);
        }
      } else if (it.kind === "subagent") subs += 1;
      else tools += 1;
    }

    const parts = [];
    if (cmds > 0) parts.push(traceItems.length === 1 ? "执行命令" : `${cmds} 条命令`);
    if (fileChangeOps > 0) {
      const nFiles = touchedFiles.size || fileChangeOps;
      parts.push(`修改 ${nFiles} 个文件`);
    }
    if (subs > 0) parts.push(traceItems.length === 1 ? "子代理" : `${subs} 个子代理`);
    if (tools > 0) parts.push(traceItems.length === 1 ? (traceItems[0].label || "工具调用") : `${tools} 次工具`);

    const label = parts.join(" · ") || `${traceItems.length} 项工具调用`;
    let preview = "";
    const focusItem = runningItem || (traceItems.length === 1 ? traceItems[0] : null);
    if (focusItem) {
      if (focusItem.kind === "command") {
        preview = cleanShellDisplay(focusItem.text);
      } else if (focusItem.kind === "file_change" && Array.isArray(focusItem.files) && focusItem.files.length > 0) {
        preview = focusItem.files.map(pathBasename).slice(0, 2).join(", ");
      } else {
        preview = String(focusItem.text || "").trim();
      }
    }
    return { label, preview, runningItem, failedCount };
  }

  function renderCodexStream(job, { isLive = false } = {}) {
    const rawStream = Array.isArray(job.streamItems)
      ? job.streamItems.filter((it) => it && ((typeof it.text === "string" && it.text.trim()) || (Array.isArray(it.files) && it.files.length > 0)))
      : [];
    const items = rawStream.length > 0
      ? rawStream
      : (isLive ? convertRecentEventsToStream(job.recentEvents) : []);
    const hasStructuredReview = Boolean(!isLive && job.structuredReview && Array.isArray(job.structuredReview.findings));
    const isAdversarialJsonPayload = (txt) =>
      job.kind === "review" && job.mode === "adversarial" && txt.trim().startsWith("{");
    const isToolTraceKind = (k) => k === "command" || k === "file_change" || k === "subagent" || k === "tool";

    const blocks = [];
    let pendingTraceItems = [];
    let traceGroupIdx = 0;
    let hasLivePulse = false;
    let lastRenderedMsgText = "";

    const flushTraces = () => {
      if (pendingTraceItems.length === 0) return;
      const groupKey = `${job.jobId}:${traceGroupIdx++}`;
      const isOpen = state.expandedTraceGroups.has(groupKey);
      const { label, preview, runningItem, failedCount } = summarizeTraceGroup(pendingTraceItems, isLive);
      const stateHtml = runningItem
        ? '<span class="stream-trace-state"><span class="stream-trace-dot inline"></span></span>'
        : failedCount > 0
          ? `<span class="stream-trace-state fail">${failedCount} 失败</span>`
          : `<span class="stream-trace-state ok">${ICONS.ok}</span>`;
      const rowsHtml = pendingTraceItems.map((it) => renderTraceRow(it, isLive)).join("");
      blocks.push(`<details class="stream-trace-group${runningItem ? " live" : ""}" data-trace-group="${esc(groupKey)}"${isOpen ? " open" : ""}>
        <summary class="stream-trace-summary">
          <span class="stream-trace-summary-l">
            ${ICONS.rowChev}
            <span class="stream-trace-summary-label">${esc(label)}</span>
            ${preview ? `<span class="stream-trace-summary-preview" title="${esc(preview)}">${esc(preview)}</span>` : ""}
          </span>
          <span class="stream-trace-summary-r">${stateHtml}</span>
        </summary>
        <div class="stream-trace-body">${rowsHtml}</div>
      </details>`);
      pendingTraceItems = [];
    };

    for (const item of items) {
      if (isToolTraceKind(item.kind)) {
        if (isLive && (item.status === "running" || item.status === "streaming")) hasLivePulse = true;
        pendingTraceItems.push(item);
        continue;
      }
      flushTraces();
      if (item.kind === "steer") {
        blocks.push(`<div class="stream-steer">
          <span class="stream-sigil steer">↳</span>
          <span class="stream-trace-tag">${esc(item.label || "纠偏")}</span>
          <span class="stream-trace-text">${esc(item.text)}</span>
        </div>`);
        continue;
      }
      if (item.kind === "error") {
        blocks.push(`<div class="error-box">${ICONS.alert}<span>${esc(item.text)}</span></div>`);
        continue;
      }
      const txt = String(item.text ?? "").trim();
      if (!txt) continue;
      const itemStreaming = isLive && item.status === "streaming";
      if (item.kind === "reasoning") {
        let body = renderMarkdown(txt, { streaming: itemStreaming });
        if (itemStreaming) {
          body = appendStreamCursor(body);
          hasLivePulse = true;
        }
        blocks.push(`<div class="stream-thought">
          <div class="stream-eyebrow">${ICONS.spark}<span>思考</span></div>
          ${body}
        </div>`);
      } else if (item.kind === "plan") {
        let body = renderMarkdown(txt, { streaming: itemStreaming });
        if (itemStreaming) {
          body = appendStreamCursor(body);
          hasLivePulse = true;
        }
        blocks.push(`<div class="stream-plan">
          <div class="stream-eyebrow plan">${ICONS.compass}<span>执行计划</span></div>
          ${body}
        </div>`);
      } else {
        if (hasStructuredReview && (item.phase === "final_answer" || isAdversarialJsonPayload(txt))) {
          continue;
        }
        if (isLive && isAdversarialJsonPayload(txt)) {
          blocks.push(`<div class="stream-waiting"><span class="stream-waiting-dots"><span></span><span></span><span></span></span><span>正在汇总结构化审查结论…</span></div>`);
          hasLivePulse = true;
          continue;
        }
        const cls = item.phase === "commentary" ? "stream-commentary" : "stream-answer";
        let body = renderMarkdown(txt, { streaming: itemStreaming });
        if (itemStreaming) {
          body = appendStreamCursor(body);
          hasLivePulse = true;
        }
        lastRenderedMsgText = txt;
        blocks.push(`<div class="${cls}">${body}</div>`);
      }
    }
    flushTraces();

    if (hasStructuredReview) {
      blocks.push(renderStructuredReview(job.structuredReview));
    } else if (!isLive) {
      const primaryTxt = String(job.reviewText || job.finalMessage || "").trim();
      if (primaryTxt && primaryTxt !== lastRenderedMsgText) {
        blocks.push(`<div class="stream-answer">${renderMarkdown(primaryTxt)}</div>`);
      }
    }

    if (isLive && !hasLivePulse) {
      blocks.push(`<div class="stream-waiting">
        <span class="stream-waiting-dots"><span></span><span></span><span></span></span>
        <span>${blocks.length > 0 ? "Codex 正在继续输出…" : "等待 Codex 输出…"}</span>
      </div>`);
    }

    if (blocks.length === 0) return "";
    return `<div class="stream-flow">${blocks.join("")}</div>`;
  }

  function renderRepoPill(job, repoNameCounts) {
    const repoLabel = disambiguateRepoName(job.workspaceName, job.workspaceRoot, repoNameCounts);
    if (
      state.viewScope !== "session" ||
      !repoLabel ||
      !(job.isCrossProject || !state.hostWorkspace || (repoNameCounts.get(job.workspaceName) || 0) > 1)
    ) {
      return "";
    }
    return `<span class="pill sky" title="${esc(job.workspaceRoot || repoLabel)}">${ICONS.folder}<span>${esc(repoLabel)}</span></span>`;
  }

  function renderLiveCard(job, repoNameCounts) {
    const headline = getJobHeadline(job);
    const kb = getKindBadge(job);
    const isWaiting = job.status === "awaiting_input";
    const tok = formatTokens(job.tokenUsage);
    const startAttr = job.startedAt ? ` data-live-start="${esc(job.startedAt)}"` : "";
    const repoPillHtml = renderRepoPill(job, repoNameCounts);

    let bodyHtml = renderCodexStream(job, { isLive: true });

    if (isWaiting && job.pendingRequest) {
      const req = job.pendingRequest;
      const cmdText = req.params?.command || req.params?.questions?.map((q) => q.question).join(" / ") || req.method;
      const isQuestion = /requestUserInput/i.test(req.method || "") || Array.isArray(req.params?.questions);
      const ansDraft = state.answerDrafts.get(job.jobId) || "";
      bodyHtml += `<div class="approval-box">
        <div class="approval-title">${ICONS.alert}<span>等待你的审批 / 回复</span></div>
        <div class="approval-cmd">${esc(cmdText)}</div>
        ${isQuestion
          ? `<div style="display:flex;gap:6px;margin-top:8px;">
               <input class="live-input" data-answer-input="${esc(job.jobId)}" data-req-id="${esc(req.requestId)}" type="text" value="${esc(ansDraft)}" placeholder="输入回复（Enter 提交）…" />
               <button class="btn sm primary" data-answer-btn="${esc(job.jobId)}" data-req-id="${esc(req.requestId)}" type="button">提交</button>
             </div>`
          : `<div class="action-grid" style="margin-top:8px;">
               <button class="btn xs ok" data-respond-btn="${esc(job.jobId)}" data-req-id="${esc(req.requestId)}" data-decision="accept" type="button">批准本次</button>
               <button class="btn xs" data-respond-btn="${esc(job.jobId)}" data-req-id="${esc(req.requestId)}" data-decision="acceptForSession" type="button">本会话允许</button>
               <button class="btn xs danger" data-respond-btn="${esc(job.jobId)}" data-req-id="${esc(req.requestId)}" data-decision="decline" type="button">拒绝</button>
             </div>`}
      </div>`;
    }

    if (job.worktreeExists) {
      bodyHtml += `<div class="action-grid">
        <button class="btn xs violet" data-wt-diff="${esc(job.jobId)}" type="button">${ICONS.diff}<span>查看隔离 Diff</span></button>
      </div>`;
    }

    const dockHtml = job.status === "running"
      ? `<div class="live-dock">
          <input class="live-input" data-steer-input="${esc(job.jobId)}" type="text" value="${esc(state.steerDrafts.get(job.jobId) || "")}" placeholder="输入纠偏指令，Enter 即时发送…" />
          <button class="btn xs soft" data-steer-btn="${esc(job.jobId)}" type="button">${ICONS.compass}<span>纠偏</span></button>
          <button class="btn xs danger" data-stop-btn="${esc(job.jobId)}" type="button">停止</button>
        </div>`
      : "";

    return `<article class="live-card ${isWaiting ? "awaiting" : ""}">
      <div class="live-bar"></div>
      <div class="live-body">
        <div class="live-head">
          <div class="live-head-l">
            <span class="live-beacon"><span class="pulse"></span></span>
            <div style="min-width:0;flex:1;">
              <div class="live-title" title="${esc(headline)}">${esc(headline)}</div>
              <div class="live-tags">
                <span class="pill ${esc(kb.cls)}">${kb.icon}<span>${esc(kb.label)}</span></span>
                <span class="pill ${isWaiting ? "rose" : "amber"}">${isWaiting ? "待确认" : "运行中"}</span>
                ${repoPillHtml}
                ${job.model ? `<span class="pill neutral" style="font-family:var(--mono);">${esc(job.model)}${job.effort ? " · " + esc(job.effort) : ""}</span>` : ""}
              </div>
            </div>
          </div>
          <div class="live-metrics">
            <div class="live-timer"${startAttr}>${esc(formatDuration(job.elapsedMs))}</div>
            ${tok ? `<div class="live-tok">${esc(tok)}</div>` : ""}
          </div>
        </div>
        ${bodyHtml}
      </div>
      ${dockHtml}
    </article>`;
  }

  function renderHistoryRow(job, repoNameCounts) {
    const isExpanded = state.expandedJobs.has(job.jobId);
    const headline = getJobHeadline(job);
    const kb = getKindBadge(job);
    const icoSvg = job.status === "completed" ? ICONS.ok : (job.status === "cancelled" ? ICONS.stop : ICONS.err);
    const relTime = formatRelativeTime(job.completedAt || job.updatedAt || job.startedAt);
    const repoPillHtml = renderRepoPill(job, repoNameCounts);

    const chips = [`<span class="pill ${esc(kb.cls)}">${kb.icon}<span>${esc(kb.label)}</span></span>`];
    if (repoPillHtml) chips.push(repoPillHtml);
    if (job.status === "completed" && job.structuredReview && Array.isArray(job.structuredReview.findings)) {
      const findings = job.structuredReview.findings;
      if (findings.length > 0) {
        const hasHigh = findings.some((f) => f.severity === "critical" || f.severity === "high");
        chips.push(`<span class="pill ${hasHigh ? "rose" : "amber"}">${findings.length} 项发现</span>`);
      } else {
        chips.push('<span class="pill emerald">审查通过</span>');
      }
    } else if (job.status === "failed" || job.status === "stale") {
      chips.push(`<span class="pill rose">${job.status === "stale" ? "已失活" : "失败"}</span>`);
    } else if (job.status === "cancelled") {
      chips.push('<span class="pill neutral">已停止</span>');
    }
    if (job.filesChanged && job.filesChanged.length > 0) chips.push(`<span class="pill neutral">${job.filesChanged.length} 文件</span>`);
    if (job.worktreeExists) chips.push(`<span class="pill violet">${ICONS.branch}<span>隔离分支</span></span>`);

    const metricParts = [formatDuration(job.elapsedMs)];
    const tokCompact = formatTokens(job.tokenUsage, true);
    if (tokCompact) metricParts.push(tokCompact);

    let detailHtml = "";
    if (isExpanded) {
      const specs = [];
      if (job.model) specs.push(`<span class="mono">${esc(job.model)}</span>`);
      if (job.effort) specs.push(`<span>${esc(job.effort)}</span>`);
      if (job.serviceTier && job.serviceTier !== "default") specs.push(`<span>${esc(job.serviceTier)}</span>`);
      specs.push(`<span class="mono">${esc(formatDuration(job.elapsedMs))}</span>`);
      const tokFull = formatTokens(job.tokenUsage);
      if (tokFull) specs.push(`<span class="mono">${esc(tokFull)}</span>`);
      if (job.filesChanged && job.filesChanged.length > 0) specs.push(`<span>${job.filesChanged.length} 文件</span>`);

      const shortId = job.jobId.length > 14 ? job.jobId.slice(0, 12) + "…" : job.jobId;
      const isRenaming = state.renameTarget && state.renameTarget.jobId === job.jobId;

      let inner = `<div class="detail-meta">
        <div class="detail-specs">${specs.join("<span>·</span>")}</div>
        <div class="detail-tools">
          <button type="button" class="mini-chip-btn rename-btn" data-open-rename="${esc(job.jobId)}" title="修改此会话标题">${ICONS.edit}<span>改名</span></button>
          <button type="button" class="mini-chip-btn" data-copy="${esc(job.jobId)}" title="点击复制完整 Job ID: ${esc(job.jobId)}">${ICONS.copy}<span>${esc(shortId)}</span></button>
        </div>
      </div>`;

      if (isRenaming) {
        inner += `<div class="inline-bar">
          <input class="live-input" data-rename-input="${esc(job.jobId)}" type="text" value="${esc(state.renameTarget.draft)}" placeholder="输入新的会话标题（Enter 保存）…" maxlength="120" />
          <button class="btn xs primary" data-rename-save="${esc(job.jobId)}" type="button">保存</button>
          <button class="btn xs ghost" data-rename-cancel="${esc(job.jobId)}" type="button">取消</button>
        </div>`;
      }

      if (job.error) inner += `<div class="error-box">${ICONS.alert}<span>${esc(job.error)}</span></div>`;

      inner += job.detailOmitted
        ? '<div class="stream-waiting"><span class="stream-waiting-dots"><span></span><span></span><span></span></span><span>正在加载完整输出…</span></div>'
        : renderCodexStream(job, { isLive: false });

      if (job.worktreeExists) {
        const confirming = state.confirmCleanupJobId === job.jobId;
        inner += `<div class="wt-bar">
          <div class="wt-branch">${ICONS.branch}<span>${esc(job.branchName || "隔离 Worktree")}</span></div>
          <div class="wt-actions">
            <button class="btn xs" data-wt-diff="${esc(job.jobId)}" type="button">${ICONS.diff}<span>查看 Diff</span></button>
            <button class="btn xs violet" data-wt-merge="${esc(job.jobId)}" type="button">合并回主分支</button>
            ${confirming
              ? `<button class="btn xs danger" data-wt-clean-confirm="${esc(job.jobId)}" type="button">确认删除</button><button class="btn xs ghost" data-wt-clean-cancel="${esc(job.jobId)}" type="button">取消</button>`
              : `<button class="btn xs danger" data-wt-clean="${esc(job.jobId)}" type="button">清理</button>`}
          </div>
        </div>`;
      }

      const footerBtns = [];
      const activeInline = state.inlineComposer && state.inlineComposer.jobId === job.jobId ? state.inlineComposer : null;
      if (job.threadId && !job.ephemeral) {
        footerBtns.push(`<button class="btn xs ${activeInline?.mode === "resume" ? "soft" : ""}" data-resume-job="${esc(job.jobId)}" type="button">${ICONS.chat}<span>续聊</span></button>`);
        footerBtns.push(`<button class="btn xs ${activeInline?.mode === "fork" ? "violet" : ""}" data-fork-job="${esc(job.jobId)}" type="button">${ICONS.fork}<span>Fork</span></button>`);
      }
      if (job.status === "failed" || job.status === "cancelled" || job.status === "stale") {
        footerBtns.push(`<button class="btn xs ${activeInline?.mode === "retry" ? "soft" : ""}" data-retry-job="${esc(job.jobId)}" type="button">${ICONS.retry}<span>重试</span></button>`);
      }
      if (footerBtns.length > 0) {
        inner += `<div class="card-actions-bar"><div class="action-grid">${footerBtns.join("")}</div></div>`;
      }

      if (activeInline) {
        const ph = activeInline.mode === "fork"
          ? "输入基于此线程分叉的新探索方向（Enter 执行）…"
          : (activeInline.mode === "retry" ? "补充或确认重新执行的任务指令（Enter 执行）…" : "输入续聊追问或补充要求（Enter 执行）…");
        const ctaLabel = activeInline.mode === "fork" ? "Fork 执行" : (activeInline.mode === "retry" ? "重新执行" : "继续执行");
        inner += `<div class="inline-bar">
          <input class="live-input" data-inline-input="${esc(job.jobId)}" type="text" value="${esc(activeInline.draft || "")}" placeholder="${esc(ph)}" />
          <button class="btn xs primary" data-inline-submit="${esc(job.jobId)}" type="button">${esc(ctaLabel)}</button>
          <button class="btn xs ghost" data-inline-cancel="${esc(job.jobId)}" type="button">取消</button>
        </div>`;
      }

      detailHtml = `<div class="h-row-body">${inner}</div>`;
    }

    return `<article class="h-row ${isExpanded ? "expanded" : ""}">
      <button type="button" class="h-row-head" data-toggle-job="${esc(job.jobId)}" aria-expanded="${isExpanded ? "true" : "false"}">
        <span class="st-glyph ${esc(job.status)}">${icoSvg}</span>
        <span class="h-row-main">
          <span class="h-title" title="${esc(headline)}">${esc(headline)}</span>
          <span class="h-foot">
            <span class="h-meta-left">${chips.join("")}</span>
            <span class="h-foot-r">
              <span class="h-metrics">${esc(metricParts.join(" · "))}</span>
              ${relTime ? `<span>·</span><span>${esc(relTime)}</span>` : ""}
              ${ICONS.rowChev}
            </span>
          </span>
        </span>
      </button>
      ${detailHtml}
    </article>`;
  }

  function renderWorkingTreeFooter(data) {
    if (!data.workspaceRoot || !data.workingTree || !data.workingTree.isGit) return "";
    const wt = data.workingTree;
    if (wt.pending) {
      return `<div class="wt-clean-strip"><span class="wt-clean-l"><span><strong>${esc(data.workspaceName || "工作区")}</strong> · 正在后台检测 Git 变更…</span></span></div>`;
    }
    if (wt.filesCount === 0) {
      return `<div class="wt-clean-strip"><span class="wt-clean-l">
        <span class="st-glyph completed" style="width:18px;height:18px;margin-top:0;">${ICONS.ok}</span>
        <span><strong>${esc(data.workspaceName || "工作区")}</strong> · 暂无未提交改动</span>
      </span></div>`;
    }
    const previewNames = (wt.sampleFiles || []).map(pathBasename).filter(Boolean);
    const more = wt.filesCount > previewNames.length ? ` 等 ${wt.filesCount} 个文件` : "";
    return `<section class="wt-footer-card">
      <div class="wt-footer-top">
        <span class="wt-footer-title">${ICONS.diff}<span>未提交改动</span><span class="pill cyan">${wt.filesCount} 文件</span></span>
        <div class="diff-nums"><span class="stat-add">+${wt.added || 0}</span><span class="stat-del">-${wt.deleted || 0}</span></div>
      </div>
      ${previewNames.length ? `<div class="wt-footer-files" title="${esc((wt.sampleFiles || []).join("\n"))}">${esc(previewNames.join(" · ") + more)}</div>` : ""}
      <div class="action-grid">
        <button class="btn xs" id="changesOpenDiffBtn" type="button">${ICONS.diff}<span>查看 Diff</span></button>
        <button class="btn xs cyan" data-start-review="standard" type="button">${ICONS.shield}<span>审查改动</span></button>
      </div>
    </section>`;
  }

  function captureActiveInputState() {
    const active = document.activeElement;
    if (!active?.closest?.("#jobsList")) return null;
    for (const attr of ["data-steer-input", "data-answer-input", "data-inline-input", "data-rename-input"]) {
      const val = active.getAttribute(attr);
      if (val) {
        return { selector: `[${attr}="${CSS.escape(val)}"]`, start: active.selectionStart, end: active.selectionEnd };
      }
    }
    return null;
  }

  function hasSelectionInside(container) {
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed || !sel.toString()) return false;
    return Boolean(
      (sel.anchorNode && container.contains(sel.anchorNode)) ||
      (sel.focusNode && container.contains(sel.focusNode))
    );
  }

  function buildJobsRenderSig(visibleJobs, data, isSessionMode, trackedCount) {
    const wt = data.workingTree || {};
    const jobParts = visibleJobs.map((j) => {
      const streamSig = Array.isArray(j.streamItems)
        ? j.streamItems.map((it) => `${it.id || ""}:${it.kind}:${it.status}:${it.exitCode ?? ""}:${(it.text || "").length}:${(it.text || "").slice(-24)}`).join(",")
        : "";
      const recentSig = !streamSig && Array.isArray(j.recentEvents)
        ? j.recentEvents.map((ev) => `${ev.id || ""}:${ev.status}:${(ev.summary || "").length}`).join(",")
        : "";
      return [
        j.jobId, j.status, j.threadName || "", j.title || "", j.lastEvent || "",
        j.updatedAt || "", j.tokenUsage?.totalTokens || 0, j.worktreeExists ? 1 : 0,
        j.pendingRequest?.requestId || "", (j.finalMessage || "").length, (j.reviewText || "").length,
        j.structuredReview?.findings?.length ?? -1, j.detailOmitted ? 1 : 0, streamSig, recentSig,
        state.expandedJobs.has(j.jobId) ? 1 : 0
      ].join("|");
    });
    return [
      isSessionMode ? 1 : 0, trackedCount, data.workspaceRoot || "",
      wt.isGit ? 1 : 0, wt.pending ? 1 : 0, wt.filesCount || 0, wt.added || 0, wt.deleted || 0,
      state.confirmCleanupJobId,
      state.inlineComposer ? `${state.inlineComposer.jobId}:${state.inlineComposer.mode}` : "",
      state.renameTarget ? state.renameTarget.jobId : "",
      jobParts.join("||")
    ].join("::");
  }

  function renderJobs(data, { forceRender = false } = {}) {
    const container = $("jobsList");
    const focusSnapshot = captureActiveInputState();
    if (!forceRender && (focusSnapshot || hasSelectionInside(container))) {
      state.renderDeferred = true;
      return;
    }
    state.renderDeferred = false;

    const pool = getPrimaryJobPool(data);
    const repoPathsByName = new Map();
    for (const j of pool) {
      if (j.workspaceName && j.workspaceRoot) {
        if (!repoPathsByName.has(j.workspaceName)) repoPathsByName.set(j.workspaceName, new Set());
        repoPathsByName.get(j.workspaceName).add(j.workspaceRoot);
      }
    }
    const repoNameCounts = new Map([...repoPathsByName.entries()].map(([name, paths]) => [name, paths.size]));
    const liveJobs = pool.filter((j) => j.status === "running" || j.status === "awaiting_input");
    const historyJobs = pool.filter((j) => j.status !== "running" && j.status !== "awaiting_input");
    const projects = Array.isArray(data.projects) ? data.projects : [];
    const trackedWithJobs = projects.filter((p) => (p.jobCount || 0) > 0);
    const isSessionMode = state.viewScope === "session" && Boolean(syncConversationId());

    const visibleJobs = [...liveJobs, ...historyJobs.slice(0, 20)];
    const renderSig = buildJobsRenderSig(visibleJobs, data, isSessionMode, trackedWithJobs.length);
    if (!forceRender && state.jobsRenderSig === renderSig) return;
    state.jobsRenderSig = renderSig;

    let html = "";
    if (liveJobs.length > 0) {
      html += `<div>
        <div class="zone-head">
          <span class="zone-title" style="color:var(--amber);">${ICONS.pulse}<span>进行中</span></span>
          <span class="zone-count">${liveJobs.length}</span>
        </div>
        <div class="live-list">${liveJobs.map((j) => renderLiveCard(j, repoNameCounts)).join("")}</div>
      </div>`;
    }

    if (historyJobs.length === 0 && liveJobs.length === 0) {
      html += `<div class="empty-state">
        <div class="empty-ico">${ICONS.pulse}</div>
        <div class="empty-title">${esc(isSessionMode ? "当前主会话暂无 Codex 任务" : "该项目暂无 Codex 任务记录")}</div>
        <div class="empty-desc">${esc(isSessionMode
          ? "在左侧 Antigravity 对话发起 /codex 任务或审查后，Codex 的实时流式输出与结果将在此同步呈现。"
          : "切换到其他项目，或在左侧对话中委派 Codex 后即可在此查看历史。")}</div>
        ${isSessionMode && trackedWithJobs.length > 0 ? `<div class="empty-actions">
          <button type="button" class="btn xs soft" id="browseHistoryBtn">${ICONS.folder}<span>按项目浏览历史 (${trackedWithJobs.length})</span></button>
        </div>` : ""}
      </div>`;
    } else if (historyJobs.length > 0) {
      html += `<div>
        <div class="zone-head">
          <span class="zone-title">${ICONS.clock}<span>${isSessionMode ? "本会话任务记录" : "项目任务历史"}</span></span>
          <span class="zone-count">${historyJobs.length}</span>
        </div>
        <div class="history-group">${historyJobs.slice(0, 20).map((j) => renderHistoryRow(j, repoNameCounts)).join("")}</div>
      </div>`;
    }

    const wasNearBottom = liveJobs.length > 0 &&
      (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 80);

    html += renderWorkingTreeFooter(data);
    container.innerHTML = html;
    bindJobHandlers(data, pool, trackedWithJobs, projects);

    if (wasNearBottom && !focusSnapshot) {
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "auto" });
    }

    if (focusSnapshot) {
      const restored = container.querySelector(focusSnapshot.selector);
      if (restored) {
        restored.focus();
        if (typeof focusSnapshot.start === "number") {
          try { restored.setSelectionRange(focusSnapshot.start, focusSnapshot.end); } catch {}
        }
      }
    }
  }

  function rerenderJobs() {
    if (state.lastStatus) renderJobs(state.lastStatus, { forceRender: true });
  }

  function bindJobHandlers(data, jobs, trackedWithJobs, projects) {
    const byId = new Map(jobs.map((j) => [j.jobId, j]));
    const wsOf = (jobId) => byId.get(jobId)?.workspaceRoot || data.workspaceRoot || getActiveWorkspace();

    const browseBtn = $("browseHistoryBtn");
    if (browseBtn) {
      browseBtn.onclick = () => selectBrowseProject((trackedWithJobs[0] || projects[0])?.path || "");
    }

    const diffBtn = $("changesOpenDiffBtn");
    if (diffBtn) {
      diffBtn.onclick = () => {
        state.diffJobId = "";
        state.diffWorkspace = data.workspaceRoot || "";
        switchView("diff");
      };
    }

    document.querySelectorAll("#jobsList [data-start-review]").forEach((btn) => {
      btn.onclick = () => {
        const ws = data.workspaceRoot || getActiveWorkspace();
        if (!ws) return showToast("请先选择工作区");
        runBtnAction(btn, "/api/review", {
          workspace: ws,
          mode: "standard",
          conversationId: syncConversationId() || undefined
        }, { loadingText: "启动中…", okMsg: "已启动代码审查", errMsg: "启动审查失败" });
      };
    });

    document.querySelectorAll("#jobsList [data-toggle-job]").forEach((btn) => {
      btn.onclick = () => {
        const jobId = btn.getAttribute("data-toggle-job");
        if (!jobId) return;
        const opening = !state.expandedJobs.has(jobId);
        state.lastStatusVersion = "";
        opening ? state.expandedJobs.add(jobId) : state.expandedJobs.delete(jobId);
        rerenderJobs();
        const job = byId.get(jobId);
        if (opening && job && (job.detailOmitted || (job.threadId && (!Array.isArray(job.streamItems) || job.streamItems.length === 0)))) {
          pollNow(true, { fast: true });
        }
      };
    });

    document.querySelectorAll("#jobsList [data-trace-group]").forEach((det) => {
      det.ontoggle = () => {
        const key = det.getAttribute("data-trace-group");
        if (!key) return;
        det.open ? state.expandedTraceGroups.add(key) : state.expandedTraceGroups.delete(key);
      };
    });

    document.querySelectorAll("#jobsList [data-copy]").forEach((el) => {
      el.onclick = (e) => {
        e.stopPropagation();
        copyText(el.getAttribute("data-copy") || "");
      };
    });

    // In-Place Rename
    const submitRename = (jobId, btn) => {
      const rt = state.renameTarget;
      if (!rt || rt.jobId !== jobId) return;
      const input = document.querySelector(`[data-rename-input="${CSS.escape(jobId)}"]`);
      const name = (input?.value || rt.draft || "").trim();
      if (!name) { showToast("标题不能为空"); input?.focus(); return; }
      runBtnAction(btn, "/api/rename", {
        workspace: rt.workspaceRoot || wsOf(jobId),
        threadId: rt.threadId || undefined,
        jobId,
        name
      }, {
        okMsg: (d) => (d.syncedToCodex ? "已同步更新 Codex 会话标题" : "已更新任务标题"),
        errMsg: "重命名失败",
        onOk: () => { state.renameTarget = null; }
      });
    };

    document.querySelectorAll("[data-open-rename]").forEach((btn) => {
      btn.onclick = () => {
        const jobId = btn.getAttribute("data-open-rename");
        const job = byId.get(jobId);
        if (!job) return;
        state.renameTarget = (state.renameTarget?.jobId === jobId)
          ? null
          : { jobId, threadId: job.threadId || "", workspaceRoot: wsOf(jobId), draft: getJobHeadline(job) };
        rerenderJobs();
        const inp = document.querySelector(`[data-rename-input="${CSS.escape(jobId)}"]`);
        if (inp) { inp.focus(); inp.select(); }
      };
    });

    document.querySelectorAll("[data-rename-input]").forEach((input) => {
      const jobId = input.getAttribute("data-rename-input");
      input.oninput = () => { if (state.renameTarget?.jobId === jobId) state.renameTarget.draft = input.value; };
      bindEnterEscape(
        input,
        () => submitRename(jobId, document.querySelector(`[data-rename-save="${CSS.escape(jobId)}"]`)),
        () => { state.renameTarget = null; rerenderJobs(); }
      );
    });
    document.querySelectorAll("[data-rename-save]").forEach((btn) => {
      btn.onclick = () => submitRename(btn.getAttribute("data-rename-save"), btn);
    });
    document.querySelectorAll("[data-rename-cancel]").forEach((btn) => {
      btn.onclick = () => { state.renameTarget = null; rerenderJobs(); };
    });

    // Live Steer / Stop / Respond
    const submitSteer = (jobId, btn) => {
      const input = document.querySelector(`[data-steer-input="${CSS.escape(jobId)}"]`);
      const guidance = (input?.value || "").trim();
      if (!guidance) return showToast("请输入纠偏指令");
      runBtnAction(btn, "/api/steer", { workspace: wsOf(jobId), jobId, guidance }, {
        okMsg: "已发送纠偏指令",
        errMsg: "纠偏失败",
        onOk: () => { state.steerDrafts.delete(jobId); if (input) input.value = ""; }
      });
    };

    document.querySelectorAll("[data-steer-input]").forEach((input) => {
      const jobId = input.getAttribute("data-steer-input");
      input.oninput = () => state.steerDrafts.set(jobId, input.value);
      bindEnterEscape(input, () => submitSteer(jobId, document.querySelector(`[data-steer-btn="${CSS.escape(jobId)}"]`)));
    });
    document.querySelectorAll("[data-steer-btn]").forEach((btn) => {
      btn.onclick = () => submitSteer(btn.getAttribute("data-steer-btn"), btn);
    });

    document.querySelectorAll("[data-stop-btn]").forEach((btn) => {
      btn.onclick = () => {
        const jobId = btn.getAttribute("data-stop-btn");
        runBtnAction(btn, "/api/stop", { workspace: wsOf(jobId), jobId }, {
          loadingText: "停止中…",
          okMsg: "已停止任务",
          errMsg: "停止失败"
        });
      };
    });

    document.querySelectorAll("[data-respond-btn]").forEach((btn) => {
      btn.onclick = () => {
        const jobId = btn.getAttribute("data-respond-btn");
        runBtnAction(btn, "/api/respond", {
          workspace: wsOf(jobId),
          jobId,
          requestId: btn.getAttribute("data-req-id"),
          decision: btn.getAttribute("data-decision")
        }, { okMsg: "已发送审批响应", errMsg: "发送失败" });
      };
    });

    const submitAnswer = (jobId, requestId, btn) => {
      const input = document.querySelector(`[data-answer-input="${CSS.escape(jobId)}"]`);
      const answer = (input?.value || "").trim();
      if (!answer) return showToast("请输入回复");
      runBtnAction(btn, "/api/respond", { workspace: wsOf(jobId), jobId, requestId, answer }, {
        okMsg: "已提交回复",
        errMsg: "提交失败",
        onOk: () => state.answerDrafts.delete(jobId)
      });
    };

    document.querySelectorAll("[data-answer-input]").forEach((input) => {
      const jobId = input.getAttribute("data-answer-input");
      const reqId = input.getAttribute("data-req-id");
      input.oninput = () => state.answerDrafts.set(jobId, input.value);
      bindEnterEscape(input, () => submitAnswer(jobId, reqId, document.querySelector(`[data-answer-btn="${CSS.escape(jobId)}"]`)));
    });
    document.querySelectorAll("[data-answer-btn]").forEach((btn) => {
      btn.onclick = () => submitAnswer(btn.getAttribute("data-answer-btn"), btn.getAttribute("data-req-id"), btn);
    });

    // Worktree Actions
    document.querySelectorAll("[data-wt-diff]").forEach((btn) => {
      btn.onclick = () => {
        const jobId = btn.getAttribute("data-wt-diff") || "";
        state.diffJobId = jobId;
        state.diffWorkspace = wsOf(jobId);
        switchView("diff");
      };
    });
    document.querySelectorAll("[data-wt-merge]").forEach((btn) => {
      btn.onclick = () => {
        const jobId = btn.getAttribute("data-wt-merge");
        const job = byId.get(jobId);
        sendToChat(`请审阅 Codex 隔离 worktree 任务 ${jobId}（分支 ${job?.branchName || ""}，路径 ${job?.worktreePath || ""}）的改动；确认无误后将其安全合回主工作区并清理该 worktree。`);
      };
    });
    document.querySelectorAll("[data-wt-clean]").forEach((btn) => {
      btn.onclick = () => { state.confirmCleanupJobId = btn.getAttribute("data-wt-clean") || ""; rerenderJobs(); };
    });
    document.querySelectorAll("[data-wt-clean-cancel]").forEach((btn) => {
      btn.onclick = () => { state.confirmCleanupJobId = ""; rerenderJobs(); };
    });
    document.querySelectorAll("[data-wt-clean-confirm]").forEach((btn) => {
      btn.onclick = () => {
        const jobId = btn.getAttribute("data-wt-clean-confirm");
        runBtnAction(btn, "/api/worktree/cleanup", { workspace: wsOf(jobId), jobId }, {
          okMsg: "已清理 Worktree",
          errMsg: "清理失败",
          onOk: () => {
            state.confirmCleanupJobId = "";
            if (state.diffJobId === jobId) state.diffJobId = "";
          }
        });
      };
    });

    // Inline Resume / Fork / Retry Composer
    const openInlineComposer = (jobId, mode, defaultDraft = "") => {
      const job = byId.get(jobId);
      if (!job) return;
      state.inlineComposer = (state.inlineComposer?.jobId === jobId && state.inlineComposer.mode === mode)
        ? null
        : { jobId, threadId: job.threadId || "", workspaceRoot: wsOf(jobId), mode, draft: defaultDraft };
      rerenderJobs();
      document.querySelector(`[data-inline-input="${CSS.escape(jobId)}"]`)?.focus();
    };

    const submitInlineComposer = (jobId, btn) => {
      const ic = state.inlineComposer;
      if (!ic || ic.jobId !== jobId) return;
      const input = document.querySelector(`[data-inline-input="${CSS.escape(jobId)}"]`);
      const prompt = (input?.value || ic.draft || "").trim();
      if (!prompt) { showToast("请输入指令内容"); input?.focus(); return; }
      const payload = {
        workspace: ic.workspaceRoot || wsOf(jobId),
        prompt,
        conversationId: syncConversationId() || undefined
      };
      if (ic.mode === "resume" || ic.mode === "fork") payload.threadId = ic.threadId;
      runBtnAction(btn, ic.mode === "fork" ? "/api/fork" : "/api/task", payload, {
        okMsg: ic.mode === "fork" ? "已 Fork 并启动执行" : "已启动后台执行",
        errMsg: "启动失败",
        onOk: () => { state.inlineComposer = null; }
      });
    };

    document.querySelectorAll("[data-resume-job]").forEach((btn) => {
      btn.onclick = () => openInlineComposer(btn.getAttribute("data-resume-job"), "resume");
    });
    document.querySelectorAll("[data-fork-job]").forEach((btn) => {
      btn.onclick = () => openInlineComposer(btn.getAttribute("data-fork-job"), "fork");
    });
    document.querySelectorAll("[data-retry-job]").forEach((btn) => {
      btn.onclick = () => {
        const jobId = btn.getAttribute("data-retry-job");
        const job = byId.get(jobId);
        if (!job) return;
        const common = {
          workspace: wsOf(jobId),
          model: job.model || undefined,
          effort: job.effort || undefined,
          serviceTier: job.serviceTier || undefined,
          conversationId: syncConversationId() || undefined
        };
        if (job.kind === "review") {
          runBtnAction(btn, "/api/review", {
            ...common,
            mode: job.mode === "adversarial" ? "adversarial" : "standard",
            focus: job.focus || undefined
          }, { okMsg: "已重新发起审查", errMsg: "重试失败" });
          return;
        }
        if (job.prompt) {
          runBtnAction(btn, "/api/task", { ...common, prompt: job.prompt }, { okMsg: "已重新发起任务", errMsg: "重试失败" });
          return;
        }
        openInlineComposer(jobId, "retry", job.title || "");
      };
    });

    document.querySelectorAll("[data-inline-input]").forEach((input) => {
      const jobId = input.getAttribute("data-inline-input");
      input.oninput = () => { if (state.inlineComposer?.jobId === jobId) state.inlineComposer.draft = input.value; };
      bindEnterEscape(
        input,
        () => submitInlineComposer(jobId, document.querySelector(`[data-inline-submit="${CSS.escape(jobId)}"]`)),
        () => { state.inlineComposer = null; rerenderJobs(); }
      );
    });
    document.querySelectorAll("[data-inline-submit]").forEach((btn) => {
      btn.onclick = () => submitInlineComposer(btn.getAttribute("data-inline-submit"), btn);
    });
    document.querySelectorAll("[data-inline-cancel]").forEach((btn) => {
      btn.onclick = () => { state.inlineComposer = null; rerenderJobs(); };
    });
  }

  // ── Diff View Rendering ──
  function formatPatchHtml(patch) {
    return String(patch || "")
      .split(/\r?\n/)
      .map((line) => {
        const safe = esc(line);
        if (line.startsWith("+") && !line.startsWith("+++")) return `<span class="diff-line-add">${safe}</span>`;
        if (line.startsWith("-") && !line.startsWith("---")) return `<span class="diff-line-del">${safe}</span>`;
        if (line.startsWith("@@")) return `<span class="diff-line-hunk">${safe}</span>`;
        return safe + "\n";
      })
      .join("");
  }

  async function loadDiff() {
    const ws = state.diffWorkspace || getActiveWorkspace();
    const area = $("diffArea");
    const stats = $("diffStats");
    const resetBtn = $("diffResetBtn");
    const refreshBtn = $("diffRefreshBtn");
    const diffBadge = $("navDiffBadge");
    const projects = Array.isArray(state.lastStatus?.projects) ? state.lastStatus.projects : [];

    if (!ws) {
      $("diffTitle").textContent = "工作区 Diff";
      stats.innerHTML = "";
      diffBadge.textContent = "0";
      resetBtn.style.display = "none";
      area.innerHTML = `<div class="empty-state">
        <div class="empty-ico">${ICONS.diff}</div>
        <div class="empty-title">当前未绑定工作区</div>
        <div class="empty-desc">打开代码仓库，或从下方选择一个项目预览其未提交改动。</div>
        ${projects.length > 0 ? `<div class="empty-actions">
          <div class="pop-select-wrap" style="max-width:240px;">
            <select class="pop-select" id="diffEmptyProjectSel"><option value="">选择项目查看 Diff…</option>${buildProjectOptionsHtml(projects)}</select>
            <svg class="select-caret" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 6.5 8 10l3.5-3.5"/></svg>
          </div>
        </div>` : ""}
      </div>`;
      const emptySel = $("diffEmptyProjectSel");
      if (emptySel) {
        emptySel.onchange = () => { if (emptySel.value) { state.diffWorkspace = emptySel.value; loadDiff(); } };
      }
      return;
    }

    refreshBtn.classList.add("spin");
    try {
      let url = "/api/diff?workspace=" + encodeURIComponent(ws);
      if (state.diffJobId) url += "&jobId=" + encodeURIComponent(state.diffJobId);
      const r = await apiFetch(url);
      const d = await r.json();
      state.diffLoadedForWs = ws;
      const wsName = pathBasename(ws);
      resetBtn.style.display = d.source === "worktree" ? "inline-flex" : "none";
      $("diffTitle").textContent = d.source === "worktree"
        ? `Worktree · ${d.branchName || state.diffJobId}`
        : `主工作区 · ${wsName}`;

      const fileCount = (d.files || []).length;
      diffBadge.textContent = String(fileCount);

      if (!d.isGit) {
        stats.innerHTML = '<span style="color:var(--soft);font-weight:500;">非 Git 仓库</span>';
        area.innerHTML = `<div class="empty-state"><div class="empty-ico">${ICONS.folder}</div><div class="empty-title">当前目录不是 Git 仓库</div></div>`;
        return;
      }
      if (fileCount === 0) {
        stats.innerHTML = '<span style="color:var(--emerald);font-weight:580;">工作区干净</span>';
        area.innerHTML = `<div class="empty-state">
          <div class="empty-ico" style="color:var(--emerald);background:var(--emerald-soft);border-color:var(--emerald-border);">${ICONS.ok}</div>
          <div class="empty-title">暂无未提交改动</div>
          <div class="empty-desc">Codex 修改代码后可在此逐文件预览彩色补丁。</div>
        </div>`;
        return;
      }

      stats.innerHTML = `<span class="stat-add">+${d.summary?.added || 0}</span><span class="stat-del">-${d.summary?.deleted || 0}</span><span style="color:var(--soft);font-weight:500;">· ${fileCount} 文件</span>`;
      area.innerHTML = d.files
        .map((f) => {
          const badgeCls = f.status === "?" ? "Q" : f.status;
          return `<details class="diff-file" data-diff-path="${esc(f.path)}" ${state.expandedDiffFiles.has(f.path) ? "open" : ""}>
            <summary>
              <span style="display:flex;align-items:center;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
                <span class="diff-badge ${esc(badgeCls)}">${esc(f.status)}</span>
                <span style="overflow:hidden;text-overflow:ellipsis;">${esc(f.path)}</span>
              </span>
              <span class="diff-nums" style="font-size:11px;flex-shrink:0;"><span class="stat-add">+${f.added}</span><span class="stat-del">-${f.deleted}</span></span>
            </summary>
            <pre class="diff-patch">${formatPatchHtml(f.patch || "(无文本补丁)")}</pre>
          </details>`;
        })
        .join("") + (d.truncated ? '<div style="font-size:11px;color:var(--soft);text-align:center;">已达 128KB 预览上限，部分补丁已截断</div>' : "");

      area.querySelectorAll("[data-diff-path]").forEach((det) => {
        det.ontoggle = () => {
          const fp = det.getAttribute("data-diff-path");
          det.open ? state.expandedDiffFiles.add(fp) : state.expandedDiffFiles.delete(fp);
        };
      });
    } catch {
      area.innerHTML = `<div class="empty-state"><div class="empty-title">读取 Git Diff 失败</div></div>`;
    } finally {
      refreshBtn.classList.remove("spin");
    }
  }

  // ── Polling, Cache & Bootstrap ──
  async function loadOptions(force = false) {
    const ws = getSettingsWorkspace();
    try {
      const r = await apiFetch("/api/options?workspace=" + encodeURIComponent(ws) + (force ? "&refresh=1" : ""));
      const d = await r.json();
      if (Array.isArray(d.models)) {
        state.models = d.models;
        if (state.settingsOpen) renderSettingsPopover();
      }
    } catch {
      // Non-fatal options fetch failure.
    }
  }

  async function pollNow(forceRender = false, { fast = true, refresh = false } = {}) {
    const seq = ++state.pollSeq;
    const prevConv = state.conversationId;
    const convId = syncConversationId();
    if (prevConv !== convId) state.lastStatusVersion = "";
    if (!prevConv && convId && !state.userPickedScope) state.viewScope = "session";
    if (!convId && state.viewScope === "session") state.viewScope = "project";
    const pollScope = state.viewScope === "project" ? "project" : "session";
    const ws = getTargetWorkspaceForPoll();
    const qs = ["scope=" + pollScope];
    if (ws) qs.push("workspace=" + encodeURIComponent(ws));
    if (state.hostWorkspace) qs.push("hostWorkspace=" + encodeURIComponent(state.hostWorkspace));
    if (convId) qs.push("conversationId=" + encodeURIComponent(convId));
    if (state.expandedJobs.size > 0) qs.push("expand=" + encodeURIComponent([...state.expandedJobs].slice(0, 10).join(",")));
    if (!forceRender && !refresh && state.lastStatusVersion) {
      qs.push("sinceVersion=" + encodeURIComponent(state.lastStatusVersion));
    }
    if (fast) qs.push("fast=1");
    if (refresh) qs.push("refresh=1");
    try {
      const r = await apiFetch("/api/status" + (qs.length ? "?" + qs.join("&") : ""));
      const data = await r.json();
      if (seq !== state.pollSeq) return;
      if (typeof data.uiRevision === "string" && data.uiRevision) {
        if (!state.initialUiRevision) state.initialUiRevision = data.uiRevision;
        else if (data.uiRevision !== state.initialUiRevision) state.uiStale = true;
      }
      if (data.unchanged) {
        if (state.uiStale) renderVersionBanner(state.lastStatus || data);
        if (state.renderDeferred && state.lastStatus) renderJobs(state.lastStatus);
        const prev = state.lastStatus;
        const anyActive = Boolean(prev && ((prev.conversationActiveCount || 0) > 0 || (prev.sameWorkspaceActiveCount || 0) > 0));
        schedulePoll(prev?.workingTree?.pending ? 450 : (anyActive ? 900 : 8000));
        return;
      }
      state.lastStatusVersion = typeof data.statusVersion === "string" ? data.statusVersion : "";
      state.lastStatus = data;
      // Standalone browser fallback (no host conversationId): auto-pick first tracked project with history.
      if (!convId && state.viewScope === "project" && !state.browseWorkspace && Array.isArray(data.projects) && data.projects.length > 0) {
        const first = data.projects.find((p) => (p.jobCount || 0) > 0) || data.projects[0];
        if (first?.path) {
          state.browseWorkspace = first.path;
          state.lastStatusVersion = "";
          pollNow(true, { fast: true });
          return;
        }
      }
      if (data.workspaceRoot) {
        if (data.config) state.settingsConfigByWs.set(data.workspaceRoot, data.config);
        if (pollScope === "project") {
          state.statusCacheByWs.set(data.workspaceRoot, {
            workspaceRoot: data.workspaceRoot,
            workspaceName: data.workspaceName,
            config: data.config,
            workingTree: data.workingTree,
            jobs: data.jobs,
            sameWorkspaceActiveCount: data.sameWorkspaceActiveCount,
            otherConversationWriteConflict: data.otherConversationWriteConflict
          });
        }
      }

      renderQuota(data.quota);
      renderVersionBanner(data);
      renderAlerts(data);
      renderMastheadBadges(data);
      renderContextStrip(data);
      renderJobs(data, { forceRender: forceRender || prevConv !== convId });
      if (state.settingsOpen) renderSettingsPopover();
      const activeDiffWs = state.diffWorkspace || data.workspaceRoot || "";
      if (state.activeView === "diff" && activeDiffWs && state.diffLoadedForWs !== activeDiffWs) loadDiff();

      const anyActive = (data.conversationActiveCount || 0) > 0 || (data.sameWorkspaceActiveCount || 0) > 0;
      schedulePoll(data.workingTree?.pending ? 450 : (anyActive ? 900 : 8000));
    } catch {
      if (seq === state.pollSeq) schedulePoll(8000);
    }
  }

  function schedulePoll(ms) {
    clearTimeout(state.pollTimer);
    if (document.hidden) return;
    state.pollTimer = setTimeout(() => pollNow(false), ms);
  }

  state.tickTimer = setInterval(() => {
    if (document.hidden) return;
    const now = Date.now();
    document.querySelectorAll("[data-live-start]").forEach((el) => {
      const startMs = Date.parse(el.getAttribute("data-live-start") || "");
      if (Number.isFinite(startMs)) el.textContent = formatDuration(Math.max(0, now - startMs));
    });
  }, 1000);

  // Masthead & Global Listeners
  $("navJobs").onclick = () => switchView("jobs");
  $("navDiff").onclick = () => switchView("diff");
  $("settingsBtn").onclick = () => toggleSettings();
  $("settingsCloseBtn").onclick = () => toggleSettings(false);
  $("settingsBackdrop").onclick = () => toggleSettings(false);

  $("cfgWorkspaceSelect").onchange = () => {
    const next = $("cfgWorkspaceSelect").value || "";
    if (next && state.viewScope === "project") {
      selectBrowseProject(next);
      return;
    }
    state.settingsWorkspace = next;
    renderSettingsPopover();
    if (next) loadSettingsWorkspaceConfig(next);
  };
  $("cfgModelSelect").onchange = () => saveWorkspaceConfig({ defaultModel: $("cfgModelSelect").value || null });
  $("cfgEffortSelect").onchange = () => saveWorkspaceConfig({ defaultEffort: $("cfgEffortSelect").value || null });
  $("cfgStopGateSwitch").onclick = () => {
    saveWorkspaceConfig({ stopReviewGate: $("cfgStopGateSwitch").getAttribute("aria-pressed") !== "true" });
  };
  $("cfgResetBtn").onclick = () => saveWorkspaceConfig({ defaultModel: null, defaultEffort: null, defaultServiceTier: null });

  $("refreshBtn").onclick = async () => {
    if (state.uiStale) {
      window.location.reload();
      return;
    }
    const btn = $("refreshBtn");
    btn.classList.add("spin");
    await pollNow(true, { fast: false, refresh: true });
    if (state.settingsOpen) await loadOptions(true);
    if (state.activeView === "diff") await loadDiff();
    btn.classList.remove("spin");
  };

  $("quotaPill").onclick = async () => {
    $("quotaText").innerHTML = '<span class="quota-reset">刷新中…</span>';
    try {
      const r = await apiFetch("/api/quota?refresh=1");
      const d = await r.json();
      renderQuota(d.quota);
      showToast(d.ok ? "额度已刷新" : "暂未获取到实时额度");
    } catch {
      showToast("额度刷新失败");
    }
  };

  $("diffRefreshBtn").onclick = () => loadDiff();
  $("diffResetBtn").onclick = () => {
    state.diffJobId = "";
    state.diffWorkspace = "";
    loadDiff();
  };

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (state.settingsOpen) { toggleSettings(false); return; }
    let dirty = false;
    if (state.confirmCleanupJobId) { state.confirmCleanupJobId = ""; dirty = true; }
    if (state.inlineComposer) { state.inlineComposer = null; dirty = true; }
    if (state.renameTarget) { state.renameTarget = null; dirty = true; }
    if (dirty) rerenderJobs();
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) pollNow(false);
  });

  // Bootstrap: poll immediately with synchronous window.sidecar.conversationId so
  // initial render never stalls waiting on host workspace-change push.
  pollNow(true, { fast: true });

  if (window.sidecar && typeof window.sidecar.onWorkspaceChange === "function") {
    window.sidecar.onWorkspaceChange((uris) => {
      const next = Array.isArray(uris) && uris.length > 0 ? uris[0] : "";
      if (next === state.hostWorkspace) return;
      state.hostWorkspace = next;
      state.lastStatusVersion = "";
      if (!state.settingsWorkspace || state.viewScope === "session") {
        state.settingsWorkspace = next;
      }
      if (state.viewScope === "session") {
        resetDiffState(true);
      }
      pollNow(true, { fast: true });
    });
  }
})();
