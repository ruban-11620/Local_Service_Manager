"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { normalizeSeverity, maxSeverity, SEVERITY } = require("./utils/severity");
const { redactText, sanitizeEvidenceList, clampString } = require("./utils/redaction");

const DEFAULT_DIAGNOSTIC_SETTINGS = Object.freeze({
  enabled: true,
  latency: {
    normalMaxMs: 300,
    moderateMaxMs: 1000,
    slowMaxMs: 3000
  },
  responseSize: {
    largeResponseBytes: 512 * 1024,
    largeRequestBytes: 256 * 1024
  },
  resources: {
    highMemoryBytes: 1024 * 1024 * 1024, // 1 GB
    highCpuPct: 85,
    sustainedSamples: 3,
    memoryGrowthSamples: 5,
    memoryGrowthMinBytes: 64 * 1024 * 1024, // +64 MB sustained growth across window
    restartLoopCount: 3,
    restartLoopWindowMs: 120_000
  },
  patterns: {
    duplicateWindowMs: 10_000,
    highFrequencyCount: 30,
    highFrequencyWindowMs: 60_000,
    failureRateThresholdPct: 25,
    failureRateMinRequests: 5
  },
  dedupWindowMs: 300_000,
  retentionLimit: 500,
  logWindowMs: 5000,
  notifySeverities: ["critical", "high"]
});

function clampInt(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function normalizeDiagnosticSettings(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const lat = src.latency && typeof src.latency === "object" ? src.latency : {};
  const rs = src.responseSize && typeof src.responseSize === "object" ? src.responseSize : {};
  const res = src.resources && typeof src.resources === "object" ? src.resources : {};
  const pat = src.patterns && typeof src.patterns === "object" ? src.patterns : {};

  const normalMaxMs = clampInt(lat.normalMaxMs, DEFAULT_DIAGNOSTIC_SETTINGS.latency.normalMaxMs, 10, 60_000);
  const moderateMaxMs = clampInt(lat.moderateMaxMs, DEFAULT_DIAGNOSTIC_SETTINGS.latency.moderateMaxMs, normalMaxMs + 1, 120_000);
  const slowMaxMs = clampInt(lat.slowMaxMs, DEFAULT_DIAGNOSTIC_SETTINGS.latency.slowMaxMs, moderateMaxMs + 1, 300_000);

  const allowedSevs = new Set(["critical", "high", "medium", "low"]);
  const notifySeverities = Array.isArray(src.notifySeverities)
    ? Array.from(new Set(src.notifySeverities.map(s => String(s).toLowerCase()).filter(s => allowedSevs.has(s))))
    : DEFAULT_DIAGNOSTIC_SETTINGS.notifySeverities.slice();

  return {
    enabled: src.enabled !== false,
    latency: {
      normalMaxMs,
      moderateMaxMs,
      slowMaxMs
    },
    responseSize: {
      largeResponseBytes: clampInt(rs.largeResponseBytes, DEFAULT_DIAGNOSTIC_SETTINGS.responseSize.largeResponseBytes, 1024, 100 * 1024 * 1024),
      largeRequestBytes: clampInt(rs.largeRequestBytes, DEFAULT_DIAGNOSTIC_SETTINGS.responseSize.largeRequestBytes, 1024, 100 * 1024 * 1024)
    },
    resources: {
      highMemoryBytes: clampInt(res.highMemoryBytes, DEFAULT_DIAGNOSTIC_SETTINGS.resources.highMemoryBytes, 64 * 1024 * 1024, 64 * 1024 * 1024 * 1024),
      highCpuPct: clampInt(res.highCpuPct, DEFAULT_DIAGNOSTIC_SETTINGS.resources.highCpuPct, 10, 100),
      sustainedSamples: clampInt(res.sustainedSamples, DEFAULT_DIAGNOSTIC_SETTINGS.resources.sustainedSamples, 2, 20),
      memoryGrowthSamples: clampInt(res.memoryGrowthSamples, DEFAULT_DIAGNOSTIC_SETTINGS.resources.memoryGrowthSamples, 3, 30),
      memoryGrowthMinBytes: clampInt(res.memoryGrowthMinBytes, DEFAULT_DIAGNOSTIC_SETTINGS.resources.memoryGrowthMinBytes, 8 * 1024 * 1024, 8 * 1024 * 1024 * 1024),
      restartLoopCount: clampInt(res.restartLoopCount, DEFAULT_DIAGNOSTIC_SETTINGS.resources.restartLoopCount, 2, 20),
      restartLoopWindowMs: clampInt(res.restartLoopWindowMs, DEFAULT_DIAGNOSTIC_SETTINGS.resources.restartLoopWindowMs, 10_000, 3_600_000)
    },
    patterns: {
      duplicateWindowMs: clampInt(pat.duplicateWindowMs, DEFAULT_DIAGNOSTIC_SETTINGS.patterns.duplicateWindowMs, 500, 120_000),
      highFrequencyCount: clampInt(pat.highFrequencyCount, DEFAULT_DIAGNOSTIC_SETTINGS.patterns.highFrequencyCount, 5, 1000),
      highFrequencyWindowMs: clampInt(pat.highFrequencyWindowMs, DEFAULT_DIAGNOSTIC_SETTINGS.patterns.highFrequencyWindowMs, 5000, 600_000),
      failureRateThresholdPct: clampInt(pat.failureRateThresholdPct, DEFAULT_DIAGNOSTIC_SETTINGS.patterns.failureRateThresholdPct, 5, 100),
      failureRateMinRequests: clampInt(pat.failureRateMinRequests, DEFAULT_DIAGNOSTIC_SETTINGS.patterns.failureRateMinRequests, 3, 200)
    },
    dedupWindowMs: clampInt(src.dedupWindowMs, DEFAULT_DIAGNOSTIC_SETTINGS.dedupWindowMs, 5000, 3_600_000),
    retentionLimit: clampInt(src.retentionLimit, DEFAULT_DIAGNOSTIC_SETTINGS.retentionLimit, 50, 2000),
    logWindowMs: clampInt(src.logWindowMs, DEFAULT_DIAGNOSTIC_SETTINGS.logWindowMs, 500, 60_000),
    notifySeverities
  };
}

class DiagnosticStore {
  constructor(settingsFilePath = null) {
    this.settingsFile = settingsFilePath ? path.resolve(settingsFilePath) : null;
    this.settings = this.loadSettings();
    /** @type {Map<string, object>} */
    this.issuesById = new Map();
    /** @type {Map<string, string>} dedupKey -> issueId */
    this.issueIdByDedupKey = new Map();
  }

  loadSettings() {
    if (!this.settingsFile) return normalizeDiagnosticSettings({});
    try {
      if (fs.existsSync(this.settingsFile)) {
        const raw = JSON.parse(fs.readFileSync(this.settingsFile, "utf8"));
        return normalizeDiagnosticSettings(raw);
      }
    } catch {}
    return normalizeDiagnosticSettings({});
  }

  saveSettings(nextRaw) {
    this.settings = normalizeDiagnosticSettings(nextRaw);
    this.enforceRetention();
    if (this.settingsFile) {
      const payload = JSON.stringify(this.settings, null, 2);
      fs.promises.writeFile(this.settingsFile, payload, "utf8").catch(() => {});
    }
    return this.settings;
  }

  saveSettingsSync(nextRaw) {
    this.settings = normalizeDiagnosticSettings(nextRaw);
    this.enforceRetention();
    if (this.settingsFile) {
      try {
        fs.writeFileSync(this.settingsFile, JSON.stringify(this.settings, null, 2), "utf8");
      } catch {}
    }
    return this.settings;
  }

  getSettings() {
    return this.settings;
  }

  recordIssue(candidate) {
    if (!candidate || !candidate.ruleId || !candidate.serviceId) return null;
    const now = Number(candidate.timestampMs) || Date.now();
    const dedupKey = candidate.dedupKey || `${candidate.serviceId}::${candidate.ruleId}::${candidate.endpoint || "service"}`;

    const existingId = this.issueIdByDedupKey.get(dedupKey);
    const existing = existingId ? this.issuesById.get(existingId) : null;

    if (existing) {
      const wasResolved = existing.status === "resolved";
      const withinDedupWindow = (now - (existing.lastDetectedAt || 0)) <= this.settings.dedupWindowMs;
      if (existing.status === "active" || withinDedupWindow || wasResolved) {
        existing.occurrences += 1;
        existing.lastDetectedAt = Math.max(existing.lastDetectedAt || 0, now);
        if (wasResolved) {
          existing.status = "active";
          existing.resolvedAt = null;
        }
        existing.severity = maxSeverity(existing.severity, candidate.severity);
        if (candidate.httpStatus != null) existing.httpStatus = candidate.httpStatus;
        if (candidate.errorMessage) existing.errorMessage = redactText(candidate.errorMessage, 500);
        if (candidate.title) existing.title = redactText(candidate.title, 200);
        if (candidate.description) existing.description = redactText(candidate.description, 800);
        if (candidate.confidence) existing.confidence = candidate.confidence;
        if (Array.isArray(candidate.evidence) && candidate.evidence.length > 0) {
          existing.evidence = sanitizeEvidenceList(candidate.evidence);
        }
        if (Array.isArray(candidate.possibleCauses) && candidate.possibleCauses.length > 0) {
          existing.possibleCauses = candidate.possibleCauses.slice(0, 10);
        }
        if (Array.isArray(candidate.investigationAreas) && candidate.investigationAreas.length > 0) {
          existing.investigationAreas = candidate.investigationAreas.slice(0, 10);
        }
        if (Array.isArray(candidate.suggestions) && candidate.suggestions.length > 0) {
          existing.suggestions = candidate.suggestions.slice(0, 10);
        }
        if (Array.isArray(candidate.relatedLogs) && candidate.relatedLogs.length > 0) {
          existing.relatedLogs = candidate.relatedLogs.slice(-20);
        }
        if (Array.isArray(candidate.relatedApiEvents) && candidate.relatedApiEvents.length > 0) {
          existing.relatedApiEvents = candidate.relatedApiEvents.slice(0, 12);
        }
        if (candidate.sampleEvent) existing.sampleEvent = candidate.sampleEvent;
        return {
          action: wasResolved ? "reopened" : "updated",
          issue: existing
        };
      }
    }

    const issue = {
      id: crypto.randomUUID(),
      dedupKey,
      ruleId: clampString(candidate.ruleId, 128),
      title: redactText(candidate.title || "Diagnostic Issue", 200),
      description: redactText(candidate.description || "", 800),
      category: clampString(candidate.category || "general", 64),
      severity: normalizeSeverity(candidate.severity, SEVERITY.MEDIUM),
      confidence: clampString(candidate.confidence || "medium", 32),
      serviceId: clampString(candidate.serviceId, 128),
      serviceName: clampString(candidate.serviceName || "", 128),
      endpoint: clampString(candidate.endpoint || "", 512),
      httpStatus: candidate.httpStatus ?? null,
      status: "active",
      occurrences: 1,
      firstDetectedAt: now,
      lastDetectedAt: now,
      resolvedAt: null,
      errorMessage: candidate.errorMessage ? redactText(candidate.errorMessage, 500) : null,
      evidence: sanitizeEvidenceList(candidate.evidence || []),
      possibleCauses: Array.isArray(candidate.possibleCauses) ? candidate.possibleCauses.slice(0, 10) : [],
      investigationAreas: Array.isArray(candidate.investigationAreas) ? candidate.investigationAreas.slice(0, 10) : [],
      suggestions: Array.isArray(candidate.suggestions) ? candidate.suggestions.slice(0, 10) : [],
      relatedLogs: Array.isArray(candidate.relatedLogs) ? candidate.relatedLogs.slice(-20) : [],
      relatedApiEvents: Array.isArray(candidate.relatedApiEvents) ? candidate.relatedApiEvents.slice(0, 12) : [],
      sampleEvent: candidate.sampleEvent || null
    };

    this.issuesById.set(issue.id, issue);
    this.issueIdByDedupKey.set(dedupKey, issue.id);
    this.enforceRetention();

    return {
      action: "created",
      issue
    };
  }

  enforceRetention() {
    const limit = this.settings.retentionLimit || 500;
    if (this.issuesById.size <= limit) return;
    // Evict resolved oldest issues first, then oldest active issues
    const list = Array.from(this.issuesById.values()).sort((a, b) => {
      if (a.status !== b.status) return a.status === "resolved" ? -1 : 1;
      return (a.lastDetectedAt || 0) - (b.lastDetectedAt || 0);
    });
    const toRemove = list.length - limit;
    for (let i = 0; i < toRemove; i++) {
      const target = list[i];
      this.issuesById.delete(target.id);
      if (this.issueIdByDedupKey.get(target.dedupKey) === target.id) {
        this.issueIdByDedupKey.delete(target.dedupKey);
      }
    }
  }

  resolveIssue(issueId) {
    const issue = this.issuesById.get(issueId);
    if (!issue) return null;
    issue.status = "resolved";
    issue.resolvedAt = Date.now();
    return issue;
  }

  reopenIssue(issueId) {
    const issue = this.issuesById.get(issueId);
    if (!issue) return null;
    issue.status = "active";
    issue.resolvedAt = null;
    issue.lastDetectedAt = Date.now();
    return issue;
  }

  getIssue(issueId) {
    return this.issuesById.get(issueId) || null;
  }

  clearIssues({ onlyResolved = false, serviceId = null } = {}) {
    let removed = 0;
    for (const [id, issue] of this.issuesById.entries()) {
      if (serviceId && issue.serviceId !== serviceId) continue;
      if (onlyResolved && issue.status !== "resolved") continue;
      this.issuesById.delete(id);
      if (this.issueIdByDedupKey.get(issue.dedupKey) === id) {
        this.issueIdByDedupKey.delete(issue.dedupKey);
      }
      removed++;
    }
    return removed;
  }

  deleteServiceIssues(serviceId) {
    return this.clearIssues({ serviceId });
  }

  listIssues(filters = {}, now = Date.now()) {
    const {
      serviceId = "all",
      severity = "all",
      category = "all",
      status = "all",
      windowMs = "all",
      q = ""
    } = filters;

    const cutoff = windowMs && windowMs !== "all" && Number.isFinite(Number(windowMs))
      ? now - Number(windowMs)
      : null;
    const query = String(q || "").trim().toLowerCase();

    const list = [];
    for (const issue of this.issuesById.values()) {
      if (serviceId && serviceId !== "all" && issue.serviceId !== serviceId) continue;
      if (severity && severity !== "all" && issue.severity !== severity) continue;
      if (category && category !== "all" && issue.category !== category) continue;
      if (status && status !== "all" && issue.status !== status) continue;
      if (cutoff !== null && (issue.lastDetectedAt || 0) < cutoff) continue;
      if (query) {
        const hay = [
          issue.title,
          issue.category,
          issue.serviceName,
          issue.endpoint,
          issue.errorMessage || "",
          issue.ruleId,
          String(issue.httpStatus ?? "")
        ].join(" ").toLowerCase();
        if (!hay.includes(query)) continue;
      }
      list.push(issue);
    }

    list.sort((a, b) => {
      if (a.status !== b.status) return a.status === "active" ? -1 : 1;
      const sevDiff = ({ critical: 4, high: 3, medium: 2, low: 1 }[b.severity] || 0) -
        ({ critical: 4, high: 3, medium: 2, low: 1 }[a.severity] || 0);
      if (sevDiff !== 0) return sevDiff;
      return (b.lastDetectedAt || 0) - (a.lastDetectedAt || 0);
    });
    return list;
  }

  getSummary(serviceId = "all") {
    let total = 0;
    let critical = 0;
    let high = 0;
    let medium = 0;
    let low = 0;
    let active = 0;
    let resolved = 0;

    for (const issue of this.issuesById.values()) {
      if (serviceId && serviceId !== "all" && issue.serviceId !== serviceId) continue;
      total++;
      if (issue.status === "active") {
        active++;
        if (issue.severity === "critical") critical++;
        else if (issue.severity === "high") high++;
        else if (issue.severity === "medium") medium++;
        else low++;
      } else {
        resolved++;
      }
    }

    return { total, critical, high, medium, low, active, resolved };
  }
}

module.exports = {
  DEFAULT_DIAGNOSTIC_SETTINGS,
  normalizeDiagnosticSettings,
  DiagnosticStore
};
