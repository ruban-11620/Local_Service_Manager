"use strict";

const apiFailureRules = require("./rules/api-failure.rules").rules;
const authRules = require("./rules/authentication.rules").rules;
const dbRules = require("./rules/database.rules").rules;
const latencyRules = require("./rules/latency.rules").rules;
const responseSizeRules = require("./rules/response-size.rules").rules;
const frontendRules = require("./rules/frontend.rules").rules;
const healthRules = require("./rules/service-health.rules").rules;

class RuleEngine {
  constructor(initialRules = null) {
    this.rules = [];
    this.ruleIds = new Set();
    const defaults = initialRules || [
      ...apiFailureRules,
      ...authRules,
      ...dbRules,
      ...latencyRules,
      ...responseSizeRules,
      ...frontendRules,
      ...healthRules
    ];
    for (const rule of defaults) this.registerRule(rule);
  }

  registerRule(rule) {
    if (!rule || !rule.id || typeof rule.evaluate !== "function") {
      throw new Error("Rule must define id and evaluate(ctx).");
    }
    if (this.ruleIds.has(rule.id)) {
      this.rules = this.rules.filter(r => r.id !== rule.id);
    }
    this.ruleIds.add(rule.id);
    this.rules.push(rule);
  }

  listRules() {
    return this.rules.map(r => ({
      id: r.id,
      name: r.name,
      category: r.category,
      severity: r.severity,
      confidence: r.confidence,
      evidenceRequirements: r.evidenceRequirements || []
    }));
  }

  evaluate(context) {
    const candidates = [];
    for (const rule of this.rules) {
      try {
        const result = rule.evaluate(context);
        if (result) {
          if (Array.isArray(result)) candidates.push(...result.filter(Boolean));
          else candidates.push(result);
        }
      } catch {
        // Rule failure must never crash diagnostic engine or manager
      }
    }
    return candidates;
  }
}

module.exports = {
  RuleEngine
};
