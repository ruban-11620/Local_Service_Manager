"use strict";

const { SEVERITY } = require("../utils/severity");

const rules = [
  {
    id: "latency.slow-api-response",
    name: "Slow or Critical API Latency",
    category: "latency",
    severity: SEVERITY.HIGH,
    confidence: "high",
    evidenceRequirements: ["durationMs >= thresholds.moderateMaxMs"],
    evaluate(ctx) {
      const ev = ctx.event;
      if (!ev || ctx.eventType !== "api") return null;
      const th = ctx.settings?.latency || { normalMaxMs: 300, moderateMaxMs: 1000, slowMaxMs: 3000 };
      if (typeof ev.durationMs !== "number" || ev.durationMs < th.moderateMaxMs) return null;

      const isCritical = ev.durationMs >= th.slowMaxMs;
      const endpoint = `${ev.method} ${ev.normalizedEndpoint || ev.path}`;
      const evidence = [
        { type: "fact", label: "Total Duration", value: `${ev.durationMs}ms` },
        { type: "fact", label: "Configured Threshold", value: isCritical ? `>= ${th.slowMaxMs}ms (Critical)` : `>= ${th.moderateMaxMs}ms (Slow)` }
      ];
      if (typeof ev.ttfbMs === "number") {
        evidence.push({ type: "fact", label: "Server TTFB", value: `${ev.ttfbMs}ms` });
      }
      if (typeof ev.transferMs === "number") {
        evidence.push({ type: "fact", label: "Response Write Time", value: `${ev.transferMs}ms` });
      }
      if (ctx.latencySummary && ctx.latencySummary.p95Ms !== null) {
        evidence.push({
          type: "fact",
          label: "Endpoint Rolling Stats",
          value: `Avg ${ctx.latencySummary.avgMs}ms, P95 ${ctx.latencySummary.p95Ms}ms (${ctx.latencySummary.count} calls)`
        });
      }

      const ttfbDominant = typeof ev.ttfbMs === "number" && ev.durationMs > 0 && (ev.ttfbMs / ev.durationMs) >= 0.7;
      const causes = ttfbDominant
        ? [
            "Time was spent before the first byte was sent (controller logic, DB query, or downstream HTTP call).",
            "Missing database index or unoptimized aggregation pipeline."
          ]
        : [
            "Slow backend processing, synchronous CPU work, or large response serialization/transfer."
          ];

      return {
        ruleId: this.id,
        dedupKey: `${ev.serviceId}::${this.id}::${endpoint}`,
        title: `${isCritical ? "Critical" : "Slow"} API Latency (${Math.round(ev.durationMs)}ms) on ${endpoint}`,
        description: `${endpoint} took ${ev.durationMs}ms (threshold ${isCritical ? th.slowMaxMs : th.moderateMaxMs}ms). Internal DB/function timings are not instrumented unless logged.`,
        category: this.category,
        severity: isCritical ? SEVERITY.CRITICAL : SEVERITY.HIGH,
        confidence: "high",
        serviceId: ev.serviceId,
        serviceName: ev.serviceName,
        endpoint,
        httpStatus: ev.statusCode ?? null,
        timestampMs: ev.startTimeMs,
        errorMessage: null,
        evidence,
        possibleCauses: causes,
        investigationAreas: ["Database queries & indexes", "Outbound HTTP calls", "Synchronous JSON/CPU processing", "Response payload size"],
        suggestions: [
          "Review database query performance and indexes used by this endpoint.",
          "Check external or inter-service HTTP calls invoked by the route handler.",
          "Inspect synchronous operations and response serialization."
        ]
      };
    }
  }
];

module.exports = {
  rules
};
