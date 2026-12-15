"use strict";

const { SEVERITY } = require("../utils/severity");

const UNHANDLED_ERR_RE = /\b(?:UnhandledPromiseRejection|uncaughtException|SyntaxError:|ReferenceError:|TypeError:|ERR_MODULE_NOT_FOUND|EADDRINUSE|FATAL ERROR:|Out of memory|heap out of memory)\b/i;

function fmtMb(bytes) {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

const rules = [
  {
    id: "health.unexpected-exit",
    name: "Unexpected Service Termination",
    category: "service-health",
    severity: SEVERITY.CRITICAL,
    confidence: "high",
    evidenceRequirements: ["Process exited unexpectedly (non-zero or non-user-requested exit)"],
    evaluate(ctx) {
      if (ctx.eventType !== "process-exit" || !ctx.exitInfo) return null;
      const info = ctx.exitInfo;
      if (info.stopRequested) return null; // Never false-alarm on intentional Stop/Restart
      if (info.code === 0 && !info.signal) return null;

      return {
        ruleId: this.id,
        dedupKey: `${ctx.serviceId}::${this.id}`,
        title: `Unexpected Service Exit (code=${info.code ?? "null"}) in ${ctx.serviceName || ctx.serviceId}`,
        description: `Service process terminated unexpectedly without a user stop request (code=${info.code}, signal=${info.signal || "none"}).`,
        category: this.category,
        severity: SEVERITY.CRITICAL,
        confidence: "high",
        serviceId: ctx.serviceId,
        serviceName: ctx.serviceName,
        endpoint: "process-lifecycle",
        httpStatus: null,
        timestampMs: info.timestampMs || Date.now(),
        errorMessage: `Process exited with code=${info.code}, signal=${info.signal || "none"}`,
        evidence: [
          { type: "fact", label: "Exit Code", value: String(info.code ?? "null") },
          { type: "fact", label: "Exit Signal", value: String(info.signal || "none") },
          { type: "fact", label: "Uptime Before Exit", value: info.uptimeMs != null ? `${Math.round(info.uptimeMs / 1000)}s` : "Unknown" }
        ],
        possibleCauses: [
          "Uncaught exception or unhandled promise rejection during startup or runtime.",
          "Port already in use (EADDRINUSE) or missing environment/config file.",
          "Syntax or module import error."
        ],
        investigationAreas: ["Recent stderr/stdout console logs", "Startup configuration & ports", "Process entry point"],
        suggestions: [
          "Inspect the exit code and the last 20 console log lines.",
          "Check for EADDRINUSE port conflicts or uncaught exceptions."
        ]
      };
    }
  },
  {
    id: "health.repeated-restarts",
    name: "Repeated Service Crash / Restart Loop",
    category: "service-health",
    severity: SEVERITY.CRITICAL,
    confidence: "high",
    evidenceRequirements: ["Crash/unexpected restart count >= restartLoopCount within restartLoopWindowMs"],
    evaluate(ctx) {
      if (ctx.eventType !== "process-exit" || !ctx.exitInfo || ctx.exitInfo.stopRequested) return null;
      const resCfg = ctx.settings?.resources || {};
      const limit = resCfg.restartLoopCount || 3;
      const count = Number(ctx.exitInfo.recentCrashCount || 0);
      if (count < limit) return null;

      return {
        ruleId: this.id,
        dedupKey: `${ctx.serviceId}::${this.id}`,
        title: `Crash / Restart Loop (${count} exits) in ${ctx.serviceName || ctx.serviceId}`,
        description: `${ctx.serviceName || ctx.serviceId} exited unexpectedly ${count} times within ${Math.round((resCfg.restartLoopWindowMs || 120000) / 1000)}s.`,
        category: this.category,
        severity: SEVERITY.CRITICAL,
        confidence: "high",
        serviceId: ctx.serviceId,
        serviceName: ctx.serviceName,
        endpoint: "process-lifecycle",
        httpStatus: null,
        timestampMs: ctx.exitInfo.timestampMs || Date.now(),
        errorMessage: `${count} unexpected exits in window`,
        evidence: [
          { type: "fact", label: "Unexpected Exit Count", value: `${count} exits` },
          { type: "fact", label: "Latest Exit Code", value: String(ctx.exitInfo.code ?? "null") }
        ],
        possibleCauses: [
          "Nodemon or app process is failing immediately on boot and looping.",
          "Missing dependency, invalid secret/env variable, or port collision."
        ],
        investigationAreas: ["Startup logs", "package.json start script", "Environment configuration"],
        suggestions: [
          "Stop the service to break the loop and inspect the first startup error in Logs.",
          "Verify required ports and databases are reachable before restarting."
        ]
      };
    }
  },
  {
    id: "health.sustained-high-memory",
    name: "Sustained High Memory Usage",
    category: "service-health",
    severity: SEVERITY.HIGH,
    confidence: "high",
    evidenceRequirements: ["Consecutive memory samples >= highMemoryBytes across sustainedSamples"],
    evaluate(ctx) {
      if (ctx.eventType !== "resource-sample" || !ctx.resourceWindow) return null;
      const samples = ctx.resourceWindow;
      const cfg = ctx.settings?.resources || {};
      const minSamples = cfg.sustainedSamples || 3;
      const threshold = cfg.highMemoryBytes || 1024 * 1024 * 1024;
      if (samples.length < minSamples) return null;

      const tail = samples.slice(-minSamples);
      if (!tail.every(s => typeof s.memoryBytes === "number" && s.memoryBytes >= threshold)) return null;

      const latest = tail[tail.length - 1];
      return {
        ruleId: this.id,
        dedupKey: `${ctx.serviceId}::${this.id}`,
        title: `Sustained High Memory (${fmtMb(latest.memoryBytes)}) in ${ctx.serviceName || ctx.serviceId}`,
        description: `Process tree memory stayed above ${fmtMb(threshold)} for ${minSamples} consecutive samples.`,
        category: this.category,
        severity: latest.memoryBytes >= threshold * 2 ? SEVERITY.CRITICAL : SEVERITY.HIGH,
        confidence: "high",
        serviceId: ctx.serviceId,
        serviceName: ctx.serviceName,
        endpoint: "process-resources",
        httpStatus: null,
        timestampMs: latest.ts || Date.now(),
        errorMessage: null,
        evidence: [
          { type: "fact", label: "Latest Working Set", value: fmtMb(latest.memoryBytes) },
          { type: "fact", label: "Configured Threshold", value: fmtMb(threshold) },
          { type: "fact", label: "Consecutive Samples", value: `${tail.length} samples` }
        ],
        possibleCauses: [
          "Large in-memory buffers, caches, or heavy build/bundler workers (e.g. Angular/Nx TypeScript compiler).",
          "Unbounded arrays/maps or large file buffers held in memory."
        ],
        investigationAreas: ["In-memory caches and buffers", "Build worker heap limits", "Large payload handling"],
        suggestions: [
          "Verify whether high RAM is expected for this workload (such as an Angular compiler).",
          "Check for unbounded in-memory arrays, streams not closed, or large JSON reads."
        ]
      };
    }
  },
  {
    id: "health.potential-memory-leak",
    name: "Potential Memory Growth Over Time",
    category: "service-health",
    severity: SEVERITY.MEDIUM,
    confidence: "medium",
    evidenceRequirements: ["Sustained upward memory growth across memoryGrowthSamples >= memoryGrowthMinBytes"],
    evaluate(ctx) {
      if (ctx.eventType !== "resource-sample" || !ctx.resourceWindow) return null;
      const cfg = ctx.settings?.resources || {};
      const windowSize = cfg.memoryGrowthSamples || 5;
      const minDelta = cfg.memoryGrowthMinBytes || 64 * 1024 * 1024;
      const samples = ctx.resourceWindow;
      if (samples.length < windowSize) return null;

      const win = samples.slice(-windowSize);
      const first = win[0].memoryBytes;
      const last = win[win.length - 1].memoryBytes;
      if (typeof first !== "number" || typeof last !== "number" || first <= 0) return null;

      const delta = last - first;
      if (delta < minDelta) return null;

      // Require monotonic or mostly-increasing steps (avoid noisy single spike)
      let nonDecreasingSteps = 0;
      for (let i = 1; i < win.length; i++) {
        if ((win[i].memoryBytes || 0) >= (win[i - 1].memoryBytes || 0) * 0.98) {
          nonDecreasingSteps++;
        }
      }
      if (nonDecreasingSteps < Math.ceil((win.length - 1) * 0.75)) return null;

      return {
        ruleId: this.id,
        dedupKey: `${ctx.serviceId}::${this.id}`,
        title: `Potential Memory Leak (+${fmtMb(delta)}) in ${ctx.serviceName || ctx.serviceId}`,
        description: `Memory grew from ${fmtMb(first)} to ${fmtMb(last)} across ${win.length} samples. Classified as a potential memory leak (requires heap verification before confirming).`,
        category: this.category,
        severity: SEVERITY.MEDIUM,
        confidence: "medium",
        serviceId: ctx.serviceId,
        serviceName: ctx.serviceName,
        endpoint: "process-resources",
        httpStatus: null,
        timestampMs: win[win.length - 1].ts || Date.now(),
        errorMessage: null,
        evidence: [
          { type: "fact", label: "Baseline Sample", value: fmtMb(first) },
          { type: "fact", label: "Latest Sample", value: fmtMb(last) },
          { type: "fact", label: "Net Growth", value: `+${fmtMb(delta)} over ${win.length} samples` }
        ],
        possibleCauses: [
          "Normal warm-up/caching after startup or compilation.",
          "Potential memory leak from retained event listeners, timers, or unbounded arrays/closures."
        ],
        investigationAreas: ["Event listeners / SSE / Socket cleanup", "Global caches & arrays", "Node --inspect heap snapshot"],
        suggestions: [
          "Monitor whether memory stabilizes after warm-up or keeps growing monotonically.",
          "Inspect long-lived Maps, arrays, and event emitter subscriptions for cleanup on disconnect."
        ]
      };
    }
  },
  {
    id: "health.sustained-high-cpu",
    name: "Sustained High CPU Usage",
    category: "service-health",
    severity: SEVERITY.HIGH,
    confidence: "high",
    evidenceRequirements: ["Consecutive CPU % samples >= highCpuPct across sustainedSamples"],
    evaluate(ctx) {
      if (ctx.eventType !== "resource-sample" || !ctx.resourceWindow) return null;
      const cfg = ctx.settings?.resources || {};
      const minSamples = cfg.sustainedSamples || 3;
      const threshold = cfg.highCpuPct || 85;
      const samples = ctx.resourceWindow;
      if (samples.length < minSamples) return null;

      const tail = samples.slice(-minSamples);
      if (!tail.every(s => typeof s.cpuPct === "number" && s.cpuPct >= threshold)) return null;

      const latest = tail[tail.length - 1];
      return {
        ruleId: this.id,
        dedupKey: `${ctx.serviceId}::${this.id}`,
        title: `Sustained High CPU (${Math.round(latest.cpuPct)}%) in ${ctx.serviceName || ctx.serviceId}`,
        description: `Process tree CPU stayed at or above ${threshold}% for ${minSamples} consecutive samples.`,
        category: this.category,
        severity: SEVERITY.HIGH,
        confidence: "high",
        serviceId: ctx.serviceId,
        serviceName: ctx.serviceName,
        endpoint: "process-resources",
        httpStatus: null,
        timestampMs: latest.ts || Date.now(),
        errorMessage: null,
        evidence: [
          { type: "fact", label: "Latest CPU %", value: `${Math.round(latest.cpuPct * 10) / 10}%` },
          { type: "fact", label: "Threshold", value: `${threshold}%` },
          { type: "fact", label: "Consecutive Samples", value: `${tail.length} samples` }
        ],
        possibleCauses: [
          "Tight synchronous loop, heavy regex/JSON parsing, or active compilation.",
          "Repeated polling or nodemon file-watch loop restarting continuously."
        ],
        investigationAreas: ["Hot CPU paths / synchronous loops", "File watcher restarts", "Heavy request handlers"],
        suggestions: [
          "Check if a build or compiler task is actively running.",
          "Inspect logs for tight loops, excessive request traffic, or repeated restarts."
        ]
      };
    }
  },
  {
    id: "health.healthcheck-failure",
    name: "Health Check Endpoint Failure",
    category: "service-health",
    severity: SEVERITY.CRITICAL,
    confidence: "high",
    evidenceRequirements: ["Request to /health* failed (>= 500 or network error)"],
    evaluate(ctx) {
      const ev = ctx.event;
      if (!ev || ctx.eventType !== "api") return null;
      if (!/\/health(?:\/|$|\?)/i.test(ev.path || "")) return null;
      if (!ev.isFailed && (ev.statusCode || 0) < 500) return null;

      const endpoint = `${ev.method} ${ev.normalizedEndpoint || ev.path}`;
      return {
        ruleId: this.id,
        dedupKey: `${ev.serviceId}::${this.id}::${endpoint}`,
        title: `Health Check Failed (${ev.statusCode ?? "ERR"}) in ${ev.serviceName || ev.serviceId}`,
        description: `Health check endpoint ${endpoint} failed.`,
        category: this.category,
        severity: SEVERITY.CRITICAL,
        confidence: "high",
        serviceId: ev.serviceId,
        serviceName: ev.serviceName,
        endpoint,
        httpStatus: ev.statusCode ?? null,
        timestampMs: ev.startTimeMs,
        errorMessage: ev.errorMessage || null,
        evidence: [
          { type: "fact", label: "Health Endpoint", value: endpoint },
          { type: "fact", label: "Status", value: String(ev.statusCode ?? "Network Failure") }
        ],
        possibleCauses: [
          "Service dependency (database/cache) check inside readiness probe failed.",
          "Service is shutting down or unreachable."
        ],
        investigationAreas: ["Health/readiness handler", "Database connectivity", "Service console logs"],
        suggestions: [
          "Inspect the readiness/health endpoint implementation and dependency status.",
          "Check database connection logs in this service."
        ]
      };
    }
  },
  {
    id: "health.unhandled-exception-log",
    name: "Unhandled Runtime Error in Logs",
    category: "service-health",
    severity: SEVERITY.HIGH,
    confidence: "high",
    evidenceRequirements: ["Console log matching unhandled error / runtime crash signature"],
    evaluate(ctx) {
      if (ctx.eventType !== "log" || !ctx.logLine) return null;
      const clean = ctx.logLine.clean || "";
      if (!UNHANDLED_ERR_RE.test(clean)) return null;

      return {
        ruleId: this.id,
        dedupKey: `${ctx.serviceId}::${this.id}`,
        title: `Unhandled Error Logged in ${ctx.serviceName || ctx.serviceId}`,
        description: `Service logs recorded an unhandled exception or fatal runtime error.`,
        category: this.category,
        severity: /FATAL ERROR|Out of memory|EADDRINUSE/i.test(clean) ? SEVERITY.CRITICAL : SEVERITY.HIGH,
        confidence: "high",
        serviceId: ctx.serviceId,
        serviceName: ctx.serviceName,
        endpoint: "runtime-logs",
        httpStatus: null,
        timestampMs: ctx.logLine.ts || Date.now(),
        errorMessage: clean,
        evidence: [
          { type: "fact", label: "Log Entry", value: clean }
        ],
        possibleCauses: [
          "Uncaught synchronous error or rejected Promise without .catch()/try-catch.",
          "Port conflict or missing module dependency."
        ],
        investigationAreas: ["Stack trace in console logs", "Async error handling", "Port / module resolution"],
        suggestions: [
          "Inspect the full stack trace in the service's Logs tab around this timestamp.",
          "Ensure async routes and promises handle errors cleanly."
        ]
      };
    }
  }
];

module.exports = {
  UNHANDLED_ERR_RE,
  rules
};
