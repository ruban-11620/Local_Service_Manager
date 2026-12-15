"use strict";

const { redactText } = require("./utils/redaction");

class PromptGenerator {
  generate(issue) {
    if (!issue) return "";
    const timestamp = issue.lastDetectedAt ? new Date(issue.lastDetectedAt).toISOString() : "Unknown";
    const firstSeen = issue.firstDetectedAt ? new Date(issue.firstDetectedAt).toISOString() : timestamp;

    const evidenceLines = (issue.evidence || []).map(e => {
      if (typeof e === "string") return `- ${redactText(e, 400)}`;
      const approx = e.approximate ? " [approximate]" : "";
      return `- ${e.label}: ${redactText(typeof e.value === "string" ? e.value : JSON.stringify(e.value), 400)}${approx}`;
    });
    if (evidenceLines.length === 0) {
      evidenceLines.push("- No structured runtime evidence captured beyond issue trigger.");
    }

    const logs = (issue.relatedLogs || []).slice(-10).map(l =>
      `[${l.matchType === "request-id" ? "exact-request-id" : "approx-timestamp"}] ${redactText(l.clean, 400)}`
    );

    const stackText = (issue.sampleEvent?.backendTrace?.stack)
      ? redactText(issue.sampleEvent.backendTrace.stack, 1500)
      : (issue.sampleEvent?.frontendTrace?.stack ? redactText(issue.sampleEvent.frontendTrace.stack, 1500) : null);

    const areas = (issue.investigationAreas || []).map((a, i) => `${i + 1}. Inspect ${a}.`);
    if (areas.length === 0) {
      areas.push("1. Inspect the relevant service controller and logs.");
    }

    const suggestions = (issue.suggestions || []).map(s => `- ${s}`);

    const lines = [
      `Investigate the following ${issue.category} diagnostic issue.`,
      "",
      `Issue: ${issue.title}`,
      `Severity: ${String(issue.severity || "").toUpperCase()} (Status: ${issue.status}, Occurrences: ${issue.occurrences})`,
      `Service: ${issue.serviceName || issue.serviceId}`,
      `Endpoint / Target: ${issue.endpoint || "N/A"}`,
      `HTTP Status: ${issue.httpStatus !== null && issue.httpStatus !== undefined ? issue.httpStatus : "N/A"}`,
      `Error Message: ${issue.errorMessage ? redactText(issue.errorMessage, 400) : "Not captured"}`,
      `First Seen: ${firstSeen}`,
      `Last Seen: ${timestamp}`,
      "",
      "Observed evidence:",
      ...evidenceLines
    ];

    if (stackText) {
      lines.push("", "Available stack trace:", "```text", stackText, "```");
    } else {
      lines.push("", "Available stack trace: Not captured.");
    }

    lines.push("", "Related logs:");
    if (logs.length > 0) {
      lines.push("```text", ...logs, "```");
    } else {
      lines.push("- No related logs captured in the correlation window.");
    }

    lines.push("", "Possible investigation areas:", ...areas);

    if (suggestions.length > 0) {
      lines.push("", "Recommended checks:", ...suggestions);
    }

    lines.push(
      "",
      "Investigation requirements:",
      "1. Verify the root cause directly from the source code and observed logs above.",
      "2. Do not assume or invent missing file paths, line numbers, or causes.",
      "3. Explain the smallest safe correction and any potential side effects.",
      "4. Do not modify unrelated files or add unnecessary dependencies.",
      "5. Provide a concrete verification and test plan for the fix."
    );

    return lines.join("\n");
  }
}

module.exports = {
  PromptGenerator
};
