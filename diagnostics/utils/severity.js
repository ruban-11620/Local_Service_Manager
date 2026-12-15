"use strict";

const SEVERITY = Object.freeze({
  CRITICAL: "critical",
  HIGH: "high",
  MEDIUM: "medium",
  LOW: "low"
});

const SEVERITY_RANK = Object.freeze({
  critical: 4,
  high: 3,
  medium: 2,
  low: 1
});

function normalizeSeverity(val, fallback = SEVERITY.MEDIUM) {
  const s = String(val || "").toLowerCase().trim();
  return Object.prototype.hasOwnProperty.call(SEVERITY_RANK, s) ? s : fallback;
}

function maxSeverity(a, b) {
  const ra = SEVERITY_RANK[normalizeSeverity(a, SEVERITY.LOW)] || 1;
  const rb = SEVERITY_RANK[normalizeSeverity(b, SEVERITY.LOW)] || 1;
  return ra >= rb ? normalizeSeverity(a) : normalizeSeverity(b);
}

module.exports = {
  SEVERITY,
  SEVERITY_RANK,
  normalizeSeverity,
  maxSeverity
};
