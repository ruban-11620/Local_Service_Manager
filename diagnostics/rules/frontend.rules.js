"use strict";

const { SEVERITY } = require("../utils/severity");

const rules = [
  {
    id: "pattern.duplicate-api-calls",
    name: "Potential Duplicate API Request Pattern",
    category: "frontend",
    severity: SEVERITY.MEDIUM,
    confidence: "medium",
    evidenceRequirements: ["2+ matching normalized calls within duplicateWindowMs"],
    evaluate(ctx) {
      if (ctx.eventType !== "pattern" || !ctx.pattern || ctx.pattern.kind !== "duplicate") return null;
      const d = ctx.pattern;
      const endpoint = `${d.method} ${d.endpoint}`;
      const breakdown = Object.entries(d.byComponent || {})
        .map(([comp, cnt]) => `${comp}: ${cnt}`)
        .join(", ");

      return {
        ruleId: this.id,
        dedupKey: `${ctx.serviceId}::${this.id}::${endpoint}`,
        title: `Potential Duplicate Requests (${d.totalCalls} calls) to ${endpoint}`,
        description: `Detected ${d.totalCalls} identical/near-identical calls to ${endpoint} within ${Math.round((ctx.settings?.patterns?.duplicateWindowMs || 10000) / 1000)}s. Repeated requests are not automatically bugs; review whether calls are intentional.`,
        category: this.category,
        severity: d.totalCalls >= 5 ? SEVERITY.HIGH : SEVERITY.MEDIUM,
        confidence: "medium",
        serviceId: ctx.serviceId,
        serviceName: ctx.serviceName,
        endpoint,
        httpStatus: null,
        timestampMs: d.lastSeenMs || Date.now(),
        errorMessage: null,
        evidence: [
          { type: "fact", label: "Burst Call Count", value: `${d.totalCalls} matching requests` },
          { type: "fact", label: "Component Breakdown", value: breakdown || "Unknown (frontend observer not attached)" },
          { type: "fact", label: "Sample URL", value: d.sampleUrl || d.endpoint }
        ],
        possibleCauses: d.possibleReasons || [
          "Duplicate RxJS subscriptions or missing shareReplay.",
          "Multiple components requesting the same endpoint independently.",
          "Repeated lifecycle initialization (ngOnInit / effect re-run)."
        ],
        investigationAreas: ["Angular component ngOnInit / subscriptions", "Shared service caching (shareReplay)", "Change detection / signal effects"],
        suggestions: [
          "Inspect Angular subscriptions and unsubscribe/shareReplay usage.",
          "Check lifecycle hooks for repeated initialization.",
          "Consider caching frequently requested reference data in a shared service."
        ]
      };
    }
  },
  {
    id: "pattern.high-frequency-endpoint",
    name: "Excessive Endpoint Request Frequency",
    category: "frontend",
    severity: SEVERITY.MEDIUM,
    confidence: "medium",
    evidenceRequirements: ["Endpoint call count >= highFrequencyCount in highFrequencyWindowMs"],
    evaluate(ctx) {
      if (ctx.eventType !== "pattern" || !ctx.pattern || ctx.pattern.kind !== "high-frequency") return null;
      const p = ctx.pattern;
      const endpoint = `${p.method} ${p.endpoint}`;
      return {
        ruleId: this.id,
        dedupKey: `${ctx.serviceId}::${this.id}::${endpoint}`,
        title: `High Request Frequency (${p.count} calls/${Math.round(p.windowMs / 1000)}s) on ${endpoint}`,
        description: `${endpoint} received ${p.count} calls within ${Math.round(p.windowMs / 1000)} seconds.`,
        category: this.category,
        severity: SEVERITY.MEDIUM,
        confidence: "medium",
        serviceId: ctx.serviceId,
        serviceName: ctx.serviceName,
        endpoint,
        httpStatus: null,
        timestampMs: p.lastSeenMs || Date.now(),
        errorMessage: null,
        evidence: [
          { type: "fact", label: "Observed Frequency", value: `${p.count} calls in ${Math.round(p.windowMs / 1000)}s` }
        ],
        possibleCauses: [
          "Polling interval is tight, or an effect/event loop re-triggers API calls.",
          "Retry loop or fan-out across table rows/components."
        ],
        investigationAreas: ["Polling timers", "RxJS retry/switchMap chains", "Batching vs per-item calls"],
        suggestions: [
          "Check duplicate HTTP requests or tight polling intervals.",
          "Consider debouncing user-driven queries or batching item lookups."
        ]
      };
    }
  },
  {
    id: "pattern.rising-failure-rate",
    name: "Elevated Endpoint Failure Rate",
    category: "api-failure",
    severity: SEVERITY.HIGH,
    confidence: "high",
    evidenceRequirements: ["Endpoint failure rate >= failureRateThresholdPct with >= failureRateMinRequests"],
    evaluate(ctx) {
      if (ctx.eventType !== "pattern" || !ctx.pattern || ctx.pattern.kind !== "failure-rate") return null;
      const p = ctx.pattern;
      const endpoint = `${p.method} ${p.endpoint}`;
      return {
        ruleId: this.id,
        dedupKey: `${ctx.serviceId}::${this.id}::${endpoint}`,
        title: `High Failure Rate (${p.failurePct}%) on ${endpoint}`,
        description: `${p.failedCount} of ${p.totalCount} recent requests to ${endpoint} failed (${p.failurePct}%).`,
        category: this.category,
        severity: p.failurePct >= 60 ? SEVERITY.CRITICAL : SEVERITY.HIGH,
        confidence: "high",
        serviceId: ctx.serviceId,
        serviceName: ctx.serviceName,
        endpoint,
        httpStatus: p.latestStatus ?? null,
        timestampMs: p.lastSeenMs || Date.now(),
        errorMessage: null,
        evidence: [
          { type: "fact", label: "Failed / Total", value: `${p.failedCount} / ${p.totalCount} (${p.failurePct}%)` },
          { type: "fact", label: "Latest Status", value: String(p.latestStatus ?? "Unknown") }
        ],
        possibleCauses: [
          "Persistent regression, broken dependency, or misconfigured route affecting most callers."
        ],
        investigationAreas: ["Route controller & recent code changes", "Upstream dependency availability", "Validation contract"],
        suggestions: [
          "Inspect the individual failed request details and correlated backend logs.",
          "Verify dependencies and input contracts for this endpoint."
        ]
      };
    }
  }
];

module.exports = {
  rules
};
