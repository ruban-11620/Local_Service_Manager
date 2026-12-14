/* Local Service Manager - Zero-Dependency Development API Preload
 * Loaded via NODE_OPTIONS=--require="..." for opted-in Node.js services.
 * Safe across CommonJS, ESM ("type": "module"), and wrapper launchers (npm/nodemon).
 */
"use strict";

(function initLsmApiPreload() {
if (globalThis.__LSM_API_PRELOAD_INSTALLED__) {
  return;
}
globalThis.__LSM_API_PRELOAD_INSTALLED__ = true;

if (process.env.LSM_MONITOR_ENABLED !== "1") {
  return;
}

const http = require("node:http");
const https = require("node:https");
const crypto = require("node:crypto");

const TELEMETRY_URL = process.env.LSM_TELEMETRY_URL || "http://127.0.0.1:4173/api/telemetry/backend";
const SERVICE_ID = process.env.LSM_SERVICE_ID || "";
const SERVICE_NAME = process.env.LSM_SERVICE_NAME || "";
const CAPTURE_ERROR_BODY = process.env.LSM_CAPTURE_ERROR_BODY === "1";
const MAX_BODY_BYTES = Math.max(256, Math.min(16384, Number(process.env.LSM_MAX_BODY_BYTES) || 2048));

let parsedTelemetry = null;
try {
  parsedTelemetry = new URL(TELEMETRY_URL);
  if (parsedTelemetry.hostname !== "127.0.0.1" && parsedTelemetry.hostname !== "localhost") {
    parsedTelemetry = null;
  }
} catch {
  parsedTelemetry = null;
}

if (!SERVICE_ID || !parsedTelemetry) {
  return;
}

const TRACKED = Symbol("lsmApiTracked");
const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-access-key",
  "access-key",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token"
]);
const SENSITIVE_KEY_RE = /(?:pass(?:word)?|pwd|token|secret|api[-_]?key|access[-_]?key|auth|jwt|session|cookie|otp|pin|ssn|cvv)/i;

function sanitizeHeaders(rawHeaders) {
  if (!rawHeaders || typeof rawHeaders !== "object") return {};
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (count >= 48) break;
    const key = String(k || "").toLowerCase();
    if (!key) continue;
    if (SENSITIVE_HEADERS.has(key) || SENSITIVE_KEY_RE.test(key)) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = Array.isArray(v) ? v.join(", ").slice(0, 512) : String(v ?? "").slice(0, 512);
    }
    count++;
  }
  return out;
}

function sendTelemetry(payload) {
  try {
    const body = JSON.stringify(payload);
    const req = http.request({
      hostname: parsedTelemetry.hostname,
      port: Number(parsedTelemetry.port) || 4173,
      path: parsedTelemetry.pathname + parsedTelemetry.search,
      method: "POST",
      timeout: 500,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body)
      }
    }, res => {
      res.resume();
    });
    req.on("timeout", () => {
      try { req.destroy(); } catch {}
    });
    req.on("error", () => {});
    // Never keep wrapper processes (npm/nodemon) or exiting servers alive for telemetry
    if (typeof req.unref === "function") req.unref();
    req.end(body);
  } catch {}
}

function getHeaderCaseInsensitive(headers, target) {
  if (!headers) return undefined;
  const direct = headers[target];
  if (direct !== undefined) return direct;
  const lower = target.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) return headers[k];
  }
  return undefined;
}

function attachRequestInstrumentation(req, res) {
  if (!req || !res || res[TRACKED]) return;
  res[TRACKED] = true;

  const startMs = Date.now();
  const startNs = process.hrtime.bigint();
  let firstByteNs = null;
  let bytesWritten = 0;
  let aborted = false;
  let finalized = false;

  const incomingReqId = getHeaderCaseInsensitive(req.headers, "x-lsm-request-id")
    || getHeaderCaseInsensitive(req.headers, "x-correlation-id")
    || getHeaderCaseInsensitive(req.headers, "x-request-id");
  const requestId = (typeof incomingReqId === "string" && /^[A-Za-z0-9._:-]{4,128}$/.test(incomingReqId.trim()))
    ? incomingReqId.trim()
    : crypto.randomUUID();

  let reqContentLength = null;
  const rawCl = getHeaderCaseInsensitive(req.headers, "content-length");
  if (rawCl !== undefined && Number.isFinite(Number(rawCl))) {
    reqContentLength = Math.max(0, Number(rawCl));
  }
  let reqBytesCounted = 0;
  req.on("data", chunk => {
    if (chunk) reqBytesCounted += chunk.length;
  });

  const errorChunks = [];
  let errorChunkBytes = 0;

  const markFirstByte = () => {
    if (firstByteNs === null) firstByteNs = process.hrtime.bigint();
  };

  const trackChunk = (chunk, encoding) => {
    if (chunk === null || chunk === undefined) return;
    let bufLen = 0;
    if (Buffer.isBuffer(chunk)) {
      bufLen = chunk.length;
    } else if (typeof chunk === "string") {
      bufLen = Buffer.byteLength(chunk, typeof encoding === "string" ? encoding : "utf8");
    } else if (chunk instanceof Uint8Array) {
      bufLen = chunk.byteLength;
    }
    bytesWritten += bufLen;

    if (CAPTURE_ERROR_BODY && (res.statusCode || 200) >= 400 && errorChunkBytes < MAX_BODY_BYTES) {
      const remaining = MAX_BODY_BYTES - errorChunkBytes;
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(String(chunk), typeof encoding === "string" ? encoding : "utf8");
      const slice = buf.subarray(0, remaining);
      errorChunks.push(slice);
      errorChunkBytes += slice.length;
    }
  };

  const origWriteHead = res.writeHead;
  res.writeHead = function lsmWriteHead() {
    markFirstByte();
    return origWriteHead.apply(this, arguments);
  };

  const origWrite = res.write;
  res.write = function lsmWrite(chunk, encoding) {
    markFirstByte();
    trackChunk(chunk, encoding);
    return origWrite.apply(this, arguments);
  };

  const origEnd = res.end;
  res.end = function lsmEnd(chunk, encoding) {
    markFirstByte();
    if (typeof chunk !== "function") {
      trackChunk(chunk, encoding);
    }
    return origEnd.apply(this, arguments);
  };

  const finalize = (isAbort) => {
    if (finalized) return;
    finalized = true;
    if (isAbort) aborted = true;

    const endMs = Date.now();
    const endNs = process.hrtime.bigint();
    const totalMs = Number(endNs - startNs) / 1e6;
    const ttfbMs = firstByteNs !== null ? Number(firstByteNs - startNs) / 1e6 : null;
    const transferMs = firstByteNs !== null ? Math.max(0, Number(endNs - firstByteNs) / 1e6) : null;
    const throughputBytesPerSec = (transferMs !== null && transferMs > 0 && bytesWritten > 0)
      ? (bytesWritten / (transferMs / 1000))
      : null;

    const respHeaders = typeof res.getHeaders === "function" ? res.getHeaders() : {};
    const statusCode = typeof res.statusCode === "number" ? res.statusCode : null;

    let errorSnippet = null;
    if (CAPTURE_ERROR_BODY && statusCode !== null && statusCode >= 400 && errorChunks.length > 0) {
      const respCt = String(getHeaderCaseInsensitive(respHeaders, "content-type") || "").toLowerCase();
      if (!respCt || respCt.includes("json") || respCt.includes("text/plain")) {
        errorSnippet = Buffer.concat(errorChunks).toString("utf8");
      }
    }

    const clientIp = (req.headers["x-forwarded-for"] ? String(req.headers["x-forwarded-for"]).split(",")[0].trim() : null)
      || req.socket?.remoteAddress
      || null;

    sendTelemetry({
      type: "backend",
      serviceId: SERVICE_ID,
      serviceName: SERVICE_NAME,
      pid: process.pid,
      runtime: {
        nodeVersion: process.version,
        platform: process.platform
      },
      requestId,
      method: req.method || "GET",
      url: req.originalUrl || req.url || "/",
      statusCode,
      aborted,
      startTimeMs: startMs,
      endTimeMs: endMs,
      durationMs: Math.round(totalMs * 100) / 100,
      ttfbMs: ttfbMs !== null ? Math.round(ttfbMs * 100) / 100 : null,
      transferMs: transferMs !== null ? Math.round(transferMs * 100) / 100 : null,
      requestSizeBytes: reqBytesCounted > 0 ? reqBytesCounted : reqContentLength,
      responseSizeBytes: bytesWritten,
      throughputBytesPerSec: throughputBytesPerSec !== null ? Math.round(throughputBytesPerSec) : null,
      clientIp,
      requestContentType: getHeaderCaseInsensitive(req.headers, "content-type") || null,
      responseContentType: getHeaderCaseInsensitive(respHeaders, "content-type") || null,
      requestHeaders: sanitizeHeaders(req.headers),
      responseHeaders: sanitizeHeaders(respHeaders),
      errorSnippet
    });
  };

  req.on("aborted", () => {
    aborted = true;
  });

  res.on("finish", () => finalize(false));
  res.on("close", () => {
    if (!res.writableFinished) finalize(true);
  });
}

function patchServerEmit(ServerCtor) {
  if (!ServerCtor || !ServerCtor.prototype || ServerCtor.prototype.__lsmPatched) return;
  const origEmit = ServerCtor.prototype.emit;
  ServerCtor.prototype.emit = function lsmPatchedEmit(eventName, req, res) {
    if (eventName === "request" && req && res) {
      try {
        attachRequestInstrumentation(req, res);
      } catch {}
    }
    return origEmit.apply(this, arguments);
  };
  ServerCtor.prototype.__lsmPatched = true;
}

try {
  patchServerEmit(http.Server);
  patchServerEmit(https.Server);
} catch {}
})();
