"use strict";

const { detectDuplicates } = require("../api-monitor/diagnostics");

class PatternDetector {
  detectForEvent(event, serviceEvents, settings) {
    if (!event || !Array.isArray(serviceEvents) || serviceEvents.length === 0) return [];
    const patCfg = settings?.patterns || {};
    const dupWindowMs = patCfg.duplicateWindowMs || 10_000;
    const freqCount = patCfg.highFrequencyCount || 30;
    const freqWindowMs = patCfg.highFrequencyWindowMs || 60_000;
    const failPctThreshold = patCfg.failureRateThresholdPct || 25;
    const failMinReq = patCfg.failureRateMinRequests || 5;

    const now = event.startTimeMs || Date.now();
    const endpoint = event.normalizedEndpoint || event.path;
    const patterns = [];

    // 1. Duplicate calls in rolling window for this endpoint
    const recentWindowEvents = serviceEvents.filter(e => (now - (e.startTimeMs || 0)) <= dupWindowMs && (now - (e.startTimeMs || 0)) >= 0);
    const dups = detectDuplicates(recentWindowEvents, dupWindowMs);
    for (const d of dups) {
      if (d.method === event.method && d.endpoint === endpoint) {
        patterns.push({ kind: "duplicate", ...d });
      }
    }

    // 2. High frequency & rising failure rate in frequency window for this endpoint
    const endpointCalls = serviceEvents.filter(e =>
      e.method === event.method &&
      (e.normalizedEndpoint || e.path) === endpoint &&
      (now - (e.startTimeMs || 0)) <= freqWindowMs &&
      (now - (e.startTimeMs || 0)) >= 0
    );

    if (endpointCalls.length >= freqCount) {
      patterns.push({
        kind: "high-frequency",
        method: event.method,
        endpoint,
        count: endpointCalls.length,
        windowMs: freqWindowMs,
        lastSeenMs: now
      });
    }

    if (endpointCalls.length >= failMinReq) {
      const failedCalls = endpointCalls.filter(e => e.isFailed);
      const failurePct = Math.round((failedCalls.length / endpointCalls.length) * 100);
      if (failurePct >= failPctThreshold) {
        patterns.push({
          kind: "failure-rate",
          method: event.method,
          endpoint,
          failedCount: failedCalls.length,
          totalCount: endpointCalls.length,
          failurePct,
          latestStatus: event.statusCode ?? null,
          lastSeenMs: now
        });
      }
    }

    return patterns;
  }
}

module.exports = {
  PatternDetector
};
