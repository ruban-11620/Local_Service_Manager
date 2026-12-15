"use strict";

const { SEVERITY } = require("../utils/severity");

function fmtBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const rules = [
  {
    id: "size.large-response-payload",
    name: "Unusually Large API Response",
    category: "response-size",
    severity: SEVERITY.MEDIUM,
    confidence: "high",
    evidenceRequirements: ["responseSizeBytes >= settings.responseSize.largeResponseBytes"],
    evaluate(ctx) {
      const ev = ctx.event;
      if (!ev || ctx.eventType !== "api") return null;
      const limit = ctx.settings?.responseSize?.largeResponseBytes || 512 * 1024;
      const sz = Number(ev.responseSizeBytes || 0);
      if (sz < limit) return null;

      const endpoint = `${ev.method} ${ev.normalizedEndpoint || ev.path}`;
      const isVeryLarge = sz >= limit * 4;
      return {
        ruleId: this.id,
        dedupKey: `${ev.serviceId}::${this.id}::${endpoint}`,
        title: `Large Response Payload (${fmtBytes(sz)}) on ${endpoint}`,
        description: `${endpoint} returned ${fmtBytes(sz)}, exceeding the configured ${fmtBytes(limit)} threshold.`,
        category: this.category,
        severity: isVeryLarge ? SEVERITY.HIGH : SEVERITY.MEDIUM,
        confidence: "high",
        serviceId: ev.serviceId,
        serviceName: ev.serviceName,
        endpoint,
        httpStatus: ev.statusCode ?? null,
        timestampMs: ev.startTimeMs,
        errorMessage: null,
        evidence: [
          { type: "fact", label: "Response Size", value: `${fmtBytes(sz)} (${sz} bytes)` },
          { type: "fact", label: "Threshold", value: fmtBytes(limit) },
          { type: "fact", label: "Content-Type", value: ev.responseContentType || "Not set" }
        ],
        possibleCauses: [
          "Endpoint returns an unbounded list without pagination.",
          "Database projection returns full documents or embedded blobs instead of required fields.",
          "Response compression is skipped or disabled."
        ],
        investigationAreas: ["Query pagination (limit/skip/cursor)", "Field projection ($project / .select())", "Response compression middleware"],
        suggestions: [
          "Consider pagination if the endpoint returns list collections.",
          "Inspect unnecessary fields and review aggregation/projection logic.",
          "Verify response payload size is expected for this endpoint."
        ]
      };
    }
  },
  {
    id: "size.large-request-payload",
    name: "Large Request Payload",
    category: "response-size",
    severity: SEVERITY.LOW,
    confidence: "medium",
    evidenceRequirements: ["requestSizeBytes >= settings.responseSize.largeRequestBytes"],
    evaluate(ctx) {
      const ev = ctx.event;
      if (!ev || ctx.eventType !== "api") return null;
      const limit = ctx.settings?.responseSize?.largeRequestBytes || 256 * 1024;
      const sz = Number(ev.requestSizeBytes || 0);
      if (!ev.requestSizeBytes || sz < limit) return null;

      const endpoint = `${ev.method} ${ev.normalizedEndpoint || ev.path}`;
      return {
        ruleId: this.id,
        dedupKey: `${ev.serviceId}::${this.id}::${endpoint}`,
        title: `Large Request Payload (${fmtBytes(sz)}) on ${endpoint}`,
        description: `Incoming request to ${endpoint} sent ${fmtBytes(sz)}, exceeding ${fmtBytes(limit)}.`,
        category: this.category,
        severity: SEVERITY.LOW,
        confidence: "medium",
        serviceId: ev.serviceId,
        serviceName: ev.serviceName,
        endpoint,
        httpStatus: ev.statusCode ?? null,
        timestampMs: ev.startTimeMs,
        errorMessage: null,
        evidence: [
          { type: "fact", label: "Measured Request Size", value: `${fmtBytes(sz)} (${sz} bytes)` },
          { type: "fact", label: "Threshold", value: fmtBytes(limit) }
        ],
        possibleCauses: [
          "Large JSON payload, base64-encoded file, or bulk batch sent in a single request."
        ],
        investigationAreas: ["Frontend payload serialization", "File upload endpoint separation", "Express body parser limit"],
        suggestions: [
          "Review whether base64 blobs or unneeded fields are included in JSON requests.",
          "Use multipart streaming or chunked uploads for binary attachments."
        ]
      };
    }
  }
];

module.exports = {
  rules
};
