"use strict";

const {
  SENSITIVE_HEADER_NAMES,
  SENSITIVE_KEY_RE,
  clampString,
  redactHeaders,
  redactObjectValues
} = require("../../api-monitor/request-tracker");

const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g;
const KV_SECRET_RE = /\b(password|passwd|pwd|secret|token|access_token|refresh_token|api[_-]?key|access[_-]?key|authorization|cookie|set-cookie)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;}\]]+)/gi;
const MONGO_URI_CREDS_RE = /(mongodb(?:\+srv)?:\/\/[^:\s/]+:)([^@\s]+)(@)/gi;

function redactText(input, maxLen = 1500) {
  if (input === null || input === undefined) return "";
  let text = clampString(String(input), maxLen * 2);
  text = text.replace(MONGO_URI_CREDS_RE, "$1[REDACTED]$3");
  text = text.replace(BEARER_RE, "$1 [REDACTED]");
  text = text.replace(JWT_RE, "[REDACTED_JWT]");
  text = text.replace(KV_SECRET_RE, (_, key) => `${key}=[REDACTED]`);
  return clampString(text, maxLen);
}

function sanitizeEvidenceList(items, maxItems = 25) {
  if (!Array.isArray(items)) return [];
  return items.slice(0, maxItems).map(item => {
    if (typeof item === "string") return redactText(item, 600);
    if (item && typeof item === "object") {
      return {
        type: clampString(item.type || "fact", 64),
        label: redactText(item.label || "", 200),
        value: typeof item.value === "string" ? redactText(item.value, 600) : redactObjectValues(item.value),
        approximate: Boolean(item.approximate)
      };
    }
    return redactText(String(item), 300);
  });
}

module.exports = {
  SENSITIVE_HEADER_NAMES,
  SENSITIVE_KEY_RE,
  clampString,
  redactHeaders,
  redactObjectValues,
  redactText,
  sanitizeEvidenceList
};
