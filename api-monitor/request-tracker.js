const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-access-key",
  "access-key",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-session-token",
  "x-refresh-token"
]);

const SENSITIVE_KEY_RE = /(?:pass(?:word)?|pwd|token|secret|api[-_]?key|access[-_]?key|auth|jwt|session|cookie|otp|pin|ssn|cvv|credit[-_]?card|private[-_]?key|signature)/i;

const MAX_STRING_LEN = 2048;
const MAX_STACK_LEN = 8192;
const MAX_HEADER_COUNT = 64;
const MAX_QUERY_COUNT = 64;

function clampString(val, maxLen = MAX_STRING_LEN) {
  if (val === null || val === undefined) return "";
  const str = String(val).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  return str.length > maxLen ? str.slice(0, maxLen) + "…" : str;
}

function toFiniteNumber(val, fallback = null, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (val === null || val === undefined || val === "") return fallback;
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  if (num < min) return min;
  if (num > max) return max;
  return num;
}

function redactHeaders(rawHeaders) {
  if (!rawHeaders || typeof rawHeaders !== "object" || Array.isArray(rawHeaders)) return {};
  const clean = {};
  let count = 0;
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (count >= MAX_HEADER_COUNT) break;
    const key = clampString(k, 128).toLowerCase();
    if (!key) continue;
    if (SENSITIVE_HEADER_NAMES.has(key) || SENSITIVE_KEY_RE.test(key)) {
      clean[key] = "[REDACTED]";
    } else if (Array.isArray(v)) {
      clean[key] = clampString(v.join(", "), 512);
    } else {
      clean[key] = clampString(v, 512);
    }
    count++;
  }
  return clean;
}

function redactObjectValues(obj, depth = 0) {
  if (depth > 3 || obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) {
    return obj.slice(0, 20).map(item => redactObjectValues(item, depth + 1));
  }
  if (typeof obj === "object") {
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(obj)) {
      if (count >= 40) break;
      const key = clampString(k, 128);
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactObjectValues(v, depth + 1);
      }
      count++;
    }
    return out;
  }
  if (typeof obj === "string") return clampString(obj, 512);
  return obj;
}

function normalizeEndpointPath(pathname) {
  const clean = clampString(pathname || "/", 1024).split("?")[0] || "/";
  return clean
    .split("/")
    .map(seg => {
      if (!seg) return seg;
      // UUID v1-v5
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return ":uuid";
      // Mongo ObjectId (24 hex chars)
      if (/^[0-9a-f]{24}$/i.test(seg)) return ":objectId";
      // Numeric ID
      if (/^\d+$/.test(seg)) return ":id";
      // Long opaque hex/token segment (>= 16 chars with digits)
      if (seg.length >= 16 && /^[A-Za-z0-9_-]+$/.test(seg) && /\d/.test(seg)) return ":token";
      return seg;
    })
    .join("/");
}

function parseAndRedactUrl(rawUrl) {
  const input = clampString(rawUrl || "/", 2048);
  let pathname = "/";
  let rawSearch = "";
  const queryParams = {};

  try {
    const parsed = new URL(input, "http://localhost");
    pathname = parsed.pathname || "/";
    rawSearch = parsed.search || "";
    let count = 0;
    for (const [k, v] of parsed.searchParams.entries()) {
      if (count >= MAX_QUERY_COUNT) break;
      const key = clampString(k, 128);
      const val = SENSITIVE_KEY_RE.test(key) ? "[REDACTED]" : clampString(v, 512);
      if (Object.prototype.hasOwnProperty.call(queryParams, key)) {
        if (Array.isArray(queryParams[key])) queryParams[key].push(val);
        else queryParams[key] = [queryParams[key], val];
      } else {
        queryParams[key] = val;
      }
      count++;
    }
  } catch {
    const qIdx = input.indexOf("?");
    pathname = qIdx >= 0 ? input.slice(0, qIdx) : input;
  }

  const redactedPairs = [];
  for (const [k, v] of Object.entries(queryParams)) {
    const vals = Array.isArray(v) ? v : [v];
    for (const item of vals) {
      redactedPairs.push(`${encodeURIComponent(k)}=${item === "[REDACTED]" ? "[REDACTED]" : encodeURIComponent(item)}`);
    }
  }
  const redactedUrl = redactedPairs.length > 0 ? `${pathname}?${redactedPairs.join("&")}` : (rawSearch ? pathname : pathname);

  return {
    path: pathname,
    url: redactedUrl,
    queryParams,
    normalizedEndpoint: normalizeEndpointPath(pathname)
  };
}

function sanitizeErrorSnippet(rawSnippet, maxBytes = 2048) {
  if (!rawSnippet) return null;
  if (typeof rawSnippet === "string") {
    const trimmed = rawSnippet.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed.slice(0, maxBytes));
      return redactObjectValues(parsed);
    } catch {
      return { message: clampString(trimmed, Math.min(maxBytes, 1024)) };
    }
  }
  if (typeof rawSnippet === "object") {
    return redactObjectValues(rawSnippet);
  }
  return null;
}

const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]);

function normalizeMethod(rawMethod) {
  const m = clampString(rawMethod || "GET", 16).toUpperCase();
  return ALLOWED_METHODS.has(m) ? m : m || "GET";
}

function validateBackendEvent(payload, knownServiceIds) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { error: "Telemetry payload must be a JSON object." };
  }
  const serviceId = clampString(payload.serviceId, 128).trim();
  if (!serviceId || (knownServiceIds && !knownServiceIds.has(serviceId))) {
    return { error: "Unknown or missing serviceId." };
  }

  const parsedUrl = parseAndRedactUrl(payload.url || payload.path || "/");
  const queryParams = (payload.queryParams && typeof payload.queryParams === "object" && !Array.isArray(payload.queryParams))
    ? redactObjectValues(payload.queryParams)
    : parsedUrl.queryParams;

  const statusCode = toFiniteNumber(payload.statusCode, null, 100, 599);
  const aborted = Boolean(payload.aborted);
  const startTimeMs = toFiniteNumber(payload.startTimeMs, Date.now(), 0);
  const endTimeMs = toFiniteNumber(payload.endTimeMs, startTimeMs, 0);
  const durationMs = toFiniteNumber(payload.durationMs, Math.max(0, endTimeMs - startTimeMs), 0, 3_600_000);
  const ttfbMs = toFiniteNumber(payload.ttfbMs, null, 0, 3_600_000);
  const transferMs = toFiniteNumber(payload.transferMs, null, 0, 3_600_000);
  const requestSizeBytes = toFiniteNumber(payload.requestSizeBytes, null, 0);
  const responseSizeBytes = toFiniteNumber(payload.responseSizeBytes, 0, 0);
  const throughputBytesPerSec = toFiniteNumber(payload.throughputBytesPerSec, null, 0);

  const errorSnippet = sanitizeErrorSnippet(payload.errorSnippet, 4096);
  const rawTrace = payload.backendTrace && typeof payload.backendTrace === "object" ? payload.backendTrace : null;
  const backendTrace = rawTrace ? {
    route: rawTrace.route ? clampString(rawTrace.route, 512) : null,
    controller: rawTrace.controller ? clampString(rawTrace.controller, 256) : null,
    exceptionType: rawTrace.exceptionType ? clampString(rawTrace.exceptionType, 256) : null,
    exceptionMessage: rawTrace.exceptionMessage ? clampString(rawTrace.exceptionMessage, 1024) : null,
    stack: rawTrace.stack ? clampString(rawTrace.stack, MAX_STACK_LEN) : null
  } : null;

  const requestId = clampString(payload.requestId, 128).trim() || null;

  return {
    event: {
      type: "backend",
      serviceId,
      pid: toFiniteNumber(payload.pid, null, 1, 10_000_000),
      runtime: payload.runtime && typeof payload.runtime === "object" ? {
        nodeVersion: clampString(payload.runtime.nodeVersion, 32),
        platform: clampString(payload.runtime.platform, 32)
      } : null,
      requestId,
      method: normalizeMethod(payload.method),
      url: parsedUrl.url,
      path: parsedUrl.path,
      normalizedEndpoint: parsedUrl.normalizedEndpoint,
      queryParams,
      statusCode,
      aborted,
      startTimeMs,
      endTimeMs,
      durationMs: Math.round(durationMs * 100) / 100,
      ttfbMs: ttfbMs !== null ? Math.round(ttfbMs * 100) / 100 : null,
      transferMs: transferMs !== null ? Math.round(transferMs * 100) / 100 : null,
      requestSizeBytes,
      responseSizeBytes,
      throughputBytesPerSec: throughputBytesPerSec !== null ? Math.round(throughputBytesPerSec) : null,
      clientIp: clampString(payload.clientIp, 128) || null,
      requestContentType: clampString(payload.requestContentType, 256) || null,
      responseContentType: clampString(payload.responseContentType, 256) || null,
      requestHeaders: redactHeaders(payload.requestHeaders),
      responseHeaders: redactHeaders(payload.responseHeaders),
      errorSnippet,
      backendTrace
    }
  };
}

function validateFrontendEvent(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { error: "Frontend telemetry payload must be a JSON object." };
  }
  const requestId = clampString(payload.requestId, 128).trim();
  if (!requestId) {
    return { error: "Frontend telemetry requires requestId." };
  }

  const parsedUrl = parseAndRedactUrl(payload.url || "/");
  let targetPort = toFiniteNumber(payload.targetPort, null, 1, 65535);
  let targetOrigin = null;
  try {
    const u = new URL(String(payload.url || ""), "http://localhost");
    if (u.port) targetPort = targetPort || Number(u.port);
    if (u.origin && u.origin !== "null") targetOrigin = u.origin;
  } catch {}

  const rawOrigin = payload.origin && typeof payload.origin === "object" ? payload.origin : {};
  const origin = {
    component: clampString(rawOrigin.component, 256).trim() || "Unknown",
    service: clampString(rawOrigin.service, 256).trim() || "Unknown",
    functionName: clampString(rawOrigin.functionName, 256).trim() || "Unknown",
    sourceFile: clampString(rawOrigin.sourceFile, 512).trim() || null,
    line: toFiniteNumber(rawOrigin.line, null, 1, 10_000_000),
    column: toFiniteNumber(rawOrigin.column, null, 1, 10_000_000),
    generatedFile: clampString(rawOrigin.generatedFile, 1024).trim() || null,
    generatedLine: toFiniteNumber(rawOrigin.generatedLine, null, 1, 10_000_000),
    generatedColumn: toFiniteNumber(rawOrigin.generatedColumn, null, 1, 10_000_000),
    stack: rawOrigin.stack ? clampString(rawOrigin.stack, MAX_STACK_LEN) : null,
    attributionMode: clampString(rawOrigin.attributionMode, 64) || "unknown"
  };

  return {
    event: {
      type: "frontend",
      requestId,
      serviceId: payload.serviceId ? clampString(payload.serviceId, 128).trim() : null,
      timestampMs: toFiniteNumber(payload.timestampMs, Date.now(), 0),
      method: normalizeMethod(payload.method),
      url: parsedUrl.url,
      path: parsedUrl.path,
      normalizedEndpoint: parsedUrl.normalizedEndpoint,
      queryParams: parsedUrl.queryParams,
      targetPort,
      targetOrigin,
      statusCode: toFiniteNumber(payload.statusCode, null, 0, 599),
      networkError: Boolean(payload.networkError),
      errorMessage: payload.errorMessage ? clampString(payload.errorMessage, 1024) : null,
      durationMs: toFiniteNumber(payload.durationMs, null, 0, 3_600_000),
      origin
    }
  };
}

module.exports = {
  SENSITIVE_HEADER_NAMES,
  SENSITIVE_KEY_RE,
  clampString,
  redactHeaders,
  redactObjectValues,
  normalizeEndpointPath,
  parseAndRedactUrl,
  sanitizeErrorSnippet,
  validateBackendEvent,
  validateFrontendEvent
};
