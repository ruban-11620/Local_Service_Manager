const { normalizeApiMonitorConfig } = require("./event-store");

function percentile(sortedAsc, p) {
  if (!sortedAsc || sortedAsc.length === 0) return null;
  if (sortedAsc.length === 1) return Math.round(sortedAsc[0] * 100) / 100;
  const idx = (p / 100) * (sortedAsc.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  const val = sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * frac;
  return Math.round(val * 100) / 100;
}

function filterEventsByWindow(events, windowMs, now = Date.now()) {
  if (!Array.isArray(events) || events.length === 0) return [];
  if (!windowMs || windowMs === "all") return events;
  const ms = Number(windowMs);
  if (!Number.isFinite(ms) || ms <= 0) return events;
  const cutoff = now - ms;
  return events.filter(ev => (ev.startTimeMs || 0) >= cutoff);
}

function computeStats(events, windowMs = "all", config = null, now = Date.now()) {
  const cfg = normalizeApiMonitorConfig(config);
  const scoped = filterEventsByWindow(events, windowMs, now);
  const total = scoped.length;

  if (total === 0) {
    return {
      total: 0,
      successful: 0,
      redirect: 0,
      failed: 0,
      clientErrors: 0,
      serverErrors: 0,
      aborted: 0,
      networkErrors: 0,
      slow: 0,
      critical: 0,
      largePayloads: 0,
      avgDurationMs: null,
      maxDurationMs: null,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
      requestsPerMinute: null,
      failureRatePct: null,
      largestResponseBytes: null
    };
  }

  let successful = 0;
  let redirect = 0;
  let failed = 0;
  let clientErrors = 0;
  let serverErrors = 0;
  let aborted = 0;
  let networkErrors = 0;
  let slow = 0;
  let critical = 0;
  let largePayloads = 0;
  let sumDur = 0;
  let maxDur = 0;
  let largestResponseBytes = 0;
  let earliestTs = Infinity;
  let latestTs = 0;
  const durations = [];

  for (const ev of scoped) {
    if (ev.classification === "success") successful++;
    else if (ev.classification === "redirect") redirect++;
    else if (ev.classification === "client-error") { clientErrors++; failed++; }
    else if (ev.classification === "server-error") { serverErrors++; failed++; }
    else if (ev.classification === "aborted") { aborted++; failed++; }
    else if (ev.classification === "network-error") { networkErrors++; failed++; }

    const dur = typeof ev.durationMs === "number" ? ev.durationMs : 0;
    durations.push(dur);
    sumDur += dur;
    if (dur > maxDur) maxDur = dur;

    if (dur >= cfg.thresholds.moderateMaxMs) slow++;
    if (dur >= cfg.thresholds.slowMaxMs) critical++;

    const sz = typeof ev.responseSizeBytes === "number" ? ev.responseSizeBytes : 0;
    if (sz >= cfg.thresholds.largePayloadBytes) largePayloads++;
    if (sz > largestResponseBytes) largestResponseBytes = sz;

    if (ev.startTimeMs && ev.startTimeMs < earliestTs) earliestTs = ev.startTimeMs;
    if (ev.startTimeMs && ev.startTimeMs > latestTs) latestTs = ev.startTimeMs;
  }

  durations.sort((a, b) => a - b);

  let spanMinutes;
  if (typeof windowMs === "number" && windowMs > 0) {
    spanMinutes = Math.max(windowMs / 60_000, 1 / 60);
  } else {
    const spanMs = latestTs > earliestTs ? (latestTs - earliestTs) : 60_000;
    spanMinutes = Math.max(spanMs / 60_000, 1 / 60);
  }

  return {
    total,
    successful,
    redirect,
    failed,
    clientErrors,
    serverErrors,
    aborted,
    networkErrors,
    slow,
    critical,
    largePayloads,
    avgDurationMs: Math.round((sumDur / total) * 100) / 100,
    maxDurationMs: Math.round(maxDur * 100) / 100,
    p50Ms: percentile(durations, 50),
    p95Ms: percentile(durations, 95),
    p99Ms: percentile(durations, 99),
    requestsPerMinute: Math.round((total / spanMinutes) * 10) / 10,
    failureRatePct: Math.round((failed / total) * 1000) / 10,
    largestResponseBytes
  };
}

function stableQuerySignature(queryParams) {
  if (!queryParams || typeof queryParams !== "object") return "";
  const keys = Object.keys(queryParams).sort();
  if (keys.length === 0) return "";
  return keys.map(k => `${k}=${JSON.stringify(queryParams[k])}`).join("&");
}

function detectDuplicates(events, windowMs = 10_000) {
  if (!Array.isArray(events) || events.length < 2) return [];
  const groups = new Map();

  for (const ev of events) {
    const sig = `${ev.method} ${ev.normalizedEndpoint || ev.path}::${stableQuerySignature(ev.queryParams)}`;
    if (!groups.has(sig)) groups.set(sig, []);
    groups.get(sig).push(ev);
  }

  const warnings = [];
  for (const [sig, list] of groups.entries()) {
    if (list.length < 2) continue;
    list.sort((a, b) => (a.startTimeMs || 0) - (b.startTimeMs || 0));

    // Find bursts where consecutive calls happen within windowMs
    const burstEvents = [];
    for (let i = 0; i < list.length; i++) {
      const prev = i > 0 ? list[i - 1] : null;
      const next = i < list.length - 1 ? list[i + 1] : null;
      const closePrev = prev && ((list[i].startTimeMs || 0) - (prev.startTimeMs || 0)) <= windowMs;
      const closeNext = next && ((next.startTimeMs || 0) - (list[i].startTimeMs || 0)) <= windowMs;
      if (closePrev || closeNext) burstEvents.push(list[i]);
    }
    if (burstEvents.length < 2) continue;

    const byComponent = {};
    for (const ev of burstEvents) {
      const comp = ev.frontendTrace?.component && ev.frontendTrace.component !== "Unknown"
        ? ev.frontendTrace.component
        : "Unknown";
      byComponent[comp] = (byComponent[comp] || 0) + 1;
    }

    const componentCount = Object.keys(byComponent).filter(c => c !== "Unknown").length;
    const possibleReasons = [];
    if (componentCount > 1) {
      possibleReasons.push("Multiple components requesting the same endpoint");
      possibleReasons.push("Missing shared caching or state store");
    } else {
      possibleReasons.push("Duplicate RxJS subscriptions or missing shareReplay");
      possibleReasons.push("Repeated lifecycle initialization (ngOnInit / effect re-run)");
      possibleReasons.push("Repeated service calls on user interaction or polling");
    }

    const sample = burstEvents[burstEvents.length - 1];
    warnings.push({
      signature: sig,
      method: sample.method,
      endpoint: sample.normalizedEndpoint || sample.path,
      sampleUrl: sample.url,
      totalCalls: burstEvents.length,
      byComponent,
      lastSeenMs: sample.startTimeMs,
      possibleReasons,
      advisory: "Diagnostic warning: repeated calls may be intentional (pagination, refresh) or redundant."
    });
  }

  warnings.sort((a, b) => b.totalCalls - a.totalCalls || (b.lastSeenMs || 0) - (a.lastSeenMs || 0));
  return warnings.slice(0, 25);
}

function investigateLatency(event, allServiceEvents, relatedLogs = [], config = null) {
  if (!event) return null;
  const cfg = normalizeApiMonitorConfig(config);
  const endpointKey = `${event.method} ${event.normalizedEndpoint || event.path}`;
  const peers = (allServiceEvents || []).filter(e => `${e.method} ${e.normalizedEndpoint || e.path}` === endpointKey);
  const durations = peers.map(p => Number(p.durationMs || 0)).sort((a, b) => a - b);

  const avgMs = durations.length > 0
    ? Math.round((durations.reduce((s, d) => s + d, 0) / durations.length) * 100) / 100
    : null;
  const p50Ms = percentile(durations, 50);
  const p95Ms = percentile(durations, 95);
  const maxMs = durations.length > 0 ? durations[durations.length - 1] : null;
  const similarSlow = peers
    .filter(p => p.id !== event.id && (p.durationMs || 0) >= cfg.thresholds.moderateMaxMs)
    .slice(-5)
    .reverse()
    .map(p => ({
      id: p.id,
      requestId: p.requestId,
      statusCode: p.statusCode,
      durationMs: p.durationMs,
      responseSizeBytes: p.responseSizeBytes,
      startTimeMs: p.startTimeMs
    }));

  const recommendations = [];
  if (typeof event.ttfbMs === "number" && typeof event.durationMs === "number" && event.durationMs > 0) {
    const ttfbRatio = event.ttfbMs / event.durationMs;
    if (ttfbRatio >= 0.7 && event.durationMs >= cfg.thresholds.moderateMaxMs) {
      recommendations.push("Majority of latency occurred before first response byte (TTFB): inspect route handler logic, database queries, or downstream service calls.");
    } else if (typeof event.transferMs === "number" && event.transferMs > event.ttfbMs && (event.responseSizeBytes || 0) >= cfg.thresholds.largePayloadBytes) {
      recommendations.push("Significant time spent writing a large response payload: consider pagination, field projection, or compression.");
    }
  }
  if ((event.responseSizeBytes || 0) >= cfg.thresholds.largePayloadBytes) {
    recommendations.push(`Large response payload (${Math.round(event.responseSizeBytes / 1024)} KB) exceeds configured warning threshold (${Math.round(cfg.thresholds.largePayloadBytes / 1024)} KB).`);
  }
  if (similarSlow.length >= 2) {
    recommendations.push(`Consistent latency pattern: ${similarSlow.length + 1} slow calls observed on ${endpointKey}.`);
  }
  if ((relatedLogs || []).some(l => /error|timeout|slow|mongo|redis|econn/i.test(l.clean || ""))) {
    recommendations.push("Related console logs contain error/timeout/database keywords around this request window.");
  }
  if (recommendations.length === 0) {
    recommendations.push("Internal app/DB timing breakdown is not instrumented in the target app; inspect related logs and route controller.");
  }

  return {
    endpoint: endpointKey,
    endpointFrequency: peers.length,
    avgMs,
    p50Ms,
    p95Ms,
    maxMs,
    timingBreakdown: {
      ttfbMs: event.ttfbMs,
      transferMs: event.transferMs,
      totalDurationMs: event.durationMs,
      internalBreakdownAvailable: false
    },
    similarSlow,
    recommendations
  };
}

function generateAiContext(event, service, relatedLogs = [], latencyInfo = null) {
  if (!event) return "";
  const serviceName = service?.name || event.serviceName || "Unknown Service";
  const fe = event.frontendTrace;
  const be = event.backendTrace;

  const frontendLines = fe
    ? [
        `Component: ${fe.component || "Unknown"}`,
        `Service: ${fe.service || "Unknown"}`,
        `Function: ${fe.functionName || "Unknown"}`,
        `File: ${fe.sourceFile || fe.generatedFile || "Not captured"}`,
        `Line: ${fe.line ?? fe.generatedLine ?? "Not captured"}${fe.column != null ? `:${fe.column}` : ""}`,
        fe.attributionMode ? `Attribution mode: ${fe.attributionMode}` : null
      ].filter(Boolean).join("\n")
    : "Not captured (request did not include Angular frontend telemetry)";

  const backendLines = [];
  if (event.errorMessage) backendLines.push(`Error Message: ${event.errorMessage}`);
  if (be?.exceptionType) backendLines.push(`Exception Type: ${be.exceptionType}`);
  if (be?.route) backendLines.push(`Route: ${be.route}`);
  if (be?.controller) backendLines.push(`Controller: ${be.controller}`);
  if (be?.stack) backendLines.push(`Stack Trace:\n\`\`\`\n${be.stack}\n\`\`\``);
  if (event.errorSnippet) {
    backendLines.push(`Error Response Snippet (redacted):\n\`\`\`json\n${JSON.stringify(event.errorSnippet, null, 2)}\n\`\`\``);
  }
  if (backendLines.length === 0) {
    backendLines.push("Not captured (no explicit backend exception or error body captured; inspect related logs below)");
  }

  const logLines = (relatedLogs || []).length > 0
    ? relatedLogs.map(l => `[${l.matchType === "request-id" ? "exact-id" : "approx-time"}] ${l.clean}`).join("\n")
    : "No related console logs captured in the configured correlation window.";

  const timingSection = latencyInfo
    ? [
        `- Total duration: ${event.durationMs}ms (Classification: ${event.speedClass})`,
        `- Server TTFB: ${event.ttfbMs !== null ? `${event.ttfbMs}ms` : "Not measurable"}`,
        `- Response write/transfer: ${event.transferMs !== null ? `${event.transferMs}ms` : "Not measurable"}`,
        `- Response size: ${event.responseSizeBytes ?? 0} bytes`,
        latencyInfo.endpointFrequency > 1
          ? `- Endpoint baseline (${latencyInfo.endpointFrequency} calls): avg ${latencyInfo.avgMs}ms, p95 ${latencyInfo.p95Ms}ms, max ${latencyInfo.maxMs}ms`
          : null
      ].filter(Boolean).join("\n")
    : `- Total duration: ${event.durationMs}ms`;

  const statusText = event.aborted
    ? `ABORTED (status ${event.statusCode ?? "none"})`
    : event.networkError
    ? "NETWORK FAILURE (status 0)"
    : `${event.statusCode ?? "Unknown"} (${event.classification})`;

  return `# API Debugging Investigation

## Service
${serviceName} (${event.serviceId})

## Request
${event.method} ${event.url}

## HTTP Status
${statusText}

## Duration & Timing
${timingSection}

## Request ID
${event.requestId}

## Frontend Origin
${frontendLines}

## Backend Error & Trace
${backendLines.join("\n")}

## Related Logs
\`\`\`text
${logLines}
\`\`\`

## Investigation Tasks

1. Trace the frontend request to its originating component.
2. Identify the corresponding Angular service method.
3. Locate the backend route and controller.
4. Inspect the actual backend exception or slow operation.
5. Identify the root cause using evidence.
6. Check related database or downstream service operations.
7. Identify the exact faulty file and line.
8. Suggest the smallest safe correction.
9. Add or update regression tests.
10. Explain how to verify the fix.

## Restrictions

- Do not guess the root cause.
- Do not modify unrelated functionality.
- Do not introduce unnecessary dependencies.
- Do not change API contracts without justification.
- Preserve existing application architecture.
- Verify the fix with tests.`;
}

module.exports = {
  percentile,
  filterEventsByWindow,
  computeStats,
  detectDuplicates,
  investigateLatency,
  generateAiContext
};
