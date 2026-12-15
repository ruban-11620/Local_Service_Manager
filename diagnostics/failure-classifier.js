"use strict";

const { STATUS_PROFILES } = require("./rules/api-failure.rules");
const { SEVERITY } = require("./utils/severity");

function classifyFailure(event) {
  if (!event) return { isFailure: false, kind: "none", severity: SEVERITY.LOW, expectedAuthPossibility: false };
  if (event.aborted) {
    return { isFailure: true, kind: "aborted", label: "Aborted Request", severity: SEVERITY.MEDIUM, expectedAuthPossibility: false };
  }
  if (event.networkError) {
    return { isFailure: true, kind: "network-failure", label: "Connection Failure", severity: SEVERITY.HIGH, expectedAuthPossibility: false };
  }
  const code = Number(event.statusCode);
  if (!Number.isFinite(code) || code < 400) {
    return { isFailure: false, kind: "ok", label: "OK", severity: SEVERITY.LOW, expectedAuthPossibility: false };
  }
  const profile = STATUS_PROFILES[code];
  return {
    isFailure: true,
    kind: code >= 500 ? "server-error" : "client-error",
    statusCode: code,
    label: profile ? profile.label : (code >= 500 ? "Server Error" : "Client Error"),
    severity: profile ? profile.severity : (code >= 500 ? SEVERITY.CRITICAL : SEVERITY.MEDIUM),
    expectedAuthPossibility: code === 401 || code === 403
  };
}

module.exports = {
  classifyFailure
};
