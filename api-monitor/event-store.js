const crypto = require("node:crypto");

const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  retentionLimit: 1000,
  captureErrorBody: false,
  maxBodyBytes: 2048,
  logWindowMs: 5000,
  thresholds: {
    normalMaxMs: 300,
    moderateMaxMs: 1000,
    slowMaxMs: 3000,
    largePayloadBytes: 512 * 1024
  }
});

function normalizeApiMonitorConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const rawTh = src.thresholds && typeof src.thresholds === "object" ? src.thresholds : {};
  const normalMaxMs = clampInt(rawTh.normalMaxMs, DEFAULT_CONFIG.thresholds.normalMaxMs, 10, 60_000);
  const moderateMaxMs = clampInt(rawTh.moderateMaxMs, DEFAULT_CONFIG.thresholds.moderateMaxMs, normalMaxMs + 1, 120_000);
  const slowMaxMs = clampInt(rawTh.slowMaxMs, DEFAULT_CONFIG.thresholds.slowMaxMs, moderateMaxMs + 1, 300_000);
  const largePayloadBytes = clampInt(rawTh.largePayloadBytes, DEFAULT_CONFIG.thresholds.largePayloadBytes, 1024, 50 * 1024 * 1024);

  return {
    enabled: Boolean(src.enabled),
    retentionLimit: clampInt(src.retentionLimit, DEFAULT_CONFIG.retentionLimit, 50, 5000),
    captureErrorBody: Boolean(src.captureErrorBody),
    maxBodyBytes: clampInt(src.maxBodyBytes, DEFAULT_CONFIG.maxBodyBytes, 256, 16384),
    logWindowMs: clampInt(src.logWindowMs, DEFAULT_CONFIG.logWindowMs, 500, 60_000),
    thresholds: {
      normalMaxMs,
      moderateMaxMs,
      slowMaxMs,
      largePayloadBytes
    }
  };
}

function clampInt(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function classifyStatus(statusCode, aborted, networkError) {
  if (aborted) return "aborted";
  if (networkError && (statusCode === null || statusCode === 0)) return "network-error";
  if (typeof statusCode !== "number") return "unknown";
  if (statusCode >= 200 && statusCode < 300) return "success";
  if (statusCode >= 300 && statusCode < 400) return "redirect";
  if (statusCode >= 400 && statusCode < 500) return "client-error";
  if (statusCode >= 500 && statusCode < 600) return "server-error";
  return "unknown";
}

function classifySpeed(durationMs, thresholds) {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs)) return "normal";
  if (durationMs < thresholds.normalMaxMs) return "normal";
  if (durationMs < thresholds.moderateMaxMs) return "moderate";
  if (durationMs < thresholds.slowMaxMs) return "slow";
  return "critical";
}

function extractErrorMessage(backendEvent, frontendEvent) {
  if (backendEvent?.backendTrace?.exceptionMessage) {
    return backendEvent.backendTrace.exceptionMessage;
  }
  const snip = backendEvent?.errorSnippet;
  if (snip && typeof snip === "object") {
    const candidate = snip.message || snip.error || snip.err || snip.detail || snip.title;
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    if (candidate && typeof candidate === "object" && typeof candidate.message === "string") {
      return candidate.message.trim();
    }
  }
  if (frontendEvent?.networkError && frontendEvent?.errorMessage) {
    return frontendEvent.errorMessage;
  }
  return null;
}

class ApiEventStore {
  constructor() {
    /** @type {Map<string, { events: Array<object>, status: string, lastTelemetryAt: number|null, lastPreloadPid: number|null, runtime: object|null, statusReason: string|null }>} */
    this.services = new Map();
    /** @type {Map<string, { event: object, receivedAt: number }>} */
    this.pendingFrontendByRequestId = new Map();
    /** @type {Map<string, object>} */
    this.eventsById = new Map();
  }

  ensureService(serviceId) {
    if (!this.services.has(serviceId)) {
      this.services.set(serviceId, {
        events: [],
        status: "disabled",
        statusReason: null,
        lastTelemetryAt: null,
        lastPreloadPid: null,
        runtime: null
      });
    }
    return this.services.get(serviceId);
  }

  setServiceRuntimeState(serviceId, { enabled, isRunning, command, preloadInjected }) {
    const state = this.ensureService(serviceId);
    if (!enabled) {
      state.status = "disabled";
      state.statusReason = "API monitoring is disabled for this service.";
      return state;
    }
    if (!isRunning) {
      state.status = "stopped";
      state.statusReason = "Service is stopped. Start it to enable HTTP instrumentation.";
      return state;
    }
    if (preloadInjected === false) {
      state.status = "restart-required";
      state.statusReason = "API Monitor was enabled while this service was already running. Restart the service to inject HTTP instrumentation.";
      return state;
    }
    if (state.lastTelemetryAt && state.events.length > 0) {
      state.status = "active";
      state.statusReason = null;
    } else if (/\b(?:nx\s+serve|ng\s+serve)\b/i.test(command || "")) {
      state.status = "waiting";
      state.statusReason = "Waiting for Node HTTP traffic (frontend dev servers rarely need backend HTTP capture).";
    } else {
      state.status = "waiting";
      state.statusReason = "Preload injected; waiting for incoming HTTP requests.";
    }
    return state;
  }

  markServiceUnsupported(serviceId, reason) {
    const state = this.ensureService(serviceId);
    state.status = "unsupported";
    state.statusReason = reason || "Runtime could not be instrumented.";
    return state;
  }

  getServiceState(serviceId) {
    return this.ensureService(serviceId);
  }

  prunePendingFrontend(now = Date.now()) {
    if (this.pendingFrontendByRequestId.size <= 2000) {
      for (const [reqId, entry] of this.pendingFrontendByRequestId.entries()) {
        if (now - entry.receivedAt > 60_000) this.pendingFrontendByRequestId.delete(reqId);
      }
      return;
    }
    const entries = Array.from(this.pendingFrontendByRequestId.entries());
    entries.sort((a, b) => a[1].receivedAt - b[1].receivedAt);
    const removeCount = entries.length - 1500;
    for (let i = 0; i < removeCount; i++) {
      this.pendingFrontendByRequestId.delete(entries[i][0]);
    }
  }

  recordBackendEvent(backendEvent, serviceConfig) {
    const cfg = normalizeApiMonitorConfig(serviceConfig);
    const state = this.ensureService(backendEvent.serviceId);
    state.status = "active";
    state.statusReason = null;
    state.lastTelemetryAt = Date.now();
    if (backendEvent.pid) state.lastPreloadPid = backendEvent.pid;
    if (backendEvent.runtime) state.runtime = backendEvent.runtime;

    const reqId = backendEvent.requestId || crypto.randomUUID();
    const pendingFrontend = backendEvent.requestId ? this.pendingFrontendByRequestId.get(backendEvent.requestId) : null;
    if (pendingFrontend) {
      this.pendingFrontendByRequestId.delete(backendEvent.requestId);
    }

    const frontendEvent = pendingFrontend ? pendingFrontend.event : null;
    const classification = classifyStatus(backendEvent.statusCode, backendEvent.aborted, false);
    const speedClass = classifySpeed(backendEvent.durationMs, cfg.thresholds);
    const isFailed = classification === "client-error" || classification === "server-error" || classification === "aborted";
    const isSlow = speedClass === "slow" || speedClass === "critical";
    const isModerateOrSlower = speedClass === "moderate" || isSlow;
    const isLargePayload = (backendEvent.responseSizeBytes || 0) >= cfg.thresholds.largePayloadBytes;

    const normalized = {
      id: crypto.randomUUID(),
      requestId: reqId,
      serviceId: backendEvent.serviceId,
      serviceName: serviceConfig?.serviceName || "",
      method: backendEvent.method,
      url: backendEvent.url,
      path: backendEvent.path,
      normalizedEndpoint: backendEvent.normalizedEndpoint,
      queryParams: backendEvent.queryParams || {},
      statusCode: backendEvent.statusCode,
      aborted: Boolean(backendEvent.aborted),
      networkError: false,
      classification,
      speedClass,
      isFailed,
      isSlow,
      isModerateOrSlower,
      isLargePayload,
      startTimeMs: backendEvent.startTimeMs,
      endTimeMs: backendEvent.endTimeMs,
      durationMs: backendEvent.durationMs,
      ttfbMs: backendEvent.ttfbMs,
      transferMs: backendEvent.transferMs,
      requestSizeBytes: backendEvent.requestSizeBytes,
      responseSizeBytes: backendEvent.responseSizeBytes,
      throughputBytesPerSec: backendEvent.throughputBytesPerSec,
      clientIp: backendEvent.clientIp,
      requestContentType: backendEvent.requestContentType,
      responseContentType: backendEvent.responseContentType,
      requestHeaders: backendEvent.requestHeaders || {},
      responseHeaders: backendEvent.responseHeaders || {},
      errorMessage: extractErrorMessage(backendEvent, frontendEvent),
      errorSnippet: backendEvent.errorSnippet || null,
      backendTrace: backendEvent.backendTrace || null,
      frontendTrace: frontendEvent ? {
        ...frontendEvent.origin,
        frontendTimestampMs: frontendEvent.timestampMs,
        frontendDurationMs: frontendEvent.durationMs,
        frontendUrl: frontendEvent.url
      } : null,
      hasFrontendCorrelation: Boolean(frontendEvent)
    };

    state.events.push(normalized);
    this.eventsById.set(normalized.id, normalized);
    this.enforceRetention(backendEvent.serviceId, cfg.retentionLimit);
    return normalized;
  }

  recordFrontendEvent(frontendEvent, resolveServiceByPortAndConfig) {
    this.prunePendingFrontend();

    // Check if matching backend event already arrived
    for (const [serviceId, state] of this.services.entries()) {
      for (let i = state.events.length - 1; i >= 0; i--) {
        const ev = state.events[i];
        if (ev.requestId === frontendEvent.requestId) {
          ev.frontendTrace = {
            ...frontendEvent.origin,
            frontendTimestampMs: frontendEvent.timestampMs,
            frontendDurationMs: frontendEvent.durationMs,
            frontendUrl: frontendEvent.url
          };
          ev.hasFrontendCorrelation = true;
          if (!ev.errorMessage && frontendEvent.networkError && frontendEvent.errorMessage) {
            ev.errorMessage = frontendEvent.errorMessage;
          }
          return { matchedEvent: ev, updatedServiceId: serviceId };
        }
      }
    }

    // If this was a client-side network failure (backend never reached), attach to target service if identifiable
    if (frontendEvent.networkError) {
      const target = resolveServiceByPortAndConfig ? resolveServiceByPortAndConfig(frontendEvent) : null;
      if (target) {
        const cfg = normalizeApiMonitorConfig(target.config);
        const state = this.ensureService(target.serviceId);
        const classification = classifyStatus(frontendEvent.statusCode, false, true);
        const ev = {
          id: crypto.randomUUID(),
          requestId: frontendEvent.requestId,
          serviceId: target.serviceId,
          serviceName: target.serviceName || "",
          method: frontendEvent.method,
          url: frontendEvent.url,
          path: frontendEvent.path,
          normalizedEndpoint: frontendEvent.normalizedEndpoint,
          queryParams: frontendEvent.queryParams || {},
          statusCode: frontendEvent.statusCode || 0,
          aborted: false,
          networkError: true,
          classification,
          speedClass: classifySpeed(frontendEvent.durationMs || 0, cfg.thresholds),
          isFailed: true,
          isSlow: false,
          isModerateOrSlower: false,
          isLargePayload: false,
          startTimeMs: frontendEvent.timestampMs,
          endTimeMs: frontendEvent.timestampMs + (frontendEvent.durationMs || 0),
          durationMs: frontendEvent.durationMs || 0,
          ttfbMs: null,
          transferMs: null,
          requestSizeBytes: null,
          responseSizeBytes: 0,
          throughputBytesPerSec: null,
          clientIp: null,
          requestContentType: null,
          responseContentType: null,
          requestHeaders: {},
          responseHeaders: {},
          errorMessage: frontendEvent.errorMessage || "Network failure (backend unreachable or CORS blocked)",
          errorSnippet: null,
          backendTrace: null,
          frontendTrace: {
            ...frontendEvent.origin,
            frontendTimestampMs: frontendEvent.timestampMs,
            frontendDurationMs: frontendEvent.durationMs,
            frontendUrl: frontendEvent.url
          },
          hasFrontendCorrelation: true
        };
        state.events.push(ev);
        this.eventsById.set(ev.id, ev);
        this.enforceRetention(target.serviceId, cfg.retentionLimit);
        return { matchedEvent: ev, updatedServiceId: target.serviceId, createdNetworkError: true };
      }
    }

    this.pendingFrontendByRequestId.set(frontendEvent.requestId, {
      event: frontendEvent,
      receivedAt: Date.now()
    });
    return { pending: true };
  }

  enforceRetention(serviceId, limit = 1000) {
    const state = this.services.get(serviceId);
    if (!state) return;
    while (state.events.length > limit) {
      const removed = state.events.shift();
      if (removed) this.eventsById.delete(removed.id);
    }
  }

  reclassifyServiceEvents(serviceId, serviceConfig) {
    const cfg = normalizeApiMonitorConfig(serviceConfig);
    const state = this.services.get(serviceId);
    if (!state) return;
    this.enforceRetention(serviceId, cfg.retentionLimit);
    for (const ev of state.events) {
      ev.speedClass = classifySpeed(ev.durationMs, cfg.thresholds);
      ev.isSlow = ev.speedClass === "slow" || ev.speedClass === "critical";
      ev.isModerateOrSlower = ev.speedClass === "moderate" || ev.isSlow;
      ev.isLargePayload = (ev.responseSizeBytes || 0) >= cfg.thresholds.largePayloadBytes;
    }
  }

  getEvents(serviceId) {
    const state = this.services.get(serviceId);
    return state ? state.events : [];
  }

  getEventById(serviceId, eventId) {
    const ev = this.eventsById.get(eventId);
    if (!ev || ev.serviceId !== serviceId) return null;
    return ev;
  }

  clearServiceEvents(serviceId) {
    const state = this.services.get(serviceId);
    if (!state) return 0;
    const count = state.events.length;
    for (const ev of state.events) {
      this.eventsById.delete(ev.id);
    }
    state.events = [];
    return count;
  }

  deleteService(serviceId) {
    this.clearServiceEvents(serviceId);
    this.services.delete(serviceId);
  }
}

module.exports = {
  DEFAULT_CONFIG,
  normalizeApiMonitorConfig,
  classifyStatus,
  classifySpeed,
  ApiEventStore
};
