"use strict";

const { SEVERITY } = require("../utils/severity");

const STATUS_PROFILES = {
  400: {
    label: "Bad Request",
    severity: SEVERITY.MEDIUM,
    confidence: "high",
    causes: [
      "Request payload validation rejected missing, malformed, or out-of-range fields.",
      "Mismatch between frontend request schema and backend validator."
    ],
    areas: ["Request validation middleware / DTO schema", "Frontend payload builder", "Route parameter parsing"],
    suggestions: [
      "Compare the frontend request payload against the backend validation schema.",
      "Inspect the returned error snippet or validation message for exact rejected fields."
    ]
  },
  401: {
    label: "Unauthorized",
    severity: SEVERITY.LOW,
    confidence: "medium",
    causes: [
      "Expected unauthenticated check (e.g., anonymous page load before login).",
      "Missing, expired, or invalid JWT / session token."
    ],
    areas: ["Authentication middleware", "Frontend auth interceptor", "Token expiry / refresh logic"],
    suggestions: [
      "Confirm whether this endpoint is expected to return 401 when unauthenticated.",
      "If unexpected while logged in, verify Authorization/access-token headers and token expiration."
    ]
  },
  403: {
    label: "Forbidden",
    severity: SEVERITY.MEDIUM,
    confidence: "medium",
    causes: [
      "Authenticated user lacks required role, permission, or tenant right.",
      "CSRF validation or security middleware rejected the request."
    ],
    areas: ["Authorization / RBAC guard", "CSRF middleware", "Tenant / company access rights check"],
    suggestions: [
      "Verify user roles/rights assigned for this endpoint.",
      "Check whether required CSRF or context headers (x-csrf-token, company/tenant ID) were sent."
    ]
  },
  404: {
    label: "Not Found",
    severity: SEVERITY.MEDIUM,
    confidence: "high",
    causes: [
      "Requested route path or HTTP method is not registered on the backend router.",
      "Resource ID does not exist in the database, or frontend base URL has a path mismatch."
    ],
    areas: ["Backend route registration", "Frontend API URL configuration", "Resource lookup query"],
    suggestions: [
      "Verify the route path and HTTP method in the backend router.",
      "Check the frontend environment/service base URL for missing prefixes or typos."
    ]
  },
  408: {
    label: "Request Timeout",
    severity: SEVERITY.HIGH,
    confidence: "high",
    causes: [
      "Client or server timed out waiting for the full request payload or processing.",
      "Slow upload stream or blocked event loop."
    ],
    areas: ["Server request timeout settings", "Body parser / upload stream", "Long-running synchronous work"],
    suggestions: [
      "Inspect timeout configuration and slow upstream dependencies on this endpoint.",
      "Check if large uploads or stalled clients are holding open sockets."
    ]
  },
  409: {
    label: "Conflict",
    severity: SEVERITY.MEDIUM,
    confidence: "high",
    causes: [
      "Duplicate unique key or concurrent state modification conflict.",
      "Idempotency or optimistic lock mismatch."
    ],
    areas: ["Unique index constraints", "State transition / duplicate-check handler", "Concurrent frontend submits"],
    suggestions: [
      "Inspect unique constraints or duplicate-check logic for this resource.",
      "Verify the UI prevents accidental double-submission on save/create actions."
    ]
  },
  422: {
    label: "Validation Error",
    severity: SEVERITY.MEDIUM,
    confidence: "high",
    causes: [
      "Request syntax was valid JSON, but business or schema rules failed.",
      "Invalid enum value, reference ID, or constraint violation."
    ],
    areas: ["Domain validation rules", "Schema validator (Zod/Joi/Mongoose)", "Form validation on frontend"],
    suggestions: [
      "Inspect the validation rule error details for the rejected field.",
      "Ensure frontend form validation enforces the same rules before submission."
    ]
  },
  429: {
    label: "Rate Limited",
    severity: SEVERITY.HIGH,
    confidence: "high",
    causes: [
      "Client exceeded the configured rate-limit window.",
      "Repeated polling, duplicate subscriptions, or retry loop triggered throttling."
    ],
    areas: ["Rate limiter middleware", "Frontend polling / retry behavior", "Duplicate API calls"],
    suggestions: [
      "Check for duplicate subscriptions or aggressive retry loops hitting this endpoint.",
      "Verify whether local dev rate-limiter thresholds need adjustment or request caching."
    ]
  },
  500: {
    label: "Internal Server Error",
    severity: SEVERITY.CRITICAL,
    confidence: "high",
    causes: [
      "Unhandled exception inside route controller, middleware, or service layer.",
      "Database query error or unexpected null/undefined runtime failure."
    ],
    areas: ["Backend route controller", "Service business logic", "Database operations", "Global error handler logs"],
    suggestions: [
      "Inspect the backend controller and service method handling this route.",
      "Review correlated console/error logs and exception stack trace around this timestamp.",
      "Check database queries and downstream service responses for unexpected null values."
    ]
  },
  502: {
    label: "Bad Gateway",
    severity: SEVERITY.CRITICAL,
    confidence: "high",
    causes: [
      "Upstream downstream service returned an invalid response or refused connection.",
      "Inter-service HTTP call failed."
    ],
    areas: ["Outbound HTTP client calls", "Target downstream service health", "Gateway/proxy routing"],
    suggestions: [
      "Check whether the dependent downstream service is running and healthy.",
      "Inspect outbound HTTP client error handling and target service URLs."
    ]
  },
  503: {
    label: "Service Unavailable",
    severity: SEVERITY.CRITICAL,
    confidence: "high",
    causes: [
      "Service dependency (DB/Redis/downstream service) is unavailable or overloaded.",
      "Service is still booting or readiness check failed."
    ],
    areas: ["Service readiness probe", "Database/Redis connection state", "Dependency health"],
    suggestions: [
      "Inspect database and cache connection status in the service logs.",
      "Confirm all required dependent services are started."
    ]
  },
  504: {
    label: "Gateway Timeout",
    severity: SEVERITY.CRITICAL,
    confidence: "high",
    causes: [
      "Downstream service or database call exceeded the gateway timeout.",
      "Deadlocked query or hung external API request."
    ],
    areas: ["Downstream HTTP timeouts", "Database query execution time", "External API calls"],
    suggestions: [
      "Identify which downstream service or query blocked beyond the timeout.",
      "Check slow logs on the dependent service."
    ]
  }
};

function isStaticNoise404(event) {
  return event.statusCode === 404 && /\.(?:ico|map|woff2?|png|svg|css)$/i.test(event.path || "");
}

const rules = [
  {
    id: "api.http-status-failure",
    name: "HTTP Failure Response",
    category: "api-failure",
    severity: SEVERITY.HIGH,
    confidence: "high",
    evidenceRequirements: ["HTTP status >= 400 (or classified failure)", "Request method and path"],
    evaluate(ctx) {
      const ev = ctx.event;
      if (!ev || ctx.eventType !== "api") return null;
      if (ev.aborted || ev.networkError) return null;
      const code = Number(ev.statusCode);
      if (!Number.isFinite(code) || code < 400) return null;
      if (isStaticNoise404(ev)) return null;

      const profile = STATUS_PROFILES[code] || {
        label: code >= 500 ? "Server Error" : "Client Error",
        severity: code >= 500 ? SEVERITY.CRITICAL : SEVERITY.MEDIUM,
        confidence: "medium",
        causes: [code >= 500 ? "Unhandled server-side failure." : "Client request rejected by server."],
        areas: ["Route handler", "Middleware", "Service logs"],
        suggestions: ["Inspect correlated console logs and response error details."]
      };

      const endpoint = `${ev.method} ${ev.normalizedEndpoint || ev.path}`;
      const evidence = [
        { type: "fact", label: "HTTP Status", value: `${code} (${profile.label})` },
        { type: "fact", label: "Endpoint", value: `${ev.method} ${ev.url}` },
        { type: "fact", label: "Duration", value: `${ev.durationMs}ms` }
      ];
      if (ev.errorMessage) {
        evidence.push({ type: "fact", label: "Captured Error Message", value: ev.errorMessage });
      }
      if (ev.frontendTrace && ev.frontendTrace.component && ev.frontendTrace.component !== "Unknown") {
        evidence.push({
          type: "fact",
          label: "Frontend Origin",
          value: `${ev.frontendTrace.component}${ev.frontendTrace.service && ev.frontendTrace.service !== "Unknown" ? ` -> ${ev.frontendTrace.service}` : ""}`
        });
      }

      return {
        ruleId: this.id,
        dedupKey: `${ev.serviceId}::${this.id}::${code}::${endpoint}`,
        title: `HTTP ${code} ${profile.label} on ${endpoint}`,
        description: code === 401
          ? `Observed HTTP 401 Unauthorized on ${endpoint}. Single 401 responses can be normal unauthenticated checks; review if triggered by an authenticated session.`
          : `Observed HTTP ${code} (${profile.label}) response from ${ev.serviceName || ev.serviceId} on ${endpoint}.`,
        category: this.category,
        severity: profile.severity,
        confidence: profile.confidence,
        serviceId: ev.serviceId,
        serviceName: ev.serviceName,
        endpoint,
        httpStatus: code,
        timestampMs: ev.startTimeMs,
        errorMessage: ev.errorMessage || null,
        evidence,
        possibleCauses: profile.causes,
        investigationAreas: profile.areas,
        suggestions: profile.suggestions
      };
    }
  },
  {
    id: "api.request-aborted",
    name: "Aborted HTTP Request",
    category: "api-failure",
    severity: SEVERITY.MEDIUM,
    confidence: "high",
    evidenceRequirements: ["aborted === true"],
    evaluate(ctx) {
      const ev = ctx.event;
      if (!ev || ctx.eventType !== "api" || !ev.aborted) return null;
      const endpoint = `${ev.method} ${ev.normalizedEndpoint || ev.path}`;
      return {
        ruleId: this.id,
        dedupKey: `${ev.serviceId}::${this.id}::${endpoint}`,
        title: `Aborted Request on ${endpoint}`,
        description: `Client connection terminated prematurely before response completion on ${endpoint}.`,
        category: this.category,
        severity: SEVERITY.MEDIUM,
        confidence: "high",
        serviceId: ev.serviceId,
        serviceName: ev.serviceName,
        endpoint,
        httpStatus: ev.statusCode ?? null,
        timestampMs: ev.startTimeMs,
        errorMessage: ev.errorMessage || "Client socket closed before response finished",
        evidence: [
          { type: "fact", label: "Connection State", value: "Aborted before finish" },
          { type: "fact", label: "Elapsed Before Abort", value: `${ev.durationMs}ms` },
          { type: "fact", label: "Bytes Written", value: `${ev.responseSizeBytes || 0} bytes` }
        ],
        possibleCauses: [
          "Browser navigated away or Angular unsubscribed (e.g. switchMap cancellation) mid-flight.",
          "Client timeout expired before server finished responding.",
          "Slow backend response caused user or proxy disconnect."
        ],
        investigationAreas: ["Frontend subscription lifecycle (switchMap/takeUntil)", "Server latency before first byte", "Client HTTP timeout settings"],
        suggestions: [
          "Check if this abort occurred alongside high server duration (timeout).",
          "If triggered by Angular route change or typeahead switchMap, intentional cancellation is normal."
        ]
      };
    }
  },
  {
    id: "api.connection-failure",
    name: "Connection / Network Failure",
    category: "api-failure",
    severity: SEVERITY.HIGH,
    confidence: "high",
    evidenceRequirements: ["networkError === true"],
    evaluate(ctx) {
      const ev = ctx.event;
      if (!ev || ctx.eventType !== "api" || !ev.networkError) return null;
      const endpoint = `${ev.method} ${ev.normalizedEndpoint || ev.path}`;
      return {
        ruleId: this.id,
        dedupKey: `${ev.serviceId}::${this.id}::${endpoint}`,
        title: `Network / Connection Failure on ${endpoint}`,
        description: `Client observed a network failure (HTTP status 0) calling ${endpoint}.`,
        category: this.category,
        severity: SEVERITY.HIGH,
        confidence: "high",
        serviceId: ev.serviceId,
        serviceName: ev.serviceName,
        endpoint,
        httpStatus: 0,
        timestampMs: ev.startTimeMs,
        errorMessage: ev.errorMessage || "Network failure (connection refused, stopped service, or CORS block)",
        evidence: [
          { type: "fact", label: "Client Status", value: "0 (Network Failure)" },
          { type: "fact", label: "URL", value: ev.url }
        ],
        possibleCauses: [
          "Target backend service is stopped, crashed, or still booting.",
          "CORS preflight blocked the request or disallowed a custom header.",
          "Wrong port or host configured in frontend environment."
        ],
        investigationAreas: ["Service process status", "Browser DevTools CORS/network error", "Backend CORS allowedHeaders & origin config"],
        suggestions: [
          "Verify the target service is running and listening on the expected port.",
          "Check backend logs for `[CORS] Blocked origin` or startup crashes."
        ]
      };
    }
  }
];

module.exports = {
  STATUS_PROFILES,
  rules
};
