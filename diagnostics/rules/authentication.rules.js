"use strict";

const { SEVERITY } = require("../utils/severity");

const AUTH_LOG_RE = /\b(?:jwt\s*expired|invalid\s+(?:token|signature)|unauthorized|token\s+expired|authentication\s+failed|invalid\s+credentials|csrf\s+token\s+mismatch|missing\s+access\s+key)\b/i;

const rules = [
  {
    id: "auth.repeated-401-403-spike",
    name: "Repeated Authentication / Authorization Failures",
    category: "authentication",
    severity: SEVERITY.HIGH,
    confidence: "medium",
    evidenceRequirements: ["Multiple 401/403 responses within recent window"],
    evaluate(ctx) {
      const ev = ctx.event;
      if (!ev || ctx.eventType !== "api") return null;
      if (ev.statusCode !== 401 && ev.statusCode !== 403) return null;

      const recent = (ctx.serviceEvents || []).filter(e =>
        (e.statusCode === 401 || e.statusCode === 403) &&
        ((ev.startTimeMs || 0) - (e.startTimeMs || 0)) <= 60_000 &&
        ((ev.startTimeMs || 0) - (e.startTimeMs || 0)) >= 0
      );
      if (recent.length < 3) return null;

      const endpoint = `${ev.method} ${ev.normalizedEndpoint || ev.path}`;
      return {
        ruleId: this.id,
        dedupKey: `${ev.serviceId}::${this.id}`,
        title: `Repeated HTTP ${ev.statusCode} Auth Failures (${recent.length} in 60s)`,
        description: `Detected ${recent.length} HTTP 401/403 responses in ${ev.serviceName || ev.serviceId} within 60 seconds, indicating a potential token, header, or session issue rather than an isolated auth probe.`,
        category: this.category,
        severity: SEVERITY.HIGH,
        confidence: "medium",
        serviceId: ev.serviceId,
        serviceName: ev.serviceName,
        endpoint,
        httpStatus: ev.statusCode,
        timestampMs: ev.startTimeMs,
        errorMessage: ev.errorMessage || null,
        evidence: [
          { type: "fact", label: "401/403 Count (60s)", value: `${recent.length} responses` },
          { type: "fact", label: "Latest Endpoint", value: endpoint },
          { type: "fact", label: "Latest Status", value: String(ev.statusCode) }
        ],
        possibleCauses: [
          "Session or JWT token expired and refresh flow did not renew it.",
          "Missing Authorization, access-key, or x-csrf-token header from frontend.",
          "Permission/role configuration mismatch in centralized auth service."
        ],
        investigationAreas: ["Authentication middleware", "Token verification / JWT secret alignment", "Frontend auth interceptor header injection"],
        suggestions: [
          "Inspect authentication middleware and verify token validation.",
          "Check token expiry, issuer/secret configuration, and frontend authorization headers."
        ]
      };
    }
  },
  {
    id: "auth.log-token-error",
    name: "Authentication Error in Service Logs",
    category: "authentication",
    severity: SEVERITY.MEDIUM,
    confidence: "medium",
    evidenceRequirements: ["Console log line matching auth/JWT failure pattern"],
    evaluate(ctx) {
      if (ctx.eventType !== "log" || !ctx.logLine) return null;
      const line = ctx.logLine.clean || "";
      if (!AUTH_LOG_RE.test(line)) return null;
      return {
        ruleId: this.id,
        dedupKey: `${ctx.serviceId}::${this.id}`,
        title: `Authentication / Token Error Logged in ${ctx.serviceName || ctx.serviceId}`,
        description: `Service console emitted an authentication or token validation failure.`,
        category: this.category,
        severity: SEVERITY.MEDIUM,
        confidence: "medium",
        serviceId: ctx.serviceId,
        serviceName: ctx.serviceName,
        endpoint: "service-logs",
        httpStatus: null,
        timestampMs: ctx.logLine.ts || Date.now(),
        errorMessage: line,
        evidence: [
          { type: "fact", label: "Matched Log Line", value: line }
        ],
        possibleCauses: [
          "Expired or malformed JWT token received by middleware.",
          "Mismatch in token signing key or access-key configuration between services."
        ],
        investigationAreas: ["JWT/Session middleware", "Service-to-service access key headers", "CSRF middleware"],
        suggestions: [
          "Verify token signing keys and ACCESS_KEY/SECRET_KEY parity across services.",
          "Check client token refresh handling on expired sessions."
        ]
      };
    }
  }
];

module.exports = {
  rules
};
