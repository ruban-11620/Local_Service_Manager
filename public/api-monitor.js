/* API Monitor Dashboard Client Logic */
(function () {
  "use strict";

  const apiState = {
    serviceId: null,
    events: [],
    stats: null,
    duplicates: [],
    config: null,
    status: "disabled",
    statusReason: null,
    runtime: null,
    paused: false,
    showSettings: false,
    showDuplicates: true,
    selectedEventId: null,
    selectedDetail: null,
    filters: {
      window: "all",
      status: "all",
      speed: "all",
      largeOnly: false,
      method: "ALL",
      q: "",
      sort: "newest"
    },
    activeCard: "total",
    loading: false,
    loadError: null,
    backendOutdated: false,
    refreshTimer: null,
    pendingRender: false
  };

  function byId(id) {
    return document.getElementById(id);
  }

  function formatDuration(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
    if (ms < 1000) return `${Math.round(ms * 10) / 10}ms`;
    return `${(ms / 1000).toFixed(2)}s`;
  }

  function formatPayloadSize(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "—";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatTime(ms) {
    if (!ms) return "—";
    try {
      return new Date(ms).toLocaleTimeString();
    } catch {
      return "—";
    }
  }

  async function copyText(text, label) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      if (typeof toast === "function") toast(`${label} copied to clipboard`, "success");
    } catch {
      if (typeof toast === "function") toast(`Failed to copy ${label}`, "error");
    }
  }

  function buildQueryString() {
    const f = apiState.filters;
    const params = new URLSearchParams();
    params.set("window", f.window);
    params.set("status", f.status);
    params.set("speed", f.speed);
    if (f.largeOnly) params.set("largeOnly", "1");
    params.set("method", f.method);
    if (f.q) params.set("q", f.q);
    params.set("sort", f.sort);
    return params.toString();
  }

  async function fetchApiMonitorData(serviceId) {
    if (!serviceId) return;
    if (apiState.serviceId !== serviceId) {
      apiState.serviceId = serviceId;
      apiState.selectedEventId = null;
      apiState.selectedDetail = null;
    }
    apiState.loading = true;
    apiState.loadError = null;
    try {
      const data = await api(`/api/services/${encodeURIComponent(serviceId)}/api-events?${buildQueryString()}`);
      if (apiState.serviceId !== serviceId) return;
      apiState.backendOutdated = false;
      apiState.events = data.events || [];
      apiState.stats = data.stats || null;
      apiState.duplicates = data.duplicates || [];
      apiState.config = data.config || null;
      apiState.status = data.status || "disabled";
      apiState.statusReason = data.statusReason || null;
      apiState.runtime = data.runtime || null;
      updateTabBadge();
      renderApiMonitorTab();
    } catch (err) {
      const msg = err?.message || "Unknown error";
      apiState.loadError = msg;
      if (/not found/i.test(msg)) {
        apiState.backendOutdated = true;
      }
      renderApiMonitorTab();
    } finally {
      apiState.loading = false;
    }
  }

  function updateTabBadge() {
    const badge = byId("apiMonitorCount");
    if (!badge) return;
    const failed = apiState.stats?.failed ?? 0;
    const activeSvc = (typeof services !== "undefined") ? services.find(s => s.id === activeServiceId) : null;
    const svcFailed = activeSvc ? (activeSvc.apiFailedCount || 0) : failed;
    const count = (apiState.serviceId === activeServiceId && apiState.stats) ? failed : svcFailed;
    if (count > 0) {
      badge.textContent = count;
      badge.classList.add("has-alerts");
      badge.hidden = false;
    } else {
      badge.hidden = true;
    }
  }

  function scheduleRefresh() {
    if (apiState.refreshTimer) return;
    apiState.refreshTimer = setTimeout(() => {
      apiState.refreshTimer = null;
      if (typeof activeServiceId !== "undefined" && activeServiceId && typeof currentTab !== "undefined" && currentTab === "api-monitor" && !apiState.paused) {
        fetchApiMonitorData(activeServiceId);
      }
    }, 180);
  }

  function handleSseEvent(data) {
    if (!data || !data.type) return;
    if (data.type === "api-event" || data.type === "api-event-updated" || data.type === "api-events-cleared") {
      const svcId = data.serviceId || data.id;
      if (typeof services !== "undefined" && Array.isArray(services)) {
        const svc = services.find(s => s.id === svcId);
        if (svc) {
          if (data.type === "api-events-cleared") {
            svc.apiEventCount = 0;
            svc.apiFailedCount = 0;
            svc.apiSlowCount = 0;
          } else if (data.type === "api-event" && data.event) {
            svc.apiEventCount = (svc.apiEventCount || 0) + 1;
            if (data.event.isFailed) svc.apiFailedCount = (svc.apiFailedCount || 0) + 1;
            if (data.event.isSlow) svc.apiSlowCount = (svc.apiSlowCount || 0) + 1;
          }
          const badge = document.querySelector(`[data-api-badge-id="${svcId}"]`);
          if (badge) {
            badge.textContent = (svc.apiFailedCount || 0) > 0
              ? `API · ${svc.apiFailedCount} err`
              : ((svc.apiEventCount || 0) > 0 ? `API · ${svc.apiEventCount}` : "API");
          }
        }
      }
      updateTabBadge();
      if (typeof activeServiceId !== "undefined" && svcId === activeServiceId && typeof currentTab !== "undefined" && currentTab === "api-monitor") {
        if (!apiState.paused) {
          scheduleRefresh();
          if (apiState.selectedEventId && data.event && data.event.id === apiState.selectedEventId) {
            selectApiEvent(apiState.selectedEventId);
          }
        }
      }
    }
  }

  async function toggleMonitoringEnabled(nextEnabled) {
    if (!activeServiceId) return;
    try {
      const res = await api(`/api/services/${encodeURIComponent(activeServiceId)}/api-monitor`, "PUT", {
        enabled: Boolean(nextEnabled)
      });
      apiState.config = res.config;
      apiState.status = res.status;
      apiState.statusReason = res.statusReason;
      if (typeof toast === "function") {
        toast(
          res.restartRequired
            ? `API Monitor ${nextEnabled ? "enabled" : "disabled"}. Restart service to apply.`
            : `API Monitor ${nextEnabled ? "enabled" : "disabled"}.`,
          "success"
        );
      }
      if (typeof refreshServices === "function") await refreshServices();
      await fetchApiMonitorData(activeServiceId);
    } catch (err) {
      const msg = err.message || "Failed to update monitoring state";
      if (/not found/i.test(msg)) {
        apiState.backendOutdated = true;
        renderApiMonitorTab();
        if (typeof toast === "function") toast("Restart node server.js to activate API Monitor endpoints.", "error");
      } else {
        if (typeof toast === "function") toast(msg, "error");
      }
    }
  }

  async function saveThresholdSettings(e) {
    e.preventDefault();
    if (!activeServiceId) return;
    const normalMaxMs = Number(byId("apimSetNormal")?.value || 300);
    const moderateMaxMs = Number(byId("apimSetModerate")?.value || 1000);
    const slowMaxMs = Number(byId("apimSetSlow")?.value || 3000);
    const largePayloadKb = Number(byId("apimSetLargeKb")?.value || 512);
    const retentionLimit = Number(byId("apimSetRetention")?.value || 1000);
    const logWindowSec = Number(byId("apimSetLogWin")?.value || 5);
    const captureErrorBody = Boolean(byId("apimSetErrorBody")?.checked);

    try {
      const res = await api(`/api/services/${encodeURIComponent(activeServiceId)}/api-monitor`, "PUT", {
        retentionLimit,
        captureErrorBody,
        logWindowMs: Math.round(logWindowSec * 1000),
        thresholds: {
          normalMaxMs,
          moderateMaxMs,
          slowMaxMs,
          largePayloadBytes: Math.round(largePayloadKb * 1024)
        }
      });
      apiState.config = res.config;
      apiState.showSettings = false;
      if (typeof toast === "function") {
        toast(res.restartRequired ? "Settings saved. Restart service to apply error body setting." : "API Monitor settings updated.", "success");
      }
      await fetchApiMonitorData(activeServiceId);
    } catch (err) {
      if (typeof toast === "function") toast(err.message || "Failed to save settings", "error");
    }
  }

  async function clearApiHistory() {
    if (!activeServiceId) return;
    try {
      await api(`/api/services/${encodeURIComponent(activeServiceId)}/api-events/clear`, "POST");
      apiState.events = [];
      apiState.selectedEventId = null;
      apiState.selectedDetail = null;
      if (typeof toast === "function") toast("API history cleared (console logs preserved).", "info");
      await fetchApiMonitorData(activeServiceId);
    } catch (err) {
      if (typeof toast === "function") toast(err.message || "Failed to clear API history", "error");
    }
  }

  async function selectApiEvent(eventId) {
    if (!activeServiceId || !eventId) return;
    apiState.selectedEventId = eventId;
    renderApiMonitorTab();
    try {
      const detail = await api(`/api/services/${encodeURIComponent(activeServiceId)}/api-events/${encodeURIComponent(eventId)}`);
      if (apiState.selectedEventId !== eventId) return;
      apiState.selectedDetail = detail;
      renderApiMonitorTab();
    } catch (err) {
      if (typeof toast === "function") toast(err.message || "Failed to load request details", "error");
    }
  }

  function closeApiDetail() {
    apiState.selectedEventId = null;
    apiState.selectedDetail = null;
    renderApiMonitorTab();
  }

  function statusBadgeLabel(ev) {
    if (ev.aborted) return `ABORTED${ev.statusCode ? ` (${ev.statusCode})` : ""}`;
    if (ev.networkError) return "NET ERR";
    return String(ev.statusCode ?? "—");
  }

  function speedLabel(speedClass) {
    if (speedClass === "critical") return "Critical";
    if (speedClass === "slow") return "Slow";
    if (speedClass === "moderate") return "Moderate";
    return "Normal";
  }

  function buildErrorDetailsText(detail) {
    const ev = detail.event;
    const lines = [
      `Service: ${ev.serviceName || ev.serviceId}`,
      `Request: ${ev.method} ${ev.url}`,
      `Status: ${statusBadgeLabel(ev)} (${ev.classification})`,
      `Duration: ${formatDuration(ev.durationMs)}`,
      `Request ID: ${ev.requestId}`,
      `Error Message: ${ev.errorMessage || "Not captured"}`
    ];
    if (ev.backendTrace?.exceptionType) lines.push(`Exception Type: ${ev.backendTrace.exceptionType}`);
    if (ev.backendTrace?.stack) lines.push(`Backend Stack:\n${ev.backendTrace.stack}`);
    if (ev.errorSnippet) lines.push(`Error Snippet:\n${JSON.stringify(ev.errorSnippet, null, 2)}`);
    return lines.join("\n");
  }

  function buildFrontendTraceText(detail) {
    const ft = detail.event.frontendTrace;
    if (!ft) return "Frontend Trace: Not captured (request did not include Angular observer telemetry).";
    return [
      `Component: ${ft.component || "Unknown"}`,
      `Service: ${ft.service || "Unknown"}`,
      `Function: ${ft.functionName || "Unknown"}`,
      `File: ${ft.sourceFile || ft.generatedFile || "Not captured"}`,
      `Line: ${ft.line ?? ft.generatedLine ?? "Not captured"}${ft.column != null ? `:${ft.column}` : ""}`,
      `Attribution Mode: ${ft.attributionMode || "unknown"}`,
      ft.stack ? `\nStack:\n${ft.stack}` : ""
    ].filter(Boolean).join("\n");
  }

  function buildRelatedLogsText(detail) {
    const logs = detail.relatedLogs || [];
    if (logs.length === 0) return "No related console logs found around this request.";
    return logs.map(l => `[${l.matchType === "request-id" ? "exact-id" : "approx-time"}] ${l.clean}`).join("\n");
  }

  function renderDetailPanel() {
    if (!apiState.selectedEventId) return "";
    if (!apiState.selectedDetail || apiState.selectedDetail.event?.id !== apiState.selectedEventId) {
      return `
        <aside class="apim-detail-card" aria-label="Request details">
          <div class="apim-detail-head">
            <div class="apim-detail-title">Loading request details…</div>
            <button type="button" class="btn btn-quiet btn-icon-sm" onclick="ApiMonitor.closeDetail()" aria-label="Close details">✕</button>
          </div>
        </aside>`;
    }

    const detail = apiState.selectedDetail;
    const ev = detail.event;
    const ft = ev.frontendTrace;
    const bt = ev.backendTrace;
    const lat = detail.latency;
    const logs = detail.relatedLogs || [];

    return `
      <aside class="apim-detail-card" aria-label="Request details">
        <div class="apim-detail-head">
          <div>
            <div class="apim-detail-title">
              <span class="apim-method ${escHtml(ev.method)}">${escHtml(ev.method)}</span>
              ${escHtml(ev.url)}
            </div>
            <div style="margin-top:4px; display:flex; flex-wrap:wrap; gap:6px; align-items:center;">
              <span class="apim-status-badge ${escHtml(ev.classification)}">${escHtml(statusBadgeLabel(ev))}</span>
              <span class="apim-speed-badge ${escHtml(ev.speedClass)}">${formatDuration(ev.durationMs)} · ${speedLabel(ev.speedClass)}</span>
              ${ev.isLargePayload ? `<span class="apim-tag is-warn">Large payload (${formatPayloadSize(ev.responseSizeBytes)})</span>` : ""}
            </div>
          </div>
          <button type="button" class="btn btn-quiet btn-icon-sm" onclick="ApiMonitor.closeDetail()" title="Close panel" aria-label="Close request details">✕</button>
        </div>

        <div class="apim-copy-bar">
          <button type="button" class="btn btn-sm btn-primary" onclick="ApiMonitor.copyAction('ai')">Copy AI Context</button>
          <button type="button" class="btn btn-sm" onclick="ApiMonitor.copyAction('error')">Copy Error Details</button>
          <button type="button" class="btn btn-sm" onclick="ApiMonitor.copyAction('id')">Copy Request ID</button>
          <button type="button" class="btn btn-sm" onclick="ApiMonitor.copyAction('logs')">Copy Related Logs</button>
          <button type="button" class="btn btn-sm" onclick="ApiMonitor.copyAction('frontend')">Copy Frontend Trace</button>
        </div>

        <section class="apim-section">
          <h4>Overview</h4>
          <div class="apim-kv-grid">
            <div><div class="apim-kv-label">Service</div><div class="apim-kv-val">${escHtml(ev.serviceName || ev.serviceId)}</div></div>
            <div><div class="apim-kv-label">Request ID</div><div class="apim-kv-val">${escHtml(ev.requestId)}</div></div>
            <div><div class="apim-kv-label">Timestamp</div><div class="apim-kv-val">${escHtml(formatTime(ev.startTimeMs))}</div></div>
            <div><div class="apim-kv-label">Client IP</div><div class="apim-kv-val">${escHtml(ev.clientIp || "Unknown")}</div></div>
            <div><div class="apim-kv-label">Endpoint pattern</div><div class="apim-kv-val">${escHtml(ev.normalizedEndpoint || ev.path)}</div></div>
            <div><div class="apim-kv-label">Classification</div><div class="apim-kv-val">${escHtml(ev.classification)}</div></div>
          </div>
          ${ev.errorMessage ? `<div style="margin-top:8px; color:var(--color-bad); font-size:var(--text-xs);"><strong>Error:</strong> ${escHtml(ev.errorMessage)}</div>` : ""}
        </section>

        <section class="apim-section">
          <h4>Frontend Trace (Angular)</h4>
          ${ft ? `
            <div class="apim-kv-grid">
              <div><div class="apim-kv-label">Component</div><div class="apim-kv-val">${escHtml(ft.component || "Unknown")}</div></div>
              <div><div class="apim-kv-label">Angular Service</div><div class="apim-kv-val">${escHtml(ft.service || "Unknown")}</div></div>
              <div><div class="apim-kv-label">Function</div><div class="apim-kv-val">${escHtml(ft.functionName || "Unknown")}</div></div>
              <div><div class="apim-kv-label">Source File</div><div class="apim-kv-val">${escHtml(ft.sourceFile || ft.generatedFile || "Unknown")}</div></div>
              <div><div class="apim-kv-label">Line : Col</div><div class="apim-kv-val">${ft.line ?? ft.generatedLine ?? "Unknown"}${ft.column != null ? `:${ft.column}` : ""}</div></div>
              <div><div class="apim-kv-label">Attribution</div><div class="apim-kv-val">${escHtml(ft.attributionMode || "unknown")}</div></div>
            </div>
            ${ft.stack ? `<details style="margin-top:6px;"><summary style="cursor:pointer; font-size:11px; color:var(--color-muted);">Frontend stack trace</summary><pre class="apim-pre">${escHtml(ft.stack)}</pre></details>` : ""}
          ` : `<div style="font-size:var(--text-xs); color:var(--color-muted);">Unknown / Not captured (no Angular observer metadata attached to this request).</div>`}
        </section>

        <section class="apim-section">
          <h4>Response & Timing Breakdown</h4>
          <div class="apim-kv-grid">
            <div><div class="apim-kv-label">Total Duration</div><div class="apim-kv-val">${formatDuration(ev.durationMs)}</div></div>
            <div><div class="apim-kv-label">Server TTFB</div><div class="apim-kv-val">${formatDuration(ev.ttfbMs)}</div></div>
            <div><div class="apim-kv-label">Response Write</div><div class="apim-kv-val">${formatDuration(ev.transferMs)}</div></div>
            <div><div class="apim-kv-label">Response Size</div><div class="apim-kv-val">${formatPayloadSize(ev.responseSizeBytes)}</div></div>
            <div><div class="apim-kv-label">Throughput</div><div class="apim-kv-val">${ev.throughputBytesPerSec ? `${formatPayloadSize(ev.throughputBytesPerSec)}/s` : "Not measurable"}</div></div>
            <div><div class="apim-kv-label">Content-Type</div><div class="apim-kv-val">${escHtml(ev.responseContentType || "Not set")}</div></div>
          </div>
          ${ev.errorSnippet ? `<details open style="margin-top:6px;"><summary style="cursor:pointer; font-size:11px; color:var(--color-bad);">Error Response Snippet (redacted)</summary><pre class="apim-pre">${escHtml(JSON.stringify(ev.errorSnippet, null, 2))}</pre></details>` : ""}
          <details style="margin-top:6px;">
            <summary style="cursor:pointer; font-size:11px; color:var(--color-muted);">Response headers</summary>
            <pre class="apim-pre">${escHtml(JSON.stringify(ev.responseHeaders || {}, null, 2))}</pre>
          </details>
        </section>

        <section class="apim-section">
          <h4>Request</h4>
          <div class="apim-kv-grid">
            <div><div class="apim-kv-label">Content-Type</div><div class="apim-kv-val">${escHtml(ev.requestContentType || "None")}</div></div>
            <div><div class="apim-kv-label">Request Size</div><div class="apim-kv-val">${ev.requestSizeBytes !== null ? formatPayloadSize(ev.requestSizeBytes) : "Not specified"}</div></div>
          </div>
          ${Object.keys(ev.queryParams || {}).length > 0 ? `<div style="margin-top:6px; font-size:11px; color:var(--color-muted);">Query params (redacted)</div><pre class="apim-pre">${escHtml(JSON.stringify(ev.queryParams, null, 2))}</pre>` : ""}
          <details style="margin-top:6px;">
            <summary style="cursor:pointer; font-size:11px; color:var(--color-muted);">Request headers (redacted)</summary>
            <pre class="apim-pre">${escHtml(JSON.stringify(ev.requestHeaders || {}, null, 2))}</pre>
          </details>
        </section>

        <section class="apim-section">
          <h4>Backend Trace & Performance Investigation</h4>
          <div class="apim-kv-grid">
            <div><div class="apim-kv-label">Route</div><div class="apim-kv-val">${escHtml(bt?.route || "Not instrumented")}</div></div>
            <div><div class="apim-kv-label">Controller</div><div class="apim-kv-val">${escHtml(bt?.controller || "Not instrumented")}</div></div>
            <div><div class="apim-kv-label">Endpoint Calls</div><div class="apim-kv-val">${lat ? lat.endpointFrequency : 1}</div></div>
            <div><div class="apim-kv-label">Endpoint Avg / P95</div><div class="apim-kv-val">${lat && lat.avgMs !== null ? `${formatDuration(lat.avgMs)} / ${formatDuration(lat.p95Ms)}` : "—"}</div></div>
          </div>
          ${bt?.stack ? `<pre class="apim-pre">${escHtml(bt.stack)}</pre>` : ""}
          ${lat?.recommendations?.length ? `
            <ul class="apim-rec-list">
              ${lat.recommendations.map(r => `<li>${escHtml(r)}</li>`).join("")}
            </ul>` : ""}
          ${lat?.similarSlow?.length ? `
            <div style="margin-top:6px; font-size:11px; color:var(--color-muted);">Similar slow requests:
              ${lat.similarSlow.map(s => `<button type="button" class="btn btn-sm" style="margin:2px;" onclick="ApiMonitor.selectEvent('${escHtml(s.id)}')">${escHtml(String(s.statusCode ?? ""))} · ${formatDuration(s.durationMs)}</button>`).join("")}
            </div>` : ""}
        </section>

        <section class="apim-section">
          <h4>Related Console Logs (${logs.length})</h4>
          ${logs.length === 0
            ? `<div style="font-size:var(--text-xs); color:var(--color-muted);">No console logs correlated within the configured window.</div>`
            : `<div class="apim-log-list">${logs.map(l => `
                <div class="apim-log-item ${l.matchType === "request-id" ? "is-exact" : ""}">
                  <span class="apim-log-badge">${l.matchType === "request-id" ? "Exact ID" : "Approx time"}</span>
                  <span>${escHtml(l.clean)}</span>
                </div>`).join("")}</div>`
          }
        </section>
      </aside>`;
  }

  function renderApiMonitorTab() {
    const container = byId("apiMonitorContent");
    if (!container) return;

    const activeSvc = (typeof services !== "undefined") ? services.find(s => s.id === activeServiceId) : null;
    const isOutdated = apiState.backendOutdated || (activeSvc && activeSvc.apiMonitor === undefined);
    if (isOutdated) {
      container.innerHTML = `
        <div class="apim-root">
          <div class="apim-notice">
            <span><strong>Manager restart required:</strong> The currently running <code class="measured">server.js</code> process was started before API Monitor was added, so <code class="measured">/api/services/*/api-monitor</code> endpoints are returning <strong>404 Not found</strong>. Stop the manager terminal (Ctrl+C) and run <code class="measured">node server.js</code> (or <code class="measured">start-manager.bat</code>), then reload this page.</span>
          </div>
          <div class="empty-state">
            <h3>API Monitor backend not loaded yet</h3>
            <p>Restart <code class="measured">node server.js</code> on <code class="measured">127.0.0.1:4173</code> to enable HTTP request capture and toggle <strong>Monitor APIs</strong>.</p>
            <button type="button" class="btn btn-sm" onclick="ApiMonitor.refresh()">Retry connection</button>
          </div>
        </div>`;
      return;
    }

    const active = activeSvc;
    if (!active) {
      container.innerHTML = `<div class="empty-state"><h3>No service selected</h3><p>Select a service from the sidebar to monitor its API requests.</p></div>`;
      return;
    }

    const cfg = apiState.config || active.apiMonitor || {
      enabled: false,
      retentionLimit: 1000,
      captureErrorBody: false,
      logWindowMs: 5000,
      thresholds: { normalMaxMs: 300, moderateMaxMs: 1000, slowMaxMs: 3000, largePayloadBytes: 512 * 1024 }
    };
    const isEnabled = Boolean(cfg.enabled);
    const isRunning = active.status === "running";
    const stats = apiState.stats || {
      total: 0, successful: 0, failed: 0, slow: 0,
      avgDurationMs: null, maxDurationMs: null, p50Ms: null, p95Ms: null, p99Ms: null,
      requestsPerMinute: null, failureRatePct: null, largestResponseBytes: null
    };
    const statusCls = apiState.status === "active"
      ? "is-active"
      : apiState.status === "restart-required"
      ? "is-restart-required"
      : apiState.status === "waiting"
      ? "is-waiting"
      : apiState.status === "unsupported"
      ? "is-unsupported"
      : "";
    const statusLabel = {
      disabled: "Monitoring disabled",
      stopped: "Service stopped",
      "restart-required": "Restart required",
      waiting: "Waiting for HTTP traffic",
      active: `Active${apiState.runtime?.nodeVersion ? ` (${apiState.runtime.nodeVersion})` : ""}`,
      unsupported: "Unsupported / Error"
    }[apiState.status] || apiState.status;

    const f = apiState.filters;
    const events = apiState.events || [];
    const dups = apiState.duplicates || [];
    const totalRetained = stats.total || 0;
    const allServices = (typeof services !== "undefined" && Array.isArray(services)) ? services : [];
    const hasDisabledBackends = allServices.some(s =>
      !s.apiMonitor?.enabled &&
      !/\b(?:nx\s+serve|ng\s+serve|vite|webpack-dev-server)\b/i.test(s.command || "") &&
      !/\bui\b/i.test(s.name || "")
    );
    const hasActiveNarrowFilter = f.status !== "all" || f.speed !== "all" || f.largeOnly || f.method !== "ALL" || Boolean(f.q);

    const viewLabelMap = {
      total: "All Requests",
      success: "Successful (2xx)",
      failed: "Failed Requests",
      slow: "Slow Requests",
      avg: "Avg Response (Slowest First)",
      max: "Max Response (Slowest First)"
    };
    let activeViewLabel = viewLabelMap[apiState.activeCard] || "Filtered Requests";
    if (!apiState.activeCard) {
      if (f.status === "success") activeViewLabel = "Successful (2xx)";
      else if (f.status === "failed") activeViewLabel = "Failed Requests";
      else if (f.status === "client-error") activeViewLabel = "Client Errors (4xx)";
      else if (f.status === "server-error") activeViewLabel = "Server Errors (5xx)";
      else if (f.status === "aborted") activeViewLabel = "Aborted Requests";
      else if (f.status === "network-error") activeViewLabel = "Network Failures";
      else if (f.speed === "slow-plus") activeViewLabel = "Slow Requests";
      else if (f.speed === "critical") activeViewLabel = "Critical Latency";
      else if (f.speed === "moderate-plus") activeViewLabel = "Moderate+ Latency";
      else if (f.largeOnly) activeViewLabel = "Large Payloads";
      else activeViewLabel = "All Requests";
    }
    const selectedEv = apiState.selectedDetail?.event?.id === apiState.selectedEventId
      ? apiState.selectedDetail.event
      : events.find(e => e.id === apiState.selectedEventId);

    // Preserve search input cursor if focused
    const focusedId = document.activeElement?.id;
    const selStart = focusedId === "apimSearchInput" ? document.activeElement.selectionStart : null;
    const selEnd = focusedId === "apimSearchInput" ? document.activeElement.selectionEnd : null;

    container.innerHTML = `
      <div class="apim-root">
        <div class="apim-bar">
          <div class="apim-bar-left">
            <button type="button" class="switch-wrap" role="switch" aria-checked="${isEnabled}" onclick="ApiMonitor.toggleEnabled(${!isEnabled})" title="Opt-in HTTP instrumentation for this service">
              <span class="switch ${isEnabled ? "on" : ""}" aria-hidden="true"></span>
              <span>Monitor APIs</span>
            </button>
            <span class="apim-status-pill ${statusCls}" title="${escHtml(apiState.statusReason || "")}">
              <span class="dot" aria-hidden="true"></span>
              <span>${escHtml(statusLabel)}</span>
            </span>
            <select class="apim-select" aria-label="Monitoring window" onchange="ApiMonitor.setFilter('window', this.value)">
              <option value="60000" ${f.window === "60000" ? "selected" : ""}>Last 1 min</option>
              <option value="300000" ${f.window === "300000" ? "selected" : ""}>Last 5 min</option>
              <option value="900000" ${f.window === "900000" ? "selected" : ""}>Last 15 min</option>
              <option value="all" ${f.window === "all" ? "selected" : ""}>All retained (${totalRetained})</option>
            </select>
          </div>
          <div class="apim-bar-right">
            ${hasDisabledBackends ? `<button type="button" class="btn btn-sm" onclick="ApiMonitor.enableAllBackends()" title="Enable API Monitor on all backend Node services and disable on UI dev servers">Enable all backends</button>` : ""}
            <button type="button" class="btn btn-sm ${apiState.paused ? "btn-primary" : ""}" onclick="ApiMonitor.togglePause()">
              ${apiState.paused ? "Resume updates" : "Pause updates"}
            </button>
            <button type="button" class="btn btn-sm ${apiState.showSettings ? "is-active" : ""}" onclick="ApiMonitor.toggleSettings()">
              Thresholds
            </button>
            <button type="button" class="btn btn-sm" onclick="ApiMonitor.refresh()">Refresh</button>
            <button type="button" class="btn btn-sm btn-danger" onclick="ApiMonitor.clearHistory()">Clear API History</button>
          </div>
        </div>

        ${allServices.length > 1 ? `
          <div class="apim-fleet-strip" aria-label="API Monitor fleet status">
            <span class="apim-fleet-label">Services:</span>
            ${allServices.map(s => {
              const isCur = s.id === active.id;
              const isOn = Boolean(s.apiMonitor?.enabled);
              const errCnt = s.apiFailedCount || 0;
              const evCnt = s.apiEventCount || 0;
              const cls = [
                "apim-fleet-chip",
                isCur ? "is-current" : "",
                errCnt > 0 ? "has-err" : "",
                !isOn ? "is-off" : ""
              ].filter(Boolean).join(" ");
              const detail = !isOn ? "off" : (errCnt > 0 ? `${evCnt} (${errCnt} err)` : String(evCnt));
              return `<button type="button" class="${cls}" onclick="selectService('${escHtml(s.id)}')" title="${escHtml(s.name)} — ${escHtml(s.apiMonitorStatus || (isOn ? "waiting" : "disabled"))}"><span>${escHtml(s.name)}</span><span class="cnt">${escHtml(detail)}</span></button>`;
            }).join("")}
          </div>
        ` : ""}

        ${isEnabled && /\b(?:nx\s+serve|ng\s+serve|vite)\b/i.test(active.command || "") ? `
          <div class="apim-notice is-info">
            <span><strong>Frontend dev server:</strong> Monitoring <code class="measured">${escHtml(active.command)}</code> captures Vite/Angular static chunks (<code class="measured">/@fs/</code>, <code class="measured">.woff2</code>, <code class="measured">/favicon.ico</code>) which always show <strong>Unknown / Direct</strong>. Disable Monitor APIs here and enable it on your Node backend services instead; to capture Angular component origins, wire <code class="measured">examples/angular-integration/</code> into <code class="measured">app.config.ts</code>.</span>
            <button type="button" class="btn btn-sm" onclick="ApiMonitor.toggleEnabled(false)">Disable on UI server</button>
          </div>
        ` : ""}

        ${isEnabled && isRunning && apiState.status === "restart-required" ? `
          <div class="apim-notice">
            <span><strong>Restart required:</strong> ${escHtml(apiState.statusReason || "API Monitor was enabled while this service was already running. Restart it to attach HTTP capture.")}</span>
            <button type="button" class="btn btn-sm btn-primary" onclick="activeAction('restart')">Restart service</button>
          </div>
        ` : ""}

        ${isEnabled && isRunning && apiState.status === "waiting" ? `
          <div class="apim-notice is-info">
            <span>${escHtml(apiState.statusReason || "Preload active; waiting for incoming HTTP requests.")}</span>
            <button type="button" class="btn btn-sm" onclick="activeAction('restart')">Restart service</button>
          </div>
        ` : ""}

        ${!isEnabled ? `
          <div class="apim-notice">
            <span>API monitoring is opt-in per service. Enable <strong>Monitor APIs</strong> above (and start/restart the service) to capture incoming HTTP requests for <strong>${escHtml(active.name)}</strong>.</span>
            <button type="button" class="btn btn-sm btn-primary" onclick="ApiMonitor.toggleEnabled(true)">Enable for ${escHtml(active.name)}</button>
          </div>
        ` : ""}

        ${apiState.showSettings ? `
          <form class="apim-settings-panel" onsubmit="ApiMonitor.saveSettings(event)">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
              <strong style="font-size:var(--text-sm);">API Monitor Thresholds & Retention</strong>
              <div style="display:flex; gap:6px;">
                <button type="button" class="btn btn-sm" onclick="ApiMonitor.toggleSettings()">Cancel</button>
                <button type="submit" class="btn btn-sm btn-primary">Save settings</button>
              </div>
            </div>
            <div class="apim-settings-grid">
              <div class="apim-field">
                <label for="apimSetNormal">Normal max (ms)</label>
                <input id="apimSetNormal" type="number" min="10" max="60000" value="${cfg.thresholds.normalMaxMs}">
              </div>
              <div class="apim-field">
                <label for="apimSetModerate">Moderate max (ms)</label>
                <input id="apimSetModerate" type="number" min="20" max="120000" value="${cfg.thresholds.moderateMaxMs}">
              </div>
              <div class="apim-field">
                <label for="apimSetSlow">Slow max / Critical at (ms)</label>
                <input id="apimSetSlow" type="number" min="50" max="300000" value="${cfg.thresholds.slowMaxMs}">
              </div>
              <div class="apim-field">
                <label for="apimSetLargeKb">Large payload warning (KB)</label>
                <input id="apimSetLargeKb" type="number" min="1" max="51200" value="${Math.round(cfg.thresholds.largePayloadBytes / 1024)}">
              </div>
              <div class="apim-field">
                <label for="apimSetRetention">Max retained requests</label>
                <input id="apimSetRetention" type="number" min="50" max="5000" value="${cfg.retentionLimit}">
              </div>
              <div class="apim-field">
                <label for="apimSetLogWin">Log correlation window (sec)</label>
                <input id="apimSetLogWin" type="number" min="1" max="60" value="${Math.round((cfg.logWindowMs || 5000) / 1000)}">
              </div>
            </div>
            <label style="display:inline-flex; align-items:center; gap:8px; margin-top:10px; font-size:var(--text-xs); cursor:pointer;">
              <input id="apimSetErrorBody" type="checkbox" ${cfg.captureErrorBody ? "checked" : ""}>
              <span>Capture redacted JSON error snippets on 4xx/5xx responses (opt-in, max 2 KB; requires service restart)</span>
            </label>
          </form>
        ` : ""}

        <div class="apim-stats-grid" role="group" aria-label="API summary filters">
          <button type="button" class="apim-stat-card ${apiState.activeCard === "total" ? "is-active" : ""}" onclick="ApiMonitor.selectStatCard('total')" title="Show all requests">
            <div class="apim-stat-label">Total requests</div>
            <div class="apim-stat-val">${stats.total}</div>
            <div class="apim-stat-hint">Click to view all</div>
          </button>
          <button type="button" class="apim-stat-card ${apiState.activeCard === "success" ? "is-active" : ""}" onclick="ApiMonitor.selectStatCard('success')" title="Filter to 2xx successful requests">
            <div class="apim-stat-label">Successful (2xx)</div>
            <div class="apim-stat-val ok">${stats.successful}</div>
            <div class="apim-stat-hint">Filter 2xx</div>
          </button>
          <button type="button" class="apim-stat-card ${apiState.activeCard === "failed" ? "is-active" : ""}" onclick="ApiMonitor.selectStatCard('failed')" title="Filter to failed requests (4xx, 5xx, aborted, network)">
            <div class="apim-stat-label">Failed</div>
            <div class="apim-stat-val ${stats.failed > 0 ? "bad" : ""}">${stats.failed}</div>
            <div class="apim-stat-hint">Filter errors</div>
          </button>
          <button type="button" class="apim-stat-card ${apiState.activeCard === "slow" ? "is-active" : ""}" onclick="ApiMonitor.selectStatCard('slow')" title="Filter to slow & critical requests">
            <div class="apim-stat-label">Slow requests</div>
            <div class="apim-stat-val ${stats.slow > 0 ? "warn" : ""}">${stats.slow}</div>
            <div class="apim-stat-hint">&ge;${cfg.thresholds.moderateMaxMs}ms</div>
          </button>
          <button type="button" class="apim-stat-card ${apiState.activeCard === "avg" ? "is-active" : ""}" onclick="ApiMonitor.selectStatCard('avg')" title="Sort requests slowest-first to inspect average latency drivers">
            <div class="apim-stat-label">Avg response</div>
            <div class="apim-stat-val cool">${formatDuration(stats.avgDurationMs)}</div>
            <div class="apim-stat-hint">Sort slowest</div>
          </button>
          <button type="button" class="apim-stat-card ${apiState.activeCard === "max" ? "is-active" : ""}" onclick="ApiMonitor.selectStatCard('max')" title="Sort slowest-first and inspect max latency request">
            <div class="apim-stat-label">Max response</div>
            <div class="apim-stat-val">${formatDuration(stats.maxDurationMs)}</div>
            <div class="apim-stat-hint">Inspect slowest</div>
          </button>
        </div>

        <nav class="apim-breadcrumbs" aria-label="API Monitor breadcrumb">
          <button type="button" class="apim-crumb-btn" onclick="switchTab('logs')">${escHtml(active.name)}</button>
          <span class="apim-crumb-sep" aria-hidden="true">/</span>
          <button type="button" class="apim-crumb-btn" onclick="ApiMonitor.resetFilters()">API Monitor</button>
          <span class="apim-crumb-sep" aria-hidden="true">/</span>
          ${selectedEv ? `
            <button type="button" class="apim-crumb-btn" onclick="ApiMonitor.closeDetail()">${escHtml(activeViewLabel)} (${events.length})</button>
            <span class="apim-crumb-sep" aria-hidden="true">/</span>
            <span class="apim-crumb-current measured">${escHtml(selectedEv.method)} ${escHtml(selectedEv.path || selectedEv.url)}</span>
          ` : `
            <span class="apim-crumb-current">${escHtml(activeViewLabel)} (${events.length}${events.length !== totalRetained ? ` of ${totalRetained}` : ""})</span>
          `}
          ${hasActiveNarrowFilter ? `
            <button type="button" class="apim-crumb-chip" onclick="ApiMonitor.resetFilters()" title="Reset active filters">Reset filters ✕</button>
          ` : ""}
        </nav>

        <div class="apim-adv-strip">
          <span>P50: <strong>${formatDuration(stats.p50Ms)}</strong></span>
          <span>P95: <strong>${formatDuration(stats.p95Ms)}</strong></span>
          <span>P99: <strong>${formatDuration(stats.p99Ms)}</strong></span>
          <span>Rate: <strong>${stats.requestsPerMinute !== null ? `${stats.requestsPerMinute} req/min` : "—"}</strong></span>
          <span>Failure %: <strong>${stats.failureRatePct !== null ? `${stats.failureRatePct}%` : "—"}</strong></span>
          <span>Largest: <strong>${formatPayloadSize(stats.largestResponseBytes)}</strong></span>
        </div>

        ${dups.length > 0 ? `
          <div class="apim-dup-card">
            <div class="apim-dup-head" onclick="ApiMonitor.toggleDuplicates()">
              <span>Diagnostic Warning: ${dups.length} repeated / duplicate API call pattern(s) detected in window</span>
              <span>${apiState.showDuplicates ? "Hide" : "Show"}</span>
            </div>
            ${apiState.showDuplicates ? `
              <div class="apim-dup-list">
                ${dups.slice(0, 6).map(d => `
                  <div class="apim-dup-item">
                    <div class="apim-dup-endpoint"><strong>${escHtml(d.method)}</strong> ${escHtml(d.endpoint)} · <strong>${d.totalCalls} calls</strong></div>
                    <div class="apim-dup-breakdown">${Object.entries(d.byComponent).map(([comp, cnt]) => `${escHtml(comp)}: ${cnt}`).join(" | ")}</div>
                    <div class="apim-dup-reasons">${escHtml(d.possibleReasons[0] || "")}</div>
                  </div>
                `).join("")}
              </div>
            ` : ""}
          </div>
        ` : ""}

        <div class="apim-filters">
          <div class="apim-filter-group">
            <input id="apimSearchInput" class="apim-input" type="text" placeholder="Search URL, request ID, component, error..." value="${escHtml(f.q)}" oninput="ApiMonitor.setFilter('q', this.value)" autocomplete="off">
            <select class="apim-select" aria-label="Filter by status" onchange="ApiMonitor.setFilter('status', this.value)">
              <option value="all" ${f.status === "all" ? "selected" : ""}>All statuses</option>
              <option value="success" ${f.status === "success" ? "selected" : ""}>Successful (2xx)</option>
              <option value="redirect" ${f.status === "redirect" ? "selected" : ""}>Redirect (3xx)</option>
              <option value="failed" ${f.status === "failed" ? "selected" : ""}>Failed (All errors & aborted)</option>
              <option value="client-error" ${f.status === "client-error" ? "selected" : ""}>Client errors (4xx)</option>
              <option value="server-error" ${f.status === "server-error" ? "selected" : ""}>Server errors (5xx)</option>
              <option value="aborted" ${f.status === "aborted" ? "selected" : ""}>Aborted</option>
              <option value="network-error" ${f.status === "network-error" ? "selected" : ""}>Network failures</option>
            </select>
            <select class="apim-select" aria-label="Filter by latency" onchange="ApiMonitor.setFilter('speed', this.value)">
              <option value="all" ${f.speed === "all" ? "selected" : ""}>All speeds</option>
              <option value="moderate-plus" ${f.speed === "moderate-plus" ? "selected" : ""}>Moderate+ (&ge;${cfg.thresholds.normalMaxMs}ms)</option>
              <option value="slow-plus" ${f.speed === "slow-plus" ? "selected" : ""}>Slow & Critical (&ge;${cfg.thresholds.moderateMaxMs}ms)</option>
              <option value="critical" ${f.speed === "critical" ? "selected" : ""}>Critical (&ge;${cfg.thresholds.slowMaxMs}ms)</option>
            </select>
            <select class="apim-select" aria-label="Filter by HTTP method" onchange="ApiMonitor.setFilter('method', this.value)">
              ${["ALL", "GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"].map(m =>
                `<option value="${m}" ${f.method === m ? "selected" : ""}>${m === "ALL" ? "All methods" : m}</option>`
              ).join("")}
            </select>
            <label style="display:inline-flex; align-items:center; gap:5px; font-size:var(--text-xs); cursor:pointer;">
              <input type="checkbox" ${f.largeOnly ? "checked" : ""} onchange="ApiMonitor.setFilter('largeOnly', this.checked)">
              <span>Large payloads</span>
            </label>
          </div>
          <div class="apim-filter-group">
            <select class="apim-select" aria-label="Sort requests" onchange="ApiMonitor.setFilter('sort', this.value)">
              <option value="newest" ${f.sort === "newest" ? "selected" : ""}>Sort: Newest</option>
              <option value="slowest" ${f.sort === "slowest" ? "selected" : ""}>Sort: Slowest</option>
              <option value="largest" ${f.sort === "largest" ? "selected" : ""}>Sort: Largest</option>
              <option value="status" ${f.sort === "status" ? "selected" : ""}>Sort: Status</option>
            </select>
          </div>
        </div>

        <div class="apim-workspace ${apiState.selectedEventId ? "has-detail" : ""}">
          <div class="apim-table-card">
            ${events.length === 0 ? (totalRetained > 0 && hasActiveNarrowFilter ? `
              <div class="empty-state">
                <h3>No requests match your current filter</h3>
                <p><strong>${totalRetained}</strong> API request(s) were captured for <strong>${escHtml(active.name)}</strong>, but none match the active filter (${escHtml(activeViewLabel)}${f.largeOnly ? " · Large payloads" : ""}).</p>
                <button type="button" class="btn btn-sm btn-primary" onclick="ApiMonitor.resetFilters()">Show all ${totalRetained} requests</button>
              </div>
            ` : `
              <div class="empty-state">
                <h3>No API requests captured yet</h3>
                <p>${isEnabled
                  ? (apiState.status === "restart-required"
                    ? `Click <strong>Restart service</strong> above so <strong>${escHtml(active.name)}</strong> starts with API Monitor instrumentation.`
                    : `Send an HTTP request to <strong>${escHtml(active.name)}</strong> while it is running to inspect status, latency, frontend origin, and AI debugging context.`)
                  : `Enable <strong>Monitor APIs</strong> above and start or restart <strong>${escHtml(active.name)}</strong> to capture requests.`}</p>
              </div>
            `) : `
              <div class="apim-table-scroll">
                <table class="apim-table">
                  <thead>
                    <tr>
                      <th>Method</th>
                      <th>Endpoint</th>
                      <th>Status</th>
                      <th>Duration</th>
                      <th>Size</th>
                      <th>Frontend Origin</th>
                      <th>Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${events.map(ev => {
                      const isSel = ev.id === apiState.selectedEventId;
                      const rowCls = [
                        "apim-row",
                        isSel ? "is-selected" : "",
                        ev.isFailed ? "is-failed" : "",
                        ev.isSlow ? "is-slow" : ""
                      ].filter(Boolean).join(" ");
                      const originComp = ev.frontendTrace?.component || "Unknown";
                      const originSvc = ev.frontendTrace?.service && ev.frontendTrace.service !== "Unknown"
                        ? ev.frontendTrace.service
                        : (ev.frontendTrace ? "Frontend" : "Direct / Non-Angular");
                      return `
                        <tr class="${rowCls}" onclick="ApiMonitor.selectEvent('${escHtml(ev.id)}')">
                          <td><span class="apim-method ${escHtml(ev.method)}">${escHtml(ev.method)}</span></td>
                          <td class="apim-url-cell">
                            <div class="apim-url-main" title="${escHtml(ev.url)}">${escHtml(ev.url)}</div>
                            ${ev.errorMessage ? `<div class="apim-url-sub" title="${escHtml(ev.errorMessage)}">${escHtml(ev.errorMessage)}</div>` : ""}
                          </td>
                          <td><span class="apim-status-badge ${escHtml(ev.classification)}">${escHtml(statusBadgeLabel(ev))}</span></td>
                          <td>
                            <span class="apim-speed-badge ${escHtml(ev.speedClass)}">${formatDuration(ev.durationMs)}</span>
                            ${ev.isSlow ? `<span class="apim-tag is-warn">${speedLabel(ev.speedClass)}</span>` : ""}
                          </td>
                          <td class="measured">
                            ${formatPayloadSize(ev.responseSizeBytes)}
                            ${ev.isLargePayload ? `<span class="apim-tag is-warn">Large</span>` : ""}
                          </td>
                          <td>
                            <div class="apim-origin-main">${escHtml(originComp)}</div>
                            <div class="apim-origin-sub">${escHtml(originSvc)}</div>
                          </td>
                          <td class="measured">${escHtml(formatTime(ev.startTimeMs))}</td>
                        </tr>`;
                    }).join("")}
                  </tbody>
                </table>
              </div>
            `}
          </div>
          ${renderDetailPanel()}
        </div>
      </div>
    `;

    if (focusedId === "apimSearchInput") {
      const inp = byId("apimSearchInput");
      if (inp) {
        inp.focus();
        if (selStart !== null && selEnd !== null) {
          try { inp.setSelectionRange(selStart, selEnd); } catch {}
        }
      }
    }
  }

  window.ApiMonitor = {
    onServiceSelected(serviceId) {
      if (apiState.serviceId !== serviceId) {
        apiState.serviceId = serviceId;
        apiState.selectedEventId = null;
        apiState.selectedDetail = null;
        apiState.activeCard = "total";
        apiState.filters = {
          window: apiState.filters.window || "all",
          status: "all",
          speed: "all",
          largeOnly: false,
          method: "ALL",
          q: "",
          sort: "newest"
        };
      }
      if (typeof currentTab !== "undefined" && currentTab === "api-monitor") {
        fetchApiMonitorData(serviceId);
      } else {
        updateTabBadge();
      }
    },
    onTabActivated() {
      if (typeof activeServiceId !== "undefined" && activeServiceId) {
        fetchApiMonitorData(activeServiceId);
      } else {
        renderApiMonitorTab();
      }
    },
    handleSseEvent,
    render: renderApiMonitorTab,
    refresh() {
      if (typeof activeServiceId !== "undefined" && activeServiceId) {
        fetchApiMonitorData(activeServiceId);
      }
    },
    toggleEnabled: toggleMonitoringEnabled,
    async enableAllBackends() {
      try {
        const res = await api("/api/api-monitor/enable-backends", "POST");
        const needsRestart = (res.updated || []).filter(u => u.restartRequired).map(u => u.name);
        if (typeof toast === "function") {
          toast(
            needsRestart.length > 0
              ? `Enabled all backend services. Restart needed for: ${needsRestart.join(", ")}`
              : "API Monitor enabled for all backend Node services.",
            "success"
          );
        }
        if (typeof refreshServices === "function") await refreshServices();
        if (typeof activeServiceId !== "undefined" && activeServiceId) {
          await fetchApiMonitorData(activeServiceId);
        }
      } catch (err) {
        if (typeof toast === "function") toast(err.message || "Failed to enable backends", "error");
      }
    },
    togglePause() {
      apiState.paused = !apiState.paused;
      renderApiMonitorTab();
      if (!apiState.paused && typeof activeServiceId !== "undefined" && activeServiceId) {
        fetchApiMonitorData(activeServiceId);
      }
    },
    toggleSettings() {
      apiState.showSettings = !apiState.showSettings;
      renderApiMonitorTab();
    },
    toggleDuplicates() {
      apiState.showDuplicates = !apiState.showDuplicates;
      renderApiMonitorTab();
    },
    saveSettings: saveThresholdSettings,
    clearHistory: clearApiHistory,
    setFilter(key, val) {
      apiState.filters[key] = val;
      apiState.activeCard = null;
      if (typeof activeServiceId !== "undefined" && activeServiceId) {
        fetchApiMonitorData(activeServiceId);
      }
    },
    resetFilters() {
      apiState.activeCard = "total";
      apiState.selectedEventId = null;
      apiState.selectedDetail = null;
      apiState.filters = {
        window: apiState.filters.window || "all",
        status: "all",
        speed: "all",
        largeOnly: false,
        method: "ALL",
        q: "",
        sort: "newest"
      };
      if (typeof activeServiceId !== "undefined" && activeServiceId) {
        fetchApiMonitorData(activeServiceId);
      }
    },
    async selectStatCard(card) {
      apiState.activeCard = card;
      apiState.filters.largeOnly = false;
      apiState.filters.method = "ALL";
      apiState.filters.q = "";
      if (card === "total") {
        apiState.filters.status = "all";
        apiState.filters.speed = "all";
        apiState.filters.sort = "newest";
      } else if (card === "success") {
        apiState.filters.status = "success";
        apiState.filters.speed = "all";
        apiState.filters.sort = "newest";
      } else if (card === "failed") {
        apiState.filters.status = "failed";
        apiState.filters.speed = "all";
        apiState.filters.sort = "newest";
      } else if (card === "slow") {
        apiState.filters.status = "all";
        apiState.filters.speed = "slow-plus";
        apiState.filters.sort = "slowest";
      } else if (card === "avg" || card === "max") {
        apiState.filters.status = "all";
        apiState.filters.speed = "all";
        apiState.filters.sort = "slowest";
      }
      apiState.selectedEventId = null;
      apiState.selectedDetail = null;
      if (typeof activeServiceId !== "undefined" && activeServiceId) {
        await fetchApiMonitorData(activeServiceId);
        if (card === "max" && apiState.events.length > 0) {
          selectApiEvent(apiState.events[0].id);
        }
      }
    },
    selectEvent: selectApiEvent,
    closeDetail: closeApiDetail,
    copyAction(kind) {
      const d = apiState.selectedDetail;
      if (!d || !d.event) return;
      if (kind === "ai") return copyText(d.aiContext || "", "AI debugging context");
      if (kind === "error") return copyText(buildErrorDetailsText(d), "Error details");
      if (kind === "id") return copyText(d.event.requestId || "", "Request ID");
      if (kind === "logs") return copyText(buildRelatedLogsText(d), "Related logs");
      if (kind === "frontend") return copyText(buildFrontendTraceText(d), "Frontend trace");
    }
  };
})();
