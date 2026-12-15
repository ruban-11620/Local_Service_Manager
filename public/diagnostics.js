/* Built-in Non-AI Diagnostic Engine Dashboard Controller */
(function () {
  "use strict";

  const diagState = {
    enabled: true,
    summary: { total: 0, critical: 0, high: 0, medium: 0, low: 0, active: 0, resolved: 0 },
    issues: [],
    settings: null,
    selectedIssueId: null,
    selectedDetail: null,
    activeCard: "active",
    filters: {
      serviceId: "active-service", // "active-service" | "all" | specific UUID
      severity: "all",
      category: "all",
      status: "active",
      window: "all",
      q: ""
    },
    refreshTimer: null
  };

  function byId(id) {
    return document.getElementById(id);
  }

  function formatTs(ms) {
    if (!ms) return "—";
    try { return new Date(ms).toLocaleTimeString(); }
    catch { return "—"; }
  }

  function resolveServiceFilterId() {
    if (diagState.filters.serviceId === "active-service") {
      return (typeof activeServiceId !== "undefined" && activeServiceId) ? activeServiceId : "all";
    }
    return diagState.filters.serviceId || "all";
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

  function updateTabBadge() {
    const badge = byId("diagnosticsCount");
    if (!badge) return;
    const activeCnt = diagState.summary?.active || 0;
    const critHigh = (diagState.summary?.critical || 0) + (diagState.summary?.high || 0);
    if (activeCnt > 0) {
      badge.textContent = activeCnt;
      badge.classList.toggle("has-alerts", critHigh > 0);
      badge.hidden = false;
    } else {
      badge.hidden = true;
    }
  }

  async function fetchDiagnostics() {
    const f = diagState.filters;
    const params = new URLSearchParams();
    params.set("serviceId", resolveServiceFilterId());
    params.set("severity", f.severity);
    params.set("category", f.category);
    params.set("status", f.status);
    params.set("window", f.window);
    if (f.q) params.set("q", f.q);

    try {
      const data = await api(`/api/diagnostics/issues?${params.toString()}`);
      diagState.enabled = data.enabled !== false;
      diagState.summary = data.summary || diagState.summary;
      diagState.issues = data.issues || [];
      updateTabBadge();
      renderDiagnosticsTab();
    } catch (err) {
      const container = byId("diagnosticsContent");
      if (container) {
        container.innerHTML = `<div class="empty-state"><h3>Diagnostics unavailable</h3><p>${escHtml(err.message || "Restart node server.js to load diagnostic endpoints.")}</p></div>`;
      }
    }
  }

  async function fetchSummaryOnly() {
    try {
      const data = await api(`/api/diagnostics/summary?serviceId=${encodeURIComponent(resolveServiceFilterId())}`);
      diagState.enabled = data.enabled !== false;
      diagState.summary = data.summary || diagState.summary;
      updateTabBadge();
    } catch {}
  }

  async function selectIssue(issueId) {
    diagState.selectedIssueId = issueId;
    renderDiagnosticsTab();
    try {
      const data = await api(`/api/diagnostics/issues/${encodeURIComponent(issueId)}`);
      if (diagState.selectedIssueId !== issueId) return;
      diagState.selectedDetail = data;
      renderDiagnosticsTab();
    } catch (err) {
      if (typeof toast === "function") toast(err.message || "Failed to load issue details", "error");
    }
  }

  async function resolveOrReopen(issueId, action) {
    try {
      await api(`/api/diagnostics/issues/${encodeURIComponent(issueId)}/${action}`, "POST");
      if (typeof toast === "function") {
        toast(action === "resolve" ? "Diagnostic issue marked resolved." : "Diagnostic issue reopened.", "success");
      }
      await fetchDiagnostics();
      if (diagState.selectedIssueId === issueId) {
        await selectIssue(issueId);
      }
    } catch (err) {
      if (typeof toast === "function") toast(err.message || `Failed to ${action} issue`, "error");
    }
  }

  async function clearIssues(onlyResolved) {
    try {
      await api("/api/diagnostics/clear", "POST", {
        onlyResolved: Boolean(onlyResolved),
        serviceId: resolveServiceFilterId()
      });
      diagState.selectedIssueId = null;
      diagState.selectedDetail = null;
      await fetchDiagnostics();
      if (typeof toast === "function") toast(onlyResolved ? "Resolved issues cleared." : "Diagnostic issues cleared.", "info");
    } catch (err) {
      if (typeof toast === "function") toast(err.message || "Failed to clear issues", "error");
    }
  }

  async function openSettingsModal() {
    try {
      const settings = await api("/api/diagnostics/settings");
      diagState.settings = settings;
      renderSettingsForm(settings);
      const modal = byId("diagSettingsModal");
      if (modal && typeof modal.showModal === "function") modal.showModal();
    } catch (err) {
      if (typeof toast === "function") toast(err.message || "Failed to load diagnostic settings", "error");
    }
  }

  function closeSettingsModal() {
    const modal = byId("diagSettingsModal");
    if (modal && modal.open) modal.close();
  }

  function renderSettingsForm(s) {
    const form = byId("diagSettingsFormBody");
    if (!form || !s) return;
    const sevs = new Set(s.notifySeverities || []);
    form.innerHTML = `
      <label style="display:inline-flex; align-items:center; gap:8px; font-size:var(--text-sm); cursor:pointer; margin-bottom:10px;">
        <input type="checkbox" id="dsEnabled" ${s.enabled ? "checked" : ""}>
        <span><strong>Enable Built-in Non-AI Diagnostic Engine</strong></span>
      </label>
      <div class="apim-settings-grid">
        <div class="apim-field">
          <label for="dsLatNormal">Normal latency max (ms)</label>
          <input id="dsLatNormal" type="number" min="10" max="60000" value="${s.latency.normalMaxMs}">
        </div>
        <div class="apim-field">
          <label for="dsLatModerate">Moderate max / Slow at (ms)</label>
          <input id="dsLatModerate" type="number" min="20" max="120000" value="${s.latency.moderateMaxMs}">
        </div>
        <div class="apim-field">
          <label for="dsLatSlow">Critical latency at (ms)</label>
          <input id="dsLatSlow" type="number" min="50" max="300000" value="${s.latency.slowMaxMs}">
        </div>
        <div class="apim-field">
          <label for="dsLargeRespKb">Large response (KB)</label>
          <input id="dsLargeRespKb" type="number" min="1" max="102400" value="${Math.round(s.responseSize.largeResponseBytes / 1024)}">
        </div>
        <div class="apim-field">
          <label for="dsHighCpu">High CPU threshold (%)</label>
          <input id="dsHighCpu" type="number" min="10" max="100" value="${s.resources.highCpuPct}">
        </div>
        <div class="apim-field">
          <label for="dsHighMemMb">High memory threshold (MB)</label>
          <input id="dsHighMemMb" type="number" min="64" max="65536" value="${Math.round(s.resources.highMemoryBytes / (1024 * 1024))}">
        </div>
        <div class="apim-field">
          <label for="dsDupWin">Duplicate window (sec)</label>
          <input id="dsDupWin" type="number" min="1" max="120" value="${Math.round(s.patterns.duplicateWindowMs / 1000)}">
        </div>
        <div class="apim-field">
          <label for="dsDedupWin">Issue dedup window (sec)</label>
          <input id="dsDedupWin" type="number" min="5" max="3600" value="${Math.round(s.dedupWindowMs / 1000)}">
        </div>
        <div class="apim-field">
          <label for="dsRetention">Max retained issues</label>
          <input id="dsRetention" type="number" min="50" max="2000" value="${s.retentionLimit}">
        </div>
      </div>
      <div style="margin-top:12px; font-size:var(--text-xs); color:var(--color-muted);">Toast alert preferences on new issues:</div>
      <div style="display:flex; flex-wrap:wrap; gap:12px; margin-top:6px; font-size:var(--text-xs);">
        ${["critical", "high", "medium", "low"].map(sev => `
          <label style="display:inline-flex; align-items:center; gap:5px; cursor:pointer;">
            <input type="checkbox" class="dsNotifySev" value="${sev}" ${sevs.has(sev) ? "checked" : ""}>
            <span>${sev.toUpperCase()}</span>
          </label>`).join("")}
      </div>
    `;
  }

  async function saveSettingsForm(e) {
    e.preventDefault();
    const notifySeverities = Array.from(document.querySelectorAll(".dsNotifySev:checked")).map(el => el.value);
    const payload = {
      enabled: Boolean(byId("dsEnabled")?.checked),
      latency: {
        normalMaxMs: Number(byId("dsLatNormal")?.value || 300),
        moderateMaxMs: Number(byId("dsLatModerate")?.value || 1000),
        slowMaxMs: Number(byId("dsLatSlow")?.value || 3000)
      },
      responseSize: {
        largeResponseBytes: Number(byId("dsLargeRespKb")?.value || 512) * 1024
      },
      resources: {
        highCpuPct: Number(byId("dsHighCpu")?.value || 85),
        highMemoryBytes: Number(byId("dsHighMemMb")?.value || 1024) * 1024 * 1024
      },
      patterns: {
        duplicateWindowMs: Number(byId("dsDupWin")?.value || 10) * 1000
      },
      dedupWindowMs: Number(byId("dsDedupWin")?.value || 300) * 1000,
      retentionLimit: Number(byId("dsRetention")?.value || 500),
      notifySeverities
    };

    try {
      const saved = await api("/api/diagnostics/settings", "PUT", payload);
      diagState.settings = saved;
      diagState.enabled = saved.enabled;
      closeSettingsModal();
      if (typeof toast === "function") toast("Diagnostic settings saved.", "success");
      await fetchDiagnostics();
    } catch (err) {
      if (typeof toast === "function") toast(err.message || "Failed to save diagnostic settings", "error");
    }
  }

  function scheduleRefresh() {
    if (diagState.refreshTimer) return;
    diagState.refreshTimer = setTimeout(() => {
      diagState.refreshTimer = null;
      if (typeof currentTab !== "undefined" && currentTab === "diagnostics") {
        fetchDiagnostics();
      } else {
        fetchSummaryOnly();
      }
    }, 200);
  }

  function handleSseEvent(data) {
    if (!data || !data.type) return;
    if (data.type === "diagnostic:summary" && data.summary) {
      if (resolveServiceFilterId() === "all") {
        diagState.summary = data.summary;
        updateTabBadge();
      } else {
        fetchSummaryOnly();
      }
      return;
    }
    if (data.type === "diagnostic:new" || data.type === "diagnostic:updated" || data.type === "diagnostic:resolved") {
      if (data.type === "diagnostic:new" && data.issue) {
        const notifyList = diagState.settings?.notifySeverities || ["critical", "high"];
        if (notifyList.includes(data.issue.severity) && typeof toast === "function") {
          toast(`[${data.issue.severity.toUpperCase()}] ${data.issue.title}`, data.issue.severity === "critical" ? "error" : "info");
        }
      }
      scheduleRefresh();
      if (diagState.selectedIssueId && data.issue?.id === diagState.selectedIssueId) {
        selectIssue(diagState.selectedIssueId);
      }
    }
  }

  function renderDetailPanel() {
    if (!diagState.selectedIssueId) return "";
    if (!diagState.selectedDetail || diagState.selectedDetail.issue?.id !== diagState.selectedIssueId) {
      return `
        <aside class="diag-detail-card" aria-label="Diagnostic issue details">
          <div class="apim-detail-head">
            <div class="apim-detail-title">Loading diagnostic details…</div>
            <button type="button" class="btn btn-quiet btn-icon-sm" onclick="DiagnosticsUI.closeDetail()" aria-label="Close">✕</button>
          </div>
        </aside>`;
    }

    const issue = diagState.selectedDetail.issue;
    const promptText = diagState.selectedDetail.prompt || "";
    const facts = issue.evidence || [];
    const causes = issue.possibleCauses || [];
    const areas = issue.investigationAreas || [];
    const suggestions = issue.suggestions || [];
    const logs = issue.relatedLogs || [];
    const relatedApis = issue.relatedApiEvents || [];

    return `
      <aside class="diag-detail-card" aria-label="Diagnostic issue details">
        <div class="apim-detail-head">
          <div>
            <div class="apim-detail-title">${escHtml(issue.title)}</div>
            <div style="margin-top:4px; display:flex; flex-wrap:wrap; gap:6px; align-items:center;">
              <span class="diag-sev-badge ${escHtml(issue.severity)}">${escHtml(issue.severity)}</span>
              <span class="diag-status-pill ${escHtml(issue.status)}">${escHtml(issue.status)}</span>
              <span class="apim-tag">${escHtml(issue.category)}</span>
              <span class="apim-tag">Occurrences: ${issue.occurrences}</span>
              <span class="apim-tag">Confidence: ${escHtml(issue.confidence || "medium")}</span>
            </div>
          </div>
          <button type="button" class="btn btn-quiet btn-icon-sm" onclick="DiagnosticsUI.closeDetail()" aria-label="Close">✕</button>
        </div>

        <div class="apim-copy-bar">
          <button type="button" class="btn btn-sm btn-primary" onclick="DiagnosticsUI.copyPrompt()">Copy Prompt</button>
          ${issue.status === "active"
            ? `<button type="button" class="btn btn-sm" onclick="DiagnosticsUI.resolve('${escHtml(issue.id)}')">Mark Resolved</button>`
            : `<button type="button" class="btn btn-sm" onclick="DiagnosticsUI.reopen('${escHtml(issue.id)}')">Reopen Issue</button>`
          }
        </div>

        <section class="apim-section">
          <h4>Summary</h4>
          <p style="font-size:var(--text-xs); color:var(--color-ink); margin-bottom:8px;">${escHtml(issue.description || "")}</p>
          <div class="apim-kv-grid">
            <div><div class="apim-kv-label">Service</div><div class="apim-kv-val">${escHtml(issue.serviceName || issue.serviceId)}</div></div>
            <div><div class="apim-kv-label">Endpoint / Target</div><div class="apim-kv-val">${escHtml(issue.endpoint || "N/A")}</div></div>
            <div><div class="apim-kv-label">First Detected</div><div class="apim-kv-val">${escHtml(formatTs(issue.firstDetectedAt))}</div></div>
            <div><div class="apim-kv-label">Last Detected</div><div class="apim-kv-val">${escHtml(formatTs(issue.lastDetectedAt))}</div></div>
          </div>
          ${issue.errorMessage ? `<div style="margin-top:6px; font-size:var(--text-xs); color:var(--color-bad);"><strong>Error:</strong> ${escHtml(issue.errorMessage)}</div>` : ""}
        </section>

        <section class="diag-fact-box">
          <h4>Observed Facts & Evidence (Verified Runtime Data)</h4>
          ${facts.length === 0
            ? `<div style="font-size:var(--text-xs); color:var(--color-muted);">No additional runtime metadata captured.</div>`
            : `<ul class="diag-list">${facts.map(f => {
                if (typeof f === "string") return `<li>${escHtml(f)}</li>`;
                const val = typeof f.value === "string" ? f.value : JSON.stringify(f.value);
                return `<li><strong>${escHtml(f.label)}:</strong> <span class="measured">${escHtml(val)}</span>${f.approximate ? `<span class="diag-approx-tag">Approximate</span>` : ""}</li>`;
              }).join("")}</ul>`
          }
        </section>

        <section class="diag-hypothesis-box">
          <h4>Possible Causes & Recommended Investigation (Rule Hypotheses)</h4>
          ${causes.length ? `
            <div style="font-size:11px; color:var(--color-muted); margin-top:2px;">Possible Causes</div>
            <ul class="diag-list">${causes.map(c => `<li>${escHtml(c)}</li>`).join("")}</ul>` : ""}
          ${areas.length ? `
            <div style="font-size:11px; color:var(--color-muted); margin-top:6px;">Investigation Areas</div>
            <ul class="diag-list">${areas.map(a => `<li>${escHtml(a)}</li>`).join("")}</ul>` : ""}
          ${suggestions.length ? `
            <div style="font-size:11px; color:var(--color-muted); margin-top:6px;">Actionable Suggestions</div>
            <ul class="diag-list">${suggestions.map(s => `<li>${escHtml(s)}</li>`).join("")}</ul>` : ""}
        </section>

        <section class="apim-section">
          <h4>Related Console Logs (${logs.length})</h4>
          ${logs.length === 0
            ? `<div style="font-size:var(--text-xs); color:var(--color-muted);">No correlated logs found in window.</div>`
            : `<div class="apim-log-list">${logs.map(l => `
                <div class="apim-log-item ${l.matchType === "request-id" ? "is-exact" : ""}">
                  <span class="apim-log-badge">${l.matchType === "request-id" ? "Exact ID" : "Approx time"}</span>
                  <span>${escHtml(l.clean)}</span>
                </div>`).join("")}</div>`
          }
        </section>

        ${relatedApis.length > 0 ? `
          <section class="apim-section">
            <h4>Related API Requests (${relatedApis.length})</h4>
            <div class="apim-log-list">
              ${relatedApis.map(r => `
                <div class="apim-log-item">
                  <strong>${escHtml(r.method)}</strong> ${escHtml(r.url)} — <span class="measured">${escHtml(String(r.statusCode ?? "ERR"))} · ${Math.round(r.durationMs || 0)}ms</span>
                </div>`).join("")}
            </div>
          </section>` : ""}

        <details class="apim-section">
          <summary style="cursor:pointer; font-size:var(--text-xs); font-weight:500;">Generated Developer Prompt Preview</summary>
          <pre class="apim-pre">${escHtml(promptText)}</pre>
        </details>
      </aside>`;
  }

  function renderDiagnosticsTab() {
    const container = byId("diagnosticsContent");
    if (!container) return;

    const sum = diagState.summary || { total: 0, critical: 0, high: 0, active: 0, resolved: 0 };
    const f = diagState.filters;
    const issues = diagState.issues || [];
    const allServices = (typeof services !== "undefined" && Array.isArray(services)) ? services : [];
    const activeSvc = allServices.find(s => s.id === activeServiceId);

    const focusedId = document.activeElement?.id;
    const selStart = focusedId === "diagSearchInput" ? document.activeElement.selectionStart : null;
    const selEnd = focusedId === "diagSearchInput" ? document.activeElement.selectionEnd : null;

    container.innerHTML = `
      <div class="diag-root">
        <div class="diag-bar">
          <div class="diag-bar-left">
            <span class="apim-status-pill ${diagState.enabled ? "is-active" : ""}">
              <span class="dot" aria-hidden="true"></span>
              <span>${diagState.enabled ? "Rule Engine Active (Zero-AI)" : "Diagnostic Engine Disabled"}</span>
            </span>
            <select class="apim-select" aria-label="Filter by service scope" onchange="DiagnosticsUI.setFilter('serviceId', this.value)">
              <option value="active-service" ${f.serviceId === "active-service" ? "selected" : ""}>Selected: ${escHtml(activeSvc ? activeSvc.name : "None")}</option>
              <option value="all" ${f.serviceId === "all" ? "selected" : ""}>All registered services (${allServices.length})</option>
              ${allServices.map(s => `<option value="${escHtml(s.id)}" ${f.serviceId === s.id ? "selected" : ""}>${escHtml(s.name)}</option>`).join("")}
            </select>
          </div>
          <div class="diag-bar-right">
            <button type="button" class="btn btn-sm" onclick="DiagnosticsUI.openSettings()">Settings</button>
            <button type="button" class="btn btn-sm" onclick="DiagnosticsUI.refresh()">Refresh</button>
            <button type="button" class="btn btn-sm" onclick="DiagnosticsUI.clear(true)">Clear Resolved</button>
            <button type="button" class="btn btn-sm btn-danger" onclick="DiagnosticsUI.clear(false)">Clear All</button>
          </div>
        </div>

        <div class="diag-summary-grid" role="group" aria-label="Diagnostic summary filters">
          <button type="button" class="diag-sum-card ${diagState.activeCard === "total" ? "is-active" : ""}" onclick="DiagnosticsUI.selectCard('total')">
            <div class="diag-sum-label">Total issues</div>
            <div class="diag-sum-val">${sum.total}</div>
          </button>
          <button type="button" class="diag-sum-card ${diagState.activeCard === "critical" ? "is-active" : ""}" onclick="DiagnosticsUI.selectCard('critical')">
            <div class="diag-sum-label">Critical</div>
            <div class="diag-sum-val crit">${sum.critical}</div>
          </button>
          <button type="button" class="diag-sum-card ${diagState.activeCard === "high" ? "is-active" : ""}" onclick="DiagnosticsUI.selectCard('high')">
            <div class="diag-sum-label">High priority</div>
            <div class="diag-sum-val high">${sum.high}</div>
          </button>
          <button type="button" class="diag-sum-card ${diagState.activeCard === "active" ? "is-active" : ""}" onclick="DiagnosticsUI.selectCard('active')">
            <div class="diag-sum-label">Active issues</div>
            <div class="diag-sum-val cool">${sum.active}</div>
          </button>
          <button type="button" class="diag-sum-card ${diagState.activeCard === "resolved" ? "is-active" : ""}" onclick="DiagnosticsUI.selectCard('resolved')">
            <div class="diag-sum-label">Resolved</div>
            <div class="diag-sum-val ok">${sum.resolved}</div>
          </button>
        </div>

        <div class="diag-filters">
          <input id="diagSearchInput" class="apim-input" type="text" placeholder="Search title, endpoint, error, rule ID..." value="${escHtml(f.q)}" oninput="DiagnosticsUI.setFilter('q', this.value)" autocomplete="off">
          <select class="apim-select" aria-label="Filter by severity" onchange="DiagnosticsUI.setFilter('severity', this.value)">
            <option value="all" ${f.severity === "all" ? "selected" : ""}>All severities</option>
            <option value="critical" ${f.severity === "critical" ? "selected" : ""}>Critical</option>
            <option value="high" ${f.severity === "high" ? "selected" : ""}>High</option>
            <option value="medium" ${f.severity === "medium" ? "selected" : ""}>Medium</option>
            <option value="low" ${f.severity === "low" ? "selected" : ""}>Low</option>
          </select>
          <select class="apim-select" aria-label="Filter by category" onchange="DiagnosticsUI.setFilter('category', this.value)">
            <option value="all" ${f.category === "all" ? "selected" : ""}>All categories</option>
            <option value="api-failure" ${f.category === "api-failure" ? "selected" : ""}>API Failure</option>
            <option value="latency" ${f.category === "latency" ? "selected" : ""}>Latency</option>
            <option value="response-size" ${f.category === "response-size" ? "selected" : ""}>Response Size</option>
            <option value="authentication" ${f.category === "authentication" ? "selected" : ""}>Authentication</option>
            <option value="database" ${f.category === "database" ? "selected" : ""}>Database</option>
            <option value="service-health" ${f.category === "service-health" ? "selected" : ""}>Service Health</option>
            <option value="frontend" ${f.category === "frontend" ? "selected" : ""}>Frontend / Pattern</option>
          </select>
          <select class="apim-select" aria-label="Filter by status" onchange="DiagnosticsUI.setFilter('status', this.value)">
            <option value="active" ${f.status === "active" ? "selected" : ""}>Active</option>
            <option value="resolved" ${f.status === "resolved" ? "selected" : ""}>Resolved</option>
            <option value="all" ${f.status === "all" ? "selected" : ""}>All statuses</option>
          </select>
          <select class="apim-select" aria-label="Filter by time range" onchange="DiagnosticsUI.setFilter('window', this.value)">
            <option value="300000" ${f.window === "300000" ? "selected" : ""}>Last 5 min</option>
            <option value="900000" ${f.window === "900000" ? "selected" : ""}>Last 15 min</option>
            <option value="3600000" ${f.window === "3600000" ? "selected" : ""}>Last 1 hour</option>
            <option value="all" ${f.window === "all" ? "selected" : ""}>All time</option>
          </select>
        </div>

        <div class="diag-workspace ${diagState.selectedIssueId ? "has-detail" : ""}">
          <div class="diag-table-card">
            ${issues.length === 0 ? `
              <div class="empty-state">
                <h3>No diagnostic issues match the current filters</h3>
                <p>${diagState.enabled
                  ? "The rule engine automatically analyzes API responses, latency, payload sizes, console error logs, CPU/memory trends, and process exits."
                  : "Enable the Diagnostic Engine in Settings to begin automatic issue detection."}</p>
              </div>
            ` : `
              <div class="diag-table-scroll">
                <table class="diag-table">
                  <thead>
                    <tr>
                      <th>Severity</th>
                      <th>Issue</th>
                      <th>Service</th>
                      <th>Endpoint</th>
                      <th>Count</th>
                      <th>Last Seen</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${issues.map(issue => `
                      <tr class="diag-row ${issue.id === diagState.selectedIssueId ? "is-selected" : ""} ${issue.status === "resolved" ? "is-resolved" : ""}" onclick="DiagnosticsUI.selectIssue('${escHtml(issue.id)}')">
                        <td><span class="diag-sev-badge ${escHtml(issue.severity)}">${escHtml(issue.severity)}</span></td>
                        <td>
                          <div style="font-weight:500; color:var(--color-ink);">${escHtml(issue.title)}</div>
                          <div style="font-size:11px; color:var(--color-muted);">${escHtml(issue.category)}</div>
                        </td>
                        <td>${escHtml(issue.serviceName || issue.serviceId)}</td>
                        <td class="measured" style="max-width:220px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escHtml(issue.endpoint || "—")}</td>
                        <td class="measured">${issue.occurrences}</td>
                        <td class="measured">${escHtml(formatTs(issue.lastDetectedAt))}</td>
                        <td><span class="diag-status-pill ${escHtml(issue.status)}">${escHtml(issue.status)}</span></td>
                      </tr>`).join("")}
                  </tbody>
                </table>
              </div>
            `}
          </div>
          ${renderDetailPanel()}
        </div>
      </div>
    `;

    if (focusedId === "diagSearchInput") {
      const inp = byId("diagSearchInput");
      if (inp) {
        inp.focus();
        if (selStart !== null && selEnd !== null) {
          try { inp.setSelectionRange(selStart, selEnd); } catch {}
        }
      }
    }
  }

  window.DiagnosticsUI = {
    onTabActivated() {
      fetchDiagnostics();
    },
    onServiceSelected() {
      if (diagState.filters.serviceId === "active-service") {
        diagState.selectedIssueId = null;
        diagState.selectedDetail = null;
      }
      if (typeof currentTab !== "undefined" && currentTab === "diagnostics") {
        fetchDiagnostics();
      } else {
        fetchSummaryOnly();
      }
    },
    handleSseEvent,
    render: renderDiagnosticsTab,
    refresh: fetchDiagnostics,
    selectIssue,
    closeDetail() {
      diagState.selectedIssueId = null;
      diagState.selectedDetail = null;
      renderDiagnosticsTab();
    },
    resolve(id) { return resolveOrReopen(id, "resolve"); },
    reopen(id) { return resolveOrReopen(id, "reopen"); },
    clear: clearIssues,
    openSettings: openSettingsModal,
    closeSettings: closeSettingsModal,
    saveSettings: saveSettingsForm,
    setFilter(key, val) {
      diagState.filters[key] = val;
      diagState.activeCard = null;
      fetchDiagnostics();
    },
    selectCard(card) {
      diagState.activeCard = card;
      diagState.filters.q = "";
      diagState.filters.category = "all";
      if (card === "total") {
        diagState.filters.severity = "all";
        diagState.filters.status = "all";
      } else if (card === "critical") {
        diagState.filters.severity = "critical";
        diagState.filters.status = "active";
      } else if (card === "high") {
        diagState.filters.severity = "high";
        diagState.filters.status = "active";
      } else if (card === "active") {
        diagState.filters.severity = "all";
        diagState.filters.status = "active";
      } else if (card === "resolved") {
        diagState.filters.severity = "all";
        diagState.filters.status = "resolved";
      }
      diagState.selectedIssueId = null;
      diagState.selectedDetail = null;
      fetchDiagnostics();
    },
    copyPrompt() {
      const p = diagState.selectedDetail?.prompt || "";
      copyText(p, "Diagnostic prompt");
    }
  };
})();
