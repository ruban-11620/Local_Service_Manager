"use strict";

const { DB_ERROR_RE } = require("./rules/database.rules");

class SuggestionEngine {
  enrich(candidate, context) {
    if (!candidate) return candidate;
    const suggestions = new Set(candidate.suggestions || []);
    const causes = new Set(candidate.possibleCauses || []);
    const areas = new Set(candidate.investigationAreas || []);

    const logsText = (candidate.relatedLogs || []).map(l => l.clean || "").join("\n");
    const errText = `${candidate.errorMessage || ""}\n${logsText}`;

    if (DB_ERROR_RE.test(errText)) {
      causes.add("Correlated logs contain a database or cache error signature.");
      areas.add("Database / Redis connection configuration & pool limits");
      suggestions.add("Check database/Redis connectivity and inspect the exact DB error in correlated logs.");
    }

    if (/timeout|etimedout|econnaborted/i.test(errText)) {
      areas.add("Request / downstream socket timeout thresholds");
      suggestions.add("Inspect slow queries or external HTTP calls timing out around this request.");
    }

    if (/cors|blocked origin|preflight/i.test(errText)) {
      areas.add("CORS configuration (allowed origins and allowedHeaders)");
      suggestions.add("Verify shared CORS origin and header allowlists match the frontend URL and headers.");
    }

    if (context?.event?.frontendTrace?.component && context.event.frontendTrace.component !== "Unknown") {
      areas.add(`Frontend caller: ${context.event.frontendTrace.component}`);
      if (context.event.frontendTrace.sourceFile) {
        suggestions.add(`Inspect ${context.event.frontendTrace.sourceFile}${context.event.frontendTrace.line ? `:${context.event.frontendTrace.line}` : ""} where the call originated.`);
      }
    }

    return {
      ...candidate,
      possibleCauses: Array.from(causes),
      investigationAreas: Array.from(areas),
      suggestions: Array.from(suggestions)
    };
  }
}

module.exports = {
  SuggestionEngine
};
