"use strict";

const { collectCorrelatedLogs, collectRelatedApiEvents, extractStackTraces } = require("./utils/correlation");
const { redactText, sanitizeEvidenceList } = require("./utils/redaction");

class EvidenceCollector {
  collect({ event, logLine, service, serviceEvents, settings }) {
    const windowMs = settings?.logWindowMs || 5000;
    const logMeta = service?.logMeta || [];

    const anchor = event || {
      requestId: "",
      timestampMs: logLine?.ts || Date.now(),
      startTimeMs: logLine?.ts || Date.now(),
      endTimeMs: logLine?.ts || Date.now()
    };

    const relatedLogs = collectCorrelatedLogs(anchor, logMeta, windowMs, 20);
    const relatedApiEvents = collectRelatedApiEvents(event || anchor, serviceEvents || [], 15_000, 12);
    const stackLines = extractStackTraces(relatedLogs, 12);

    const extraFacts = [];
    if (event) {
      if (event.requestId) {
        extraFacts.push({ type: "fact", label: "Request ID", value: event.requestId });
      }
      if (event.ttfbMs !== null && event.ttfbMs !== undefined) {
        extraFacts.push({ type: "fact", label: "Server TTFB", value: `${event.ttfbMs}ms` });
      }
      if (event.responseSizeBytes != null) {
        extraFacts.push({ type: "fact", label: "Response Size", value: `${event.responseSizeBytes} bytes` });
      }
      if (event.frontendTrace) {
        const ft = event.frontendTrace;
        if (ft.component && ft.component !== "Unknown") {
          extraFacts.push({ type: "fact", label: "Frontend Component", value: ft.component });
        }
        if (ft.sourceFile) {
          extraFacts.push({
            type: "fact",
            label: "Frontend Source",
            value: `${ft.sourceFile}${ft.line ? `:${ft.line}` : ""}${ft.column ? `:${ft.column}` : ""}`
          });
        } else {
          extraFacts.push({ type: "fact", label: "Frontend Source Mapping", value: "Unavailable (not mapped)" });
        }
      }
      if (event.errorSnippet) {
        extraFacts.push({
          type: "fact",
          label: "Error Snippet",
          value: redactText(JSON.stringify(event.errorSnippet), 500)
        });
      }
    }

    const exactLogCount = relatedLogs.filter(l => l.matchType === "request-id").length;
    const approxLogCount = relatedLogs.filter(l => l.matchType === "timestamp-approx").length;
    if (exactLogCount > 0) {
      extraFacts.push({ type: "fact", label: "Log Correlation", value: `${exactLogCount} log(s) matched by exact Request ID` });
    } else if (approxLogCount > 0) {
      extraFacts.push({
        type: "fact",
        label: "Log Correlation",
        value: `${approxLogCount} log(s) matched by approximate timestamp (±${Math.round(windowMs / 1000)}s)`,
        approximate: true
      });
    }

    if (stackLines.length > 0) {
      extraFacts.push({
        type: "fact",
        label: "Stack Lines Observed",
        value: stackLines.slice(0, 4).join(" | "),
        approximate: exactLogCount === 0
      });
    }

    return {
      extraFacts: sanitizeEvidenceList(extraFacts),
      relatedLogs,
      relatedApiEvents,
      stackLines
    };
  }
}

module.exports = {
  EvidenceCollector
};
