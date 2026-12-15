"use strict";

const { percentile, computeStats } = require("../api-monitor/diagnostics");

class LatencyAnalyzer {
  analyzeEndpoint(event, serviceEvents, latencySettings) {
    if (!event) return null;
    const th = latencySettings || { normalMaxMs: 300, moderateMaxMs: 1000, slowMaxMs: 3000 };
    const key = `${event.method} ${event.normalizedEndpoint || event.path}`;
    const cutoff = Date.now() - 15 * 60_000;
    const peers = (serviceEvents || []).filter(e =>
      `${e.method} ${e.normalizedEndpoint || e.path}` === key &&
      (e.startTimeMs || 0) >= cutoff
    );

    if (peers.length === 0) {
      return {
        endpoint: key,
        count: 0,
        avgMs: null,
        p50Ms: null,
        p95Ms: null,
        p99Ms: null,
        slowCount: 0
      };
    }

    const durations = peers.map(p => Number(p.durationMs || 0)).sort((a, b) => a - b);
    const sum = durations.reduce((acc, d) => acc + d, 0);
    const slowCount = durations.filter(d => d >= th.moderateMaxMs).length;

    return {
      endpoint: key,
      count: peers.length,
      avgMs: Math.round((sum / peers.length) * 100) / 100,
      p50Ms: percentile(durations, 50),
      p95Ms: percentile(durations, 95),
      p99Ms: percentile(durations, 99),
      slowCount
    };
  }

  summarizeService(serviceEvents, settings, windowMs = 300_000) {
    const lat = settings?.latency || { normalMaxMs: 300, moderateMaxMs: 1000, slowMaxMs: 3000 };
    const largeBytes = settings?.responseSize?.largeResponseBytes || 512 * 1024;
    return computeStats(serviceEvents || [], windowMs, {
      thresholds: {
        normalMaxMs: lat.normalMaxMs,
        moderateMaxMs: lat.moderateMaxMs,
        slowMaxMs: lat.slowMaxMs,
        largePayloadBytes: largeBytes
      }
    });
  }
}

module.exports = {
  LatencyAnalyzer
};
