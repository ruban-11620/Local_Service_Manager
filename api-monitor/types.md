# API Monitor Telemetry & Event Types

## 1. Backend Telemetry Event (`POST /api/telemetry/backend`)

Sent asynchronously by `api-preload.js` from a monitored Node.js service.

```json
{
  "type": "backend",
  "serviceId": "uuid",
  "serviceName": "Tickting service",
  "pid": 12345,
  "runtime": {
    "nodeVersion": "v22.14.0",
    "platform": "win32"
  },
  "requestId": "uuid-or-correlation-id",
  "method": "POST",
  "url": "/api/tickets/create?filter=open",
  "path": "/api/tickets/create",
  "queryParams": { "filter": "open" },
  "statusCode": 500,
  "aborted": false,
  "startTimeMs": 1734150000000,
  "endTimeMs": 1734150000450,
  "durationMs": 450.2,
  "ttfbMs": 442.1,
  "transferMs": 8.1,
  "requestSizeBytes": 128,
  "responseSizeBytes": 512,
  "throughputBytesPerSec": 63209,
  "clientIp": "127.0.0.1",
  "requestContentType": "application/json",
  "responseContentType": "application/json; charset=utf-8",
  "requestHeaders": { "accept": "application/json" },
  "responseHeaders": { "content-type": "application/json; charset=utf-8" },
  "errorSnippet": {
    "message": "Ticket validation failed",
    "name": "ValidationError"
  },
  "backendTrace": {
    "route": null,
    "controller": null,
    "exceptionType": "ValidationError",
    "exceptionMessage": "Ticket validation failed",
    "stack": null
  }
}
```

## 2. Frontend Telemetry Event (`POST /api/telemetry/frontend`)

Sent optionally by the Angular `api-observer` integration.

```json
{
  "type": "frontend",
  "requestId": "uuid-matching-X-LSM-Request-Id",
  "timestampMs": 1734149999990,
  "method": "POST",
  "url": "http://localhost:5001/api/tickets/create",
  "targetPort": 5001,
  "statusCode": 500,
  "networkError": false,
  "errorMessage": "Http failure response for ...",
  "durationMs": 468,
  "origin": {
    "component": "TicketCreateComponent",
    "service": "TicketService",
    "functionName": "createTicket",
    "sourceFile": "projects/ticketing_system_ui/src/app/services/ticket.service.ts",
    "line": 84,
    "column": 12,
    "stack": "Error\n    at TicketService.createTicket (...)"
  }
}
```

## 3. Normalized Stored Event (`ApiEvent`)

Stored per service in `api-monitor/event-store.js` (bounded ring buffer, default 1000 events).

- `classification`: `"success"` (2xx) | `"redirect"` (3xx) | `"client-error"` (4xx) | `"server-error"` (5xx) | `"aborted"` | `"network-error"`
- `speedClass`: `"normal"` | `"moderate"` | `"slow"` | `"critical"`
- `isFailed`: `boolean` (`4xx`, `5xx`, `aborted`, or `network-error`)
- `isSlow`: `boolean` (`durationMs >= thresholds.moderateMaxMs` or `slowMaxMs` depending on filter; flagged visibly for `slow`/`critical` and `moderate`)
- `isLargePayload`: `boolean` (`responseSizeBytes >= thresholds.largePayloadBytes`)
- `normalizedEndpoint`: path with IDs/UUIDs normalized to `:id` for duplicate & latency grouping

## 4. Security & Privacy Rules

- `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key`, `X-Access-Key`, `X-Auth-Token`, and CSRF headers are stripped before storage.
- Sensitive query keys (`password`, `token`, `secret`, `api_key`, `auth`, `jwt`, `session`, `otp`, etc.) are replaced with `"[REDACTED]"`.
- Request bodies are never captured by default; optional error-response snippets are opt-in, capped in bytes, and sanitized.
- All endpoints bind strictly to `127.0.0.1` and validate/clamp incoming payload fields.
