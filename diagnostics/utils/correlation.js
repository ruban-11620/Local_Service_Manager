"use strict";

const { correlateLogs } = require("../../api-monitor/correlation");
const { redactText } = require("./redaction");

function collectCorrelatedLogs(eventOrAnchor, logMetaList, windowMs = 5000, maxLogs = 20) {
  if (!Array.isArray(logMetaList) || logMetaList.length === 0) return [];
  const anchor = eventOrAnchor || {};
  const matched = correlateLogs(
    {
      requestId: anchor.requestId || "",
      startTimeMs: anchor.startTimeMs || anchor.timestampMs || Date.now(),
      endTimeMs: anchor.endTimeMs || anchor.timestampMs || Date.now()
    },
    logMetaList,
    windowMs
  );
  return matched.slice(-maxLogs).map(entry => ({
    clean: redactText(entry.clean, 600),
    ts: entry.ts,
    matchType: entry.matchType
  }));
}

function collectRelatedApiEvents(anchor, serviceEvents, windowMs = 15_000, maxEvents = 12) {
  if (!Array.isArray(serviceEvents) || serviceEvents.length === 0) return [];
  const center = anchor?.startTimeMs || anchor?.timestampMs || Date.now();
  const norm = anchor?.normalizedEndpoint || null;
  const start = center - windowMs;
  const end = center + windowMs;

  const related = [];
  for (let i = serviceEvents.length - 1; i >= 0; i--) {
    const ev = serviceEvents[i];
    if (!ev) continue;
    const sameId = anchor?.id && ev.id === anchor.id;
    const sameEndpoint = norm && ev.normalizedEndpoint === norm;
    const inWindow = (ev.startTimeMs || 0) >= start && (ev.startTimeMs || 0) <= end;
    if (sameId || sameEndpoint || inWindow) {
      related.push({
        id: ev.id,
        requestId: ev.requestId,
        method: ev.method,
        url: ev.url,
        statusCode: ev.statusCode,
        classification: ev.classification,
        durationMs: ev.durationMs,
        responseSizeBytes: ev.responseSizeBytes,
        startTimeMs: ev.startTimeMs,
        errorMessage: ev.errorMessage ? redactText(ev.errorMessage, 300) : null
      });
      if (related.length >= maxEvents) break;
    }
  }
  return related;
}

function extractStackTraces(logs, maxLines = 15) {
  if (!Array.isArray(logs) || logs.length === 0) return [];
  const stackLines = [];
  for (const entry of logs) {
    const line = typeof entry === "string" ? entry : (entry?.clean || "");
    if (/^\s*at\s+|Error:|TypeError:|ReferenceError:|Mongo\w*Error:|UnhandledPromiseRejection/i.test(line)) {
      stackLines.push(redactText(line, 400));
      if (stackLines.length >= maxLines) break;
    }
  }
  return stackLines;
}

module.exports = {
  correlateLogs,
  collectCorrelatedLogs,
  collectRelatedApiEvents,
  extractStackTraces
};
