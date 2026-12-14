const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { spawn } = require("node:child_process");

const {
  redactHeaders,
  parseAndRedactUrl,
  normalizeEndpointPath,
  validateBackendEvent,
  validateFrontendEvent
} = require("../api-monitor/request-tracker");
const {
  normalizeApiMonitorConfig,
  ApiEventStore
} = require("../api-monitor/event-store");
const {
  parseSourceMapMappings,
  lookupSourcePosition,
  SourceMapResolver,
  correlateLogs
} = require("../api-monitor/correlation");
const {
  computeStats,
  detectDuplicates,
  investigateLatency,
  generateAiContext
} = require("../api-monitor/diagnostics");

const PRELOAD_PATH = path.resolve(__dirname, "..", "api-preload.js").replace(/\\/g, "/");

test("request-tracker redacts sensitive headers and query parameters", () => {
  const headers = redactHeaders({
    Authorization: "Bearer super-secret-jwt",
    Cookie: "sid=12345",
    "X-API-Key": "abc",
    "Content-Type": "application/json"
  });
  assert.equal(headers.authorization, "[REDACTED]");
  assert.equal(headers.cookie, "[REDACTED]");
  assert.equal(headers["x-api-key"], "[REDACTED]");
  assert.equal(headers["content-type"], "application/json");

  const parsed = parseAndRedactUrl("/api/users?token=secret123&page=2&password=pw");
  assert.equal(parsed.path, "/api/users");
  assert.equal(parsed.queryParams.token, "[REDACTED]");
  assert.equal(parsed.queryParams.password, "[REDACTED]");
  assert.equal(parsed.queryParams.page, "2");
  assert.ok(!parsed.url.includes("secret123"));
  assert.ok(!parsed.url.includes("pw"));

  assert.equal(
    normalizeEndpointPath("/api/tickets/65f1234567890abcdef12345/items/42"),
    "/api/tickets/:objectId/items/:id"
  );
});

test("request-tracker rejects unknown serviceId spoofing", () => {
  const known = new Set(["svc-1"]);
  const bad = validateBackendEvent({ serviceId: "svc-evil", method: "GET", url: "/" }, known);
  assert.ok(bad.error);
  const ok = validateBackendEvent({ serviceId: "svc-1", method: "POST", url: "/x", statusCode: 201 }, known);
  assert.equal(ok.error, undefined);
  assert.equal(ok.event.statusCode, 201);
});

test("event-store enforces bounded retention and service isolation", () => {
  const store = new ApiEventStore();
  const cfgA = normalizeApiMonitorConfig({ enabled: true, retentionLimit: 50 });
  const cfgB = normalizeApiMonitorConfig({ enabled: true, retentionLimit: 50 });

  for (let i = 0; i < 65; i++) {
    store.recordBackendEvent({
      serviceId: "svc-a",
      requestId: `req-a-${i}`,
      method: "GET",
      url: `/api/a/${i}`,
      path: `/api/a/${i}`,
      normalizedEndpoint: "/api/a/:id",
      statusCode: 200,
      aborted: false,
      startTimeMs: 1000 + i,
      endTimeMs: 1010 + i,
      durationMs: 10,
      responseSizeBytes: 100
    }, cfgA);
  }
  store.recordBackendEvent({
    serviceId: "svc-b",
    requestId: "req-b-1",
    method: "POST",
    url: "/api/b",
    path: "/api/b",
    normalizedEndpoint: "/api/b",
    statusCode: 500,
    aborted: false,
    startTimeMs: 2000,
    endTimeMs: 2500,
    durationMs: 500,
    responseSizeBytes: 256
  }, cfgB);

  const eventsA = store.getEvents("svc-a");
  const eventsB = store.getEvents("svc-b");
  assert.equal(eventsA.length, 50);
  assert.equal(eventsA[0].requestId, "req-a-15");
  assert.equal(eventsB.length, 1);
  assert.equal(eventsB[0].classification, "server-error");

  store.clearServiceEvents("svc-a");
  assert.equal(store.getEvents("svc-a").length, 0);
  assert.equal(store.getEvents("svc-b").length, 1);
});

test("correlation merges frontend and backend events regardless of arrival order", () => {
  const store = new ApiEventStore();
  const cfg = normalizeApiMonitorConfig({ enabled: true });

  // Frontend arrives first
  const { event: fe } = validateFrontendEvent({
    requestId: "corr-123",
    method: "POST",
    url: "http://localhost:5001/api/tickets",
    statusCode: 500,
    durationMs: 120,
    origin: {
      component: "TicketCreateComponent",
      service: "TicketService",
      functionName: "createTicket",
      attributionMode: "http-context"
    }
  });
  const feRes = store.recordFrontendEvent(fe);
  assert.equal(feRes.pending, true);

  // Backend arrives second
  const stored = store.recordBackendEvent({
    serviceId: "svc-ticketing",
    requestId: "corr-123",
    method: "POST",
    url: "/api/tickets",
    path: "/api/tickets",
    normalizedEndpoint: "/api/tickets",
    statusCode: 500,
    aborted: false,
    startTimeMs: 10_000,
    endTimeMs: 10_115,
    durationMs: 115,
    responseSizeBytes: 200
  }, { ...cfg, serviceName: "Ticketing Service" });

  assert.equal(stored.hasFrontendCorrelation, true);
  assert.equal(stored.frontendTrace.component, "TicketCreateComponent");
  assert.equal(stored.frontendTrace.service, "TicketService");
});

test("correlateLogs distinguishes exact request ID vs timestamp approximation", () => {
  const ev = { requestId: "abc-999", startTimeMs: 10_000, endTimeMs: 10_200 };
  const logs = [
    { ts: 1_000, raw: "old", clean: "old log" },
    { ts: 9_500, raw: "near", clean: "near log without id" },
    { ts: 30_000, raw: "exact", clean: "error for request abc-999" }
  ];
  const matched = correlateLogs(ev, logs, 2000);
  assert.equal(matched.length, 2);
  assert.equal(matched[0].matchType, "timestamp-approx");
  assert.equal(matched[1].matchType, "request-id");
});

test("VLQ source map parser and localhost resolver map generated lines back to TS", async () => {
  // Simple Source Map v3: line 1 col 0 -> sources[0] line 10 col 4 (encoded VLQ: A, A, U, I -> 0,0,10,4)
  // 0 => A, 10 => 20 (10<<1) => U, 4 => 8 (4<<1) => I => "AAUI"
  const rawMap = {
    version: 3,
    sources: ["src/app/ticket.service.ts"],
    names: ["createTicket"],
    mappings: ";AAUIA"
  };
  const parsed = parseSourceMapMappings(rawMap);
  const pos = lookupSourcePosition(parsed, 2, 1);
  assert.equal(pos.sourceFile, "src/app/ticket.service.ts");
  assert.equal(pos.line, 11);
  assert.equal(pos.column, 5);
  assert.equal(pos.symbolName, "createTicket");

  // Also test localhost HTTP fetch via SourceMapResolver
  const srv = http.createServer((req, res) => {
    if (req.url === "/main.js.map") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(rawMap));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  try {
    const resolver = new SourceMapResolver();
    const resolved = await resolver.resolveLocation(`http://127.0.0.1:${port}/main.js`, 2, 1);
    assert.ok(resolved);
    assert.equal(resolved.sourceFile, "src/app/ticket.service.ts");
    assert.equal(resolved.line, 11);
  } finally {
    srv.close();
  }
});

test("diagnostics calculates stats, detects duplicates, and builds AI context", () => {
  const emptyStats = computeStats([], "all");
  assert.equal(emptyStats.total, 0);
  assert.equal(emptyStats.avgDurationMs, null);

  const now = Date.now();
  const events = [
    {
      id: "1", requestId: "r1", serviceId: "s1", method: "GET", url: "/api/dashboard", path: "/api/dashboard",
      normalizedEndpoint: "/api/dashboard", queryParams: {}, statusCode: 200, classification: "success",
      speedClass: "normal", isFailed: false, isSlow: false, isLargePayload: false,
      startTimeMs: now - 3000, endTimeMs: now - 2900, durationMs: 100, ttfbMs: 90, transferMs: 10,
      responseSizeBytes: 1024, frontendTrace: { component: "DashboardComponent", service: "DashService", functionName: "load" }
    },
    {
      id: "2", requestId: "r2", serviceId: "s1", method: "GET", url: "/api/dashboard", path: "/api/dashboard",
      normalizedEndpoint: "/api/dashboard", queryParams: {}, statusCode: 500, classification: "server-error",
      speedClass: "slow", isFailed: true, isSlow: true, isLargePayload: false,
      startTimeMs: now - 1000, endTimeMs: now + 500, durationMs: 1500, ttfbMs: 1450, transferMs: 50,
      responseSizeBytes: 512, errorMessage: "DB timeout",
      frontendTrace: { component: "HeaderComponent", service: "DashService", functionName: "load" }
    }
  ];

  const stats = computeStats(events, "all", { thresholds: { normalMaxMs: 300, moderateMaxMs: 1000, slowMaxMs: 3000, largePayloadBytes: 512000 } });
  assert.equal(stats.total, 2);
  assert.equal(stats.successful, 1);
  assert.equal(stats.failed, 1);
  assert.equal(stats.slow, 1);
  assert.equal(stats.avgDurationMs, 800);
  assert.equal(stats.maxDurationMs, 1500);

  const dups = detectDuplicates(events, 5000);
  assert.equal(dups.length, 1);
  assert.equal(dups[0].totalCalls, 2);
  assert.equal(dups[0].byComponent.DashboardComponent, 1);
  assert.equal(dups[0].byComponent.HeaderComponent, 1);

  const latency = investigateLatency(events[1], events, [], null);
  assert.equal(latency.endpointFrequency, 2);
  assert.ok(latency.recommendations.length > 0);

  const md = generateAiContext(events[1], { id: "s1", name: "Ticketing Service" }, [], latency);
  assert.ok(md.includes("# API Debugging Investigation"));
  assert.ok(md.includes("Ticketing Service"));
  assert.ok(md.includes("HeaderComponent"));
  assert.ok(md.includes("DB timeout"));
});

test("e2e preload captures CJS & ESM services, 200/400/500/slow/aborted, isolation, and survives manager disconnect", async () => {
  const captured = [];
  const telemetryServer = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/telemetry/backend") {
      let body = "";
      req.on("data", c => { body += c; });
      req.on("end", () => {
        try { captured.push(JSON.parse(body)); } catch {}
        res.writeHead(202);
        res.end("{}");
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(r => telemetryServer.listen(0, "127.0.0.1", r));
  const telemetryPort = telemetryServer.address().port;
  const telemetryUrl = `http://127.0.0.1:${telemetryPort}/api/telemetry/backend`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lsm-e2e-"));
  const cjsFile = path.join(tmpDir, "svc-cjs.js");
  const esmFile = path.join(tmpDir, "svc-esm.mjs");

  fs.writeFileSync(cjsFile, `
    const http = require("node:http");
    const server = http.createServer((req, res) => {
      if (req.url === "/ok") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true }));
      }
      if (req.url === "/bad") {
        res.writeHead(400, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "Invalid input", token: "secret-abc" }));
      }
      if (req.url === "/err") {
        res.writeHead(500, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ message: "Boom" }));
      }
      if (req.url === "/slow") {
        return setTimeout(() => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("slow-done");
        }, 120);
      }
      if (req.url === "/abort") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("partial-");
        return; // stays open until client destroys socket
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1", () => {
      console.log("CJS_PORT:" + server.address().port);
    });
  `);

  fs.writeFileSync(esmFile, `
    import http from "node:http";
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ esm: true }));
    });
    server.listen(0, "127.0.0.1", () => {
      console.log("ESM_PORT:" + server.address().port);
    });
  `);

  const spawnService = (scriptPath, serviceId, serviceName, portPrefix) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: {
        ...process.env,
        NODE_OPTIONS: `--require="${PRELOAD_PATH}"`,
        LSM_MONITOR_ENABLED: "1",
        LSM_SERVICE_ID: serviceId,
        LSM_SERVICE_NAME: serviceName,
        LSM_TELEMETRY_URL: telemetryUrl,
        LSM_CAPTURE_ERROR_BODY: "1"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${serviceName}: ${out}`)), 5000);
    child.stdout.on("data", chunk => {
      out += chunk.toString();
      const m = out.match(new RegExp(`${portPrefix}:(\\d+)`));
      if (m) {
        clearTimeout(timer);
        resolve({ child, port: Number(m[1]) });
      }
    });
    child.stderr.on("data", chunk => { out += chunk.toString(); });
    child.on("error", reject);
  });

  const httpGet = (port, urlPath, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: urlPath, method: "GET", headers }, res => {
      let body = "";
      res.on("data", c => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });

  let cjsProc = null;
  let esmProc = null;
  try {
    [cjsProc, esmProc] = await Promise.all([
      spawnService(cjsFile, "svc-cjs", "CJS Service", "CJS_PORT"),
      spawnService(esmFile, "svc-esm", "ESM Service", "ESM_PORT")
    ]);

    const rOk = await httpGet(cjsProc.port, "/ok", { "X-LSM-Request-Id": "fe-corr-1" });
    assert.equal(rOk.status, 200);
    const rBad = await httpGet(cjsProc.port, "/bad");
    assert.equal(rBad.status, 400);
    const rErr = await httpGet(cjsProc.port, "/err");
    assert.equal(rErr.status, 500);
    const rSlow = await httpGet(cjsProc.port, "/slow");
    assert.equal(rSlow.status, 200);
    const rEsm = await httpGet(esmProc.port, "/esm-ping");
    assert.equal(rEsm.status, 200);

    // Trigger aborted request
    await new Promise(resolve => {
      const req = http.get(`http://127.0.0.1:${cjsProc.port}/abort`, res => {
        res.once("data", () => {
          req.destroy();
          setTimeout(resolve, 60);
        });
      });
      req.on("error", () => resolve());
    });

    // Wait briefly for fire-and-forget telemetry delivery
    await new Promise(r => setTimeout(r, 200));

    const cjsEvents = captured.filter(e => e.serviceId === "svc-cjs");
    const esmEvents = captured.filter(e => e.serviceId === "svc-esm");
    assert.equal(esmEvents.length, 1);
    assert.equal(esmEvents[0].url, "/esm-ping");

    const byUrl = Object.fromEntries(cjsEvents.map(e => [e.url, e]));
    assert.equal(byUrl["/ok"].statusCode, 200);
    assert.equal(byUrl["/ok"].requestId, "fe-corr-1");
    assert.equal(byUrl["/ok"].responseSizeBytes, Buffer.byteLength(JSON.stringify({ ok: true })));

    assert.equal(byUrl["/bad"].statusCode, 400);
    const known = new Set(["svc-cjs"]);
    const validatedBad = validateBackendEvent(byUrl["/bad"], known);
    assert.equal(validatedBad.event.errorSnippet.error, "Invalid input");
    assert.equal(validatedBad.event.errorSnippet.token, "[REDACTED]");

    assert.equal(byUrl["/err"].statusCode, 500);
    assert.ok(byUrl["/slow"].durationMs >= 100);
    assert.equal(byUrl["/abort"].aborted, true);

    // Manager disconnection resilience: close telemetryServer and confirm CJS service still responds cleanly
    await new Promise(r => telemetryServer.close(r));
    const afterDisconnect = await httpGet(cjsProc.port, "/ok");
    assert.equal(afterDisconnect.status, 200);
  } finally {
    try { telemetryServer.close(); } catch {}
    if (cjsProc?.child) cjsProc.child.kill();
    if (esmProc?.child) esmProc.child.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("full server.js lifecycle: Express app start/stop, SSE stream, Angular correlation, clear-logs isolation, and AI context", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lsm-srv-"));
  const dataFile = path.join(tmpDir, "services.json");
  const pidsFile = path.join(tmpDir, ".pids.json");
  const svcDir = path.join(tmpDir, "sample-express-svc");
  fs.mkdirSync(svcDir, { recursive: true });
  fs.writeFileSync(dataFile, "[]");

  const expressNm = "D:\\Adams\\ABG-PORTAL\\BBBackendFramwork\\BBForms-service\\node_modules\\express";
  const hasExpress = fs.existsSync(expressNm);
  const appScript = path.join(svcDir, "app.js");

  if (hasExpress) {
    fs.writeFileSync(appScript, `
      const express = require(${JSON.stringify(expressNm)});
      const app = express();
      app.get("/health", (req, res) => res.status(200).json({ ok: true }));
      app.post("/api/items", (req, res) => res.status(400).json({ error: "Bad payload", password: "hidden" }));
      app.get("/api/crash", (req, res) => {
        console.error("Crash handler invoked reqId=" + (req.headers["x-lsm-request-id"] || "none"));
        res.status(500).json({ message: "Database failure" });
      });
      app.get("/api/slow", (req, res) => setTimeout(() => res.status(200).send("done"), 120));
      const srv = app.listen(0, "127.0.0.1", () => {
        console.log("EXPRESS_READY:" + srv.address().port);
      });
    `);
  } else {
    fs.writeFileSync(appScript, `
      const http = require("node:http");
      const srv = http.createServer((req, res) => {
        if (req.url.startsWith("/health")) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end('{"ok":true}'); }
        if (req.url.startsWith("/api/items")) { res.writeHead(400, { "Content-Type": "application/json" }); return res.end('{"error":"Bad payload","password":"hidden"}'); }
        if (req.url.startsWith("/api/crash")) { console.error("Crash handler invoked reqId=" + (req.headers["x-lsm-request-id"] || "none")); res.writeHead(500, { "Content-Type": "application/json" }); return res.end('{"message":"Database failure"}'); }
        if (req.url.startsWith("/api/slow")) { return setTimeout(() => { res.writeHead(200); res.end("done"); }, 120); }
        res.writeHead(404); res.end();
      });
      srv.listen(0, "127.0.0.1", () => console.log("EXPRESS_READY:" + srv.address().port));
    `);
  }

  const serverPath = path.resolve(__dirname, "..", "server.js");
  const managerProc = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      LSM_PORT: "0",
      LSM_DATA_FILE: dataFile,
      LSM_PIDS_FILE: pidsFile
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  const managerPort = await new Promise((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error(`server.js startup timeout: ${buf}`)), 5000);
    managerProc.stdout.on("data", d => {
      buf += d.toString();
      const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        clearTimeout(t);
        resolve(Number(m[1]));
      }
    });
    managerProc.stderr.on("data", d => { buf += d.toString(); });
  });

  const reqJson = (port, method, urlPath, body, headers = {}) => new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: urlPath,
      method,
      headers: {
        ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, res => {
      let raw = "";
      res.on("data", c => { raw += c; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode, data: raw ? JSON.parse(raw) : raw, raw }); }
        catch { resolve({ status: res.statusCode, data: raw, raw }); }
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });

  let sseReq = null;
  const sseEvents = [];

  try {
    // Verify static assets serve cleanly
    const [idxRes, cssRes, jsRes] = await Promise.all([
      reqJson(managerPort, "GET", "/"),
      reqJson(managerPort, "GET", "/api-monitor.css"),
      reqJson(managerPort, "GET", "/api-monitor.js")
    ]);
    assert.equal(idxRes.status, 200);
    assert.equal(cssRes.status, 200);
    assert.equal(jsRes.status, 200);

    // Connect SSE listener
    await new Promise(resolve => {
      sseReq = http.get(`http://127.0.0.1:${managerPort}/api/events`, res => {
        res.on("data", chunk => {
          for (const line of chunk.toString().split("\n\n")) {
            if (line.startsWith("data: ")) {
              try { sseEvents.push(JSON.parse(line.slice(6))); } catch {}
            }
          }
        });
        resolve();
      });
    });

    // Register service
    const created = await reqJson(managerPort, "POST", "/api/services", {
      name: "Express Sample",
      cwd: svcDir,
      command: "node app.js"
    });
    assert.equal(created.status, 201);
    const serviceId = created.data.id;

    // Enable API monitor opt-in + error body snippet
    const cfgRes = await reqJson(managerPort, "PUT", `/api/services/${serviceId}/api-monitor`, {
      enabled: true,
      captureErrorBody: true,
      thresholds: { normalMaxMs: 50, moderateMaxMs: 100, slowMaxMs: 300, largePayloadBytes: 512000 }
    });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.data.config.enabled, true);

    // Start service via manager
    const startRes = await reqJson(managerPort, "POST", `/api/services/${serviceId}/start`);
    assert.equal(startRes.status, 200);

    // Wait for EXPRESS_READY port in logs
    let appPort = null;
    for (let i = 0; i < 40; i++) {
      const list = await reqJson(managerPort, "GET", "/api/services");
      const svc = list.data.find(s => s.id === serviceId);
      const line = (svc?.logs || []).find(l => l.includes("EXPRESS_READY:"));
      if (line) {
        appPort = Number(line.match(/EXPRESS_READY:(\d+)/)[1]);
        break;
      }
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(appPort, "Sample Express app should start and log its listening port");

    // Send frontend telemetry first, then matching backend request
    const feRes = await reqJson(managerPort, "POST", "/api/telemetry/frontend", {
      type: "frontend",
      requestId: "ng-req-400",
      timestampMs: Date.now(),
      method: "POST",
      url: `http://127.0.0.1:${appPort}/api/items?token=secret123`,
      statusCode: 400,
      durationMs: 42,
      origin: {
        component: "TicketCreateComponent",
        service: "TicketService",
        functionName: "createItem",
        sourceFile: "src/app/ticket.service.ts",
        line: 84,
        column: 10,
        attributionMode: "http-context"
      }
    }, { Origin: "http://localhost:4400" });
    assert.equal(feRes.status, 202);

    await reqJson(appPort, "GET", "/health");
    await reqJson(appPort, "POST", "/api/items?token=secret123", { name: "x" }, { "X-LSM-Request-Id": "ng-req-400" });
    await reqJson(appPort, "GET", "/api/crash", undefined, { "X-LSM-Request-Id": "be-crash-500" });
    await reqJson(appPort, "GET", "/api/slow");

    // Wait for telemetry & logs to settle
    await new Promise(r => setTimeout(r, 250));

    const apiEventsRes = await reqJson(managerPort, "GET", `/api/services/${serviceId}/api-events`);
    assert.equal(apiEventsRes.status, 200);
    assert.equal(apiEventsRes.data.status, "active");
    assert.equal(apiEventsRes.data.stats.total, 4);
    assert.equal(apiEventsRes.data.stats.failed, 2);
    assert.ok(apiEventsRes.data.stats.slow >= 1);

    const badEvent = apiEventsRes.data.events.find(e => e.path === "/api/items");
    assert.ok(badEvent);
    assert.equal(badEvent.frontendTrace?.component, "TicketCreateComponent");
    assert.equal(badEvent.queryParams.token, "[REDACTED]");
    assert.equal(badEvent.errorSnippet.password, "[REDACTED]");

    const crashEvent = apiEventsRes.data.events.find(e => e.path === "/api/crash");
    assert.ok(crashEvent);
    const detailRes = await reqJson(managerPort, "GET", `/api/services/${serviceId}/api-events/${crashEvent.id}`);
    assert.equal(detailRes.status, 200);
    assert.ok(detailRes.data.relatedLogs.some(l => l.matchType === "request-id" && l.clean.includes("be-crash-500")));
    assert.ok(detailRes.data.aiContext.includes("# API Debugging Investigation"));
    assert.ok(detailRes.data.aiContext.includes("Database failure"));

    // Verify SSE streamed api-event
    assert.ok(sseEvents.some(e => e.type === "api-event" && e.serviceId === serviceId));

    // Verify clearing API history preserves console logs
    const clearApi = await reqJson(managerPort, "POST", `/api/services/${serviceId}/api-events/clear`);
    assert.equal(clearApi.status, 200);
    const afterClear = await reqJson(managerPort, "GET", `/api/services/${serviceId}/api-events`);
    assert.equal(afterClear.data.events.length, 0);
    const svcListAfter = await reqJson(managerPort, "GET", "/api/services");
    const svcAfter = svcListAfter.data.find(s => s.id === serviceId);
    assert.ok(svcAfter.logs.length > 0, "Console logs must remain intact when clearing API history");

    // Stop & remove service cleanly
    const stopRes = await reqJson(managerPort, "POST", `/api/services/${serviceId}/stop`);
    assert.equal(stopRes.status, 200);
    const delRes = await reqJson(managerPort, "DELETE", `/api/services/${serviceId}`);
    assert.equal(delRes.status, 200);

    // Regression: npm start with .npmrc node-options=--experimental-vm-modules must preserve preload
    const npmSvcDir = path.join(tmpDir, "npmrc-esm-svc");
    fs.mkdirSync(npmSvcDir, { recursive: true });
    fs.writeFileSync(path.join(npmSvcDir, ".npmrc"), "node-options=--experimental-vm-modules\n");
    fs.writeFileSync(path.join(npmSvcDir, "package.json"), JSON.stringify({
      name: "npmrc-esm-svc",
      type: "module",
      scripts: { start: "node server.mjs" }
    }));
    fs.writeFileSync(path.join(npmSvcDir, "server.mjs"), `
      import http from "node:http";
      const srv = http.createServer((req, res) => { res.writeHead(200); res.end("ok-npmrc"); });
      srv.listen(0, "127.0.0.1", () => console.log("NPMRC_READY:" + srv.address().port));
    `);

    const npmCreated = await reqJson(managerPort, "POST", "/api/services", {
      name: "Npmrc ESM",
      cwd: npmSvcDir,
      command: "npm start"
    });
    assert.equal(npmCreated.status, 201);
    const npmId = npmCreated.data.id;
    await reqJson(managerPort, "PUT", `/api/services/${npmId}/api-monitor`, { enabled: true });
    const npmStart = await reqJson(managerPort, "POST", `/api/services/${npmId}/start`);
    assert.equal(npmStart.status, 200);

    let npmAppPort = null;
    for (let i = 0; i < 40; i++) {
      const list = await reqJson(managerPort, "GET", "/api/services");
      const svc = list.data.find(s => s.id === npmId);
      const line = (svc?.logs || []).find(l => l.includes("NPMRC_READY:"));
      if (line) {
        npmAppPort = Number(line.match(/NPMRC_READY:(\d+)/)[1]);
        break;
      }
      await new Promise(r => setTimeout(r, 150));
    }
    assert.ok(npmAppPort, "npm start with .npmrc should listen");
    await reqJson(npmAppPort, "GET", "/npmrc-check");
    await new Promise(r => setTimeout(r, 250));
    const npmEvents = await reqJson(managerPort, "GET", `/api/services/${npmId}/api-events`);
    assert.equal(npmEvents.data.events.length, 1, "Preload must survive .npmrc node-options overwrite");
    assert.equal(npmEvents.data.events[0].url, "/npmrc-check");
    await reqJson(managerPort, "POST", `/api/services/${npmId}/stop`);
  } finally {
    if (sseReq) sseReq.destroy();
    managerProc.kill();
    await new Promise(r => setTimeout(r, 150));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
