"use strict";

const { SEVERITY } = require("../utils/severity");

const DB_ERROR_RE = /\b(?:MongoServerError|MongoNetworkError|MongooseServerSelectionError|MongooseError|buffering timed out|ECONNREFUSED\b.*(?:27017|6379|1433|5432)|IndexOptionsConflict|Topology is closed|Redis.*(?:ECONNREFUSED|unavailable|timeout)|SequelizeConnectionError|RequestError.*MSSQL|ECONNRESET)\b/i;

const rules = [
  {
    id: "db.connection-or-query-error",
    name: "Database / Cache Error Detected",
    category: "database",
    severity: SEVERITY.CRITICAL,
    confidence: "high",
    evidenceRequirements: ["Log line or API error matching DB/Redis exception pattern"],
    evaluate(ctx) {
      let matchedText = null;
      let endpoint = "database";
      let httpStatus = null;
      let ts = Date.now();

      if (ctx.eventType === "log" && ctx.logLine) {
        const clean = ctx.logLine.clean || "";
        if (DB_ERROR_RE.test(clean)) {
          matchedText = clean;
          ts = ctx.logLine.ts || ts;
        }
      } else if (ctx.eventType === "api" && ctx.event) {
        const ev = ctx.event;
        const msg = `${ev.errorMessage || ""} ${ev.errorSnippet ? JSON.stringify(ev.errorSnippet) : ""}`;
        if (DB_ERROR_RE.test(msg)) {
          matchedText = ev.errorMessage || msg;
          endpoint = `${ev.method} ${ev.normalizedEndpoint || ev.path}`;
          httpStatus = ev.statusCode ?? null;
          ts = ev.startTimeMs || ts;
        }
      }

      if (!matchedText) return null;
      const isIndexConflict = /IndexOptionsConflict/i.test(matchedText);
      const isRedisWarn = /redis.*unavailable|Redis URL not configured/i.test(matchedText);

      return {
        ruleId: this.id,
        dedupKey: `${ctx.serviceId}::${this.id}::${isIndexConflict ? "index" : isRedisWarn ? "redis" : "conn"}`,
        title: isIndexConflict
          ? `MongoDB Index Conflict in ${ctx.serviceName || ctx.serviceId}`
          : isRedisWarn
          ? `Redis Unavailable / Degraded in ${ctx.serviceName || ctx.serviceId}`
          : `Database Error in ${ctx.serviceName || ctx.serviceId}`,
        description: `Observed database or cache error pattern in ${ctx.serviceName || ctx.serviceId}.`,
        category: this.category,
        severity: isRedisWarn || isIndexConflict ? SEVERITY.MEDIUM : SEVERITY.CRITICAL,
        confidence: "high",
        serviceId: ctx.serviceId,
        serviceName: ctx.serviceName,
        endpoint,
        httpStatus,
        timestampMs: ts,
        errorMessage: matchedText,
        evidence: [
          { type: "fact", label: "Observed DB/Cache Pattern", value: matchedText }
        ],
        possibleCauses: isIndexConflict
          ? [
              "An existing MongoDB index has different options than the Mongoose schema definition.",
              "Schema index definition changed without migrating the existing collection index."
            ]
          : isRedisWarn
          ? [
              "Redis server is not running locally or REDIS_URL is unset/misconfigured."
            ]
          : [
              "Database server is unreachable, connection string is invalid, or authentication failed.",
              "Connection pool exhausted or query exceeded server selection/socket timeout."
            ],
        investigationAreas: ["Database connection config (config.env / secrets)", "Database & Redis process status", "Mongoose / query timeout and pool settings"],
        suggestions: isIndexConflict
          ? [
              "Inspect the conflicting index name in MongoDB and align schema index options or run index audit scripts."
            ]
          : isRedisWarn
          ? [
              "Start local Redis (or set REDIS_URL / degraded mode intentionally if caching is optional in dev)."
            ]
          : [
              "Inspect database connection configuration and credentials.",
              "Verify MongoDB/SQL/Redis availability and network reachability.",
              "Review connection pool limits, timeouts, and long-running queries."
            ]
      };
    }
  }
];

module.exports = {
  DB_ERROR_RE,
  rules
};
