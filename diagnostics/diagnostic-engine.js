"use strict";

const { DiagnosticStore } = require("./diagnostic-store");
const { RuleEngine } = require("./rule-engine");
const { classifyFailure } = require("./failure-classifier");
const { LatencyAnalyzer } = require("./latency-analyzer");
const { PatternDetector } = require("./pattern-detector");
const { EvidenceCollector } = require("./evidence-collector");
const { SuggestionEngine } = require("./suggestion-engine");
const { PromptGenerator } = require("./prompt-generator");

class DiagnosticEngine {
  constructor({ settingsFilePath = null, emitEvent = null } = {}) {
    this.store = new DiagnosticStore(settingsFilePath);
    this.ruleEngine = new RuleEngine();
    this.latencyAnalyzer = new LatencyAnalyzer();
    this.patternDetector = new PatternDetector();
    this.evidenceCollector = new EvidenceCollector();
    this.suggestionEngine = new SuggestionEngine();
    this.promptGenerator = new PromptGenerator();
    this.emitEvent = typeof emitEvent === "function" ? emitEvent : (() => {});

    /** @type {Map<string, Array<{ ts: number, memoryBytes: number|null, cpuPct: number|null }>>} */
    this.resourceWindows = new Map();
    /** @type {Map<string, Array<number>>} */
    this.crashTimestamps = new Map();
    /** @type {Set<string>} */
    this.processedEventIds = new Set();
  }

  getSettings() {
    return this.store.getSettings();
  }

  updateSettings(nextRaw) {
    const saved = this.store.saveSettings(nextRaw);
    this.broadcastSummary();
    return saved;
  }

  broadcastSummary() {
    this.emitEvent({
      type: "diagnostic:summary",
      summary: this.store.getSummary("all")
    });
  }

  emitRecordResult(result) {
    if (!result || !result.issue) return;
    const type = result.action === "created" ? "diagnostic:new" : "diagnostic:updated";
    this.emitEvent({ type, issue: result.issue });
    this.broadcastSummary();
  }

  finalizeAndRecord(candidate, ctx) {
    const collected = this.evidenceCollector.collect(ctx);
    const mergedEvidence = [...(candidate.evidence || []), ...collected.extraFacts];
    const enriched = this.suggestionEngine.enrich({
      ...candidate,
      evidence: mergedEvidence,
      relatedLogs: collected.relatedLogs,
      relatedApiEvents: collected.relatedApiEvents,
      sampleEvent: ctx.event ? {
        id: ctx.event.id,
        requestId: ctx.event.requestId,
        method: ctx.event.method,
        url: ctx.event.url,
        statusCode: ctx.event.statusCode,
        durationMs: ctx.event.durationMs,
        frontendTrace: ctx.event.frontendTrace || null,
        backendTrace: ctx.event.backendTrace || null
      } : null
    }, ctx);

    const res = this.store.recordIssue(enriched);
    this.emitRecordResult(res);
    return res;
  }

  onApiEvent(event, service, serviceEvents) {
    if (!this.store.getSettings().enabled) return [];
    if (!event || !service) return [];
    if (event.id && this.processedEventIds.has(event.id)) return [];
    if (event.id) {
      this.processedEventIds.add(event.id);
      if (this.processedEventIds.size > 5000) {
        const first = this.processedEventIds.values().next().value;
        if (first) this.processedEventIds.delete(first);
      }
    }

    const settings = this.store.getSettings();
    const latencySummary = this.latencyAnalyzer.analyzeEndpoint(event, serviceEvents, settings.latency);
    const failureInfo = classifyFailure(event);
    const baseCtx = {
      eventType: "api",
      event,
      serviceId: service.id,
      serviceName: service.name,
      service,
      serviceEvents: serviceEvents || [],
      settings,
      latencySummary,
      failureInfo
    };

    const recorded = [];
    const candidates = this.ruleEngine.evaluate(baseCtx);
    for (const cand of candidates) {
      const res = this.finalizeAndRecord(cand, baseCtx);
      if (res) recorded.push(res);
    }

    const patterns = this.patternDetector.detectForEvent(event, serviceEvents || [], settings);
    for (const pat of patterns) {
      const patCtx = { ...baseCtx, eventType: "pattern", pattern: pat };
      const patCandidates = this.ruleEngine.evaluate(patCtx);
      for (const cand of patCandidates) {
        const res = this.finalizeAndRecord(cand, patCtx);
        if (res) recorded.push(res);
      }
    }

    const metricsSummary = this.latencyAnalyzer.summarizeService(serviceEvents || [], settings);
    this.emitEvent({
      type: "diagnostic:metrics",
      serviceId: service.id,
      metrics: metricsSummary
    });

    return recorded;
  }

  onApiEventUpdated(event) {
    if (!event || !event.id || !event.frontendTrace) return;
    for (const issue of this.store.issuesById.values()) {
      if (issue.sampleEvent && issue.sampleEvent.id === event.id) {
        issue.sampleEvent.frontendTrace = event.frontendTrace;
        if (event.frontendTrace.component && event.frontendTrace.component !== "Unknown") {
          const hasComp = (issue.evidence || []).some(e => e.label === "Frontend Origin" || e.label === "Frontend Component");
          if (!hasComp) {
            issue.evidence.push({
              type: "fact",
              label: "Frontend Origin",
              value: `${event.frontendTrace.component}${event.frontendTrace.service && event.frontendTrace.service !== "Unknown" ? ` -> ${event.frontendTrace.service}` : ""}`
            });
          }
        }
        this.emitEvent({ type: "diagnostic:updated", issue });
      }
    }
  }

  onLogLine(logLine, service, serviceEvents) {
    if (!this.store.getSettings().enabled) return [];
    if (!logLine || !service) return [];
    const ctx = {
      eventType: "log",
      logLine,
      serviceId: service.id,
      serviceName: service.name,
      service,
      serviceEvents: serviceEvents || [],
      settings: this.store.getSettings()
    };
    const candidates = this.ruleEngine.evaluate(ctx);
    const recorded = [];
    for (const cand of candidates) {
      const res = this.finalizeAndRecord(cand, ctx);
      if (res) recorded.push(res);
    }
    return recorded;
  }

  onProcessMetrics(service, sample) {
    if (!this.store.getSettings().enabled || !service || !sample) return [];
    const settings = this.store.getSettings();
    const maxSamples = Math.max(
      10,
      settings.resources.memoryGrowthSamples || 5,
      settings.resources.sustainedSamples || 3
    );

    if (!this.resourceWindows.has(service.id)) {
      this.resourceWindows.set(service.id, []);
    }
    const win = this.resourceWindows.get(service.id);
    win.push({
      ts: sample.ts || Date.now(),
      memoryBytes: typeof sample.memoryBytes === "number" ? sample.memoryBytes : null,
      cpuPct: typeof sample.cpuPct === "number" ? sample.cpuPct : null
    });
    if (win.length > maxSamples) win.splice(0, win.length - maxSamples);

    const ctx = {
      eventType: "resource-sample",
      serviceId: service.id,
      serviceName: service.name,
      service,
      resourceWindow: win.slice(),
      settings
    };
    const candidates = this.ruleEngine.evaluate(ctx);
    const recorded = [];
    for (const cand of candidates) {
      const res = this.finalizeAndRecord(cand, ctx);
      if (res) recorded.push(res);
    }
    return recorded;
  }

  onProcessExit(service, exitInfo) {
    if (!this.store.getSettings().enabled || !service || !exitInfo) return [];
    const settings = this.store.getSettings();
    const now = exitInfo.timestampMs || Date.now();

    let recentCrashCount = 0;
    if (!exitInfo.stopRequested && (exitInfo.code !== 0 || exitInfo.signal)) {
      const winMs = settings.resources.restartLoopWindowMs || 120_000;
      const list = this.crashTimestamps.get(service.id) || [];
      list.push(now);
      const filtered = list.filter(t => (now - t) <= winMs);
      this.crashTimestamps.set(service.id, filtered);
      recentCrashCount = filtered.length;
    }

    // Clear resource window when process stops so next start measures cleanly
    this.resourceWindows.delete(service.id);

    const ctx = {
      eventType: "process-exit",
      serviceId: service.id,
      serviceName: service.name,
      service,
      exitInfo: {
        ...exitInfo,
        recentCrashCount
      },
      settings
    };
    const candidates = this.ruleEngine.evaluate(ctx);
    const recorded = [];
    for (const cand of candidates) {
      const res = this.finalizeAndRecord(cand, ctx);
      if (res) recorded.push(res);
    }
    return recorded;
  }

  deleteService(serviceId) {
    this.resourceWindows.delete(serviceId);
    this.crashTimestamps.delete(serviceId);
    const removed = this.store.deleteServiceIssues(serviceId);
    if (removed > 0) this.broadcastSummary();
    return removed;
  }

  resolveIssue(issueId) {
    const issue = this.store.resolveIssue(issueId);
    if (!issue) return null;
    this.emitEvent({ type: "diagnostic:resolved", issue });
    this.broadcastSummary();
    return issue;
  }

  reopenIssue(issueId) {
    const issue = this.store.reopenIssue(issueId);
    if (!issue) return null;
    this.emitEvent({ type: "diagnostic:updated", issue });
    this.broadcastSummary();
    return issue;
  }

  generatePrompt(issueId) {
    const issue = this.store.getIssue(issueId);
    if (!issue) return null;
    return this.promptGenerator.generate(issue);
  }
}

module.exports = {
  DiagnosticEngine
};
