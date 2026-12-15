"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");

const { DiagnosticEngine } = require("../diagnostics/diagnostic-engine");
const { redactText } = require("../diagnostics/utils/redaction");

function makeService(id = "svc-1", name = "User Service", logMeta = []) {
  return { id, name, logMeta };
}

function makeApiEvent(overrides = {}) {
  const now = overrides.startTimeMs || Date.now();
  return {
    id: overrides.id || `ev-${Math.random().toString(36).slice(2)}`,
    requestId: overrides.requestId || `req-${Math.random().toString(36).slice(2)}`,
    serviceId: overrides.serviceId || "svc-1",
    serviceName: overrides.serviceName || "User Service",
    method: overrides.method || "GET",
    url: overrides.url || "/api/users",
    path: overrides.path || "/api/users",
    normalizedEndpoint: overrides.normalizedEndpoint || "/api/users",
    queryParams: overrides.queryParams || {},
    statusCode: overrides.statusCode !== undefined ? overrides.statusCode : 200,
    aborted: Boolean(overrides.aborted),
    networkError: Boolean(overrides.networkError),
    isFailed: Boolean(overrides.isFailed),
    durationMs: overrides.durationMs ?? 40,
    ttfbMs: overrides.ttfbMs !== undefined ? overrides.ttfbMs : 35,
    transferMs: overrides.transferMs !== undefined ? overrides.transferMs : 5,
    requestSizeBytes: overrides.requestSizeBytes ?? null,
    responseSizeBytes: overrides.responseSizeBytes ?? 512,
    errorMessage: overrides.errorMessage || null,
    errorSnippet: overrides.errorSnippet || null,
    frontendTrace: overrides.frontendTrace || null,
    backendTrace: overrides.backendTrace || null,
    startTimeMs: now,
    endTimeMs: now + (overrides.durationMs ?? 40)
  };
}

test("1 & 2. HTTP 500 detection and HTTP 401 classification (single vs spike)", () => {
  const engine = new DiagnosticEngine();
  const svc = makeService("svc-auth", "Auth Service");

  // Single 401 should be classified as low severity (may be expected unauthenticated check)
  const ev401 = makeApiEvent({ serviceId: svc.id, serviceName: svc.name, statusCode: 401, isFailed: true, url: "/api/profile", path: "/api/profile", normalizedEndpoint: "/api/profile" });
  const r401 = engine.onApiEvent(ev401, svc, [ev401]);
  assert.equal(r401.length, 1);
  assert.equal(r401[0].issue.severity, "low");
  assert.ok(r401[0].issue.possibleCauses.some(c => /expected unauthenticated/i.test(c)));

  // Repeated 401 spike (3+ in 60s) should trigger authentication spike rule (high severity)
  const ev401_2 = makeApiEvent({ serviceId: svc.id, serviceName: svc.name, statusCode: 401, isFailed: true });
  const ev401_3 = makeApiEvent({ serviceId: svc.id, serviceName: svc.name, statusCode: 401, isFailed: true });
  engine.onApiEvent(ev401_2, svc, [ev401, ev401_2]);
  const rSpike = engine.onApiEvent(ev401_3, svc, [ev401, ev401_2, ev401_3]);
  assert.ok(rSpike.some(r => r.issue.ruleId === "auth.repeated-401-403-spike" && r.issue.severity === "high"));

  // HTTP 500 should be critical severity
  const ev500 = makeApiEvent({ serviceId: svc.id, serviceName: svc.name, method: "POST", url: "/api/tickets", path: "/api/tickets", normalizedEndpoint: "/api/tickets", statusCode: 500, isFailed: true, errorMessage: "MongoServerError: failed" });
  const r500 = engine.onApiEvent(ev500, svc, [ev500]);
  assert.ok(r500.some(r => r.issue.ruleId === "api.http-status-failure" && r.issue.severity === "critical"));
});

test("3, 4 & 5. Slow API, large response, and duplicate request detection", () => {
  const engine = new DiagnosticEngine();
  const svc = makeService();
  const now = Date.now();

  const slowEv = makeApiEvent({
    id: "slow-1",
    durationMs: 3500,
    ttfbMs: 3400,
    transferMs: 100,
    responseSizeBytes: 1024 * 1024, // 1 MB
    startTimeMs: now,
    frontendTrace: { component: "DashboardComponent", service: "DashService", functionName: "load" }
  });
  const dupEv = makeApiEvent({
    id: "dup-2",
    durationMs: 150,
    startTimeMs: now + 50,
    frontendTrace: { component: "HeaderComponent", service: "DashService", functionName: "load" }
  });

  const res1 = engine.onApiEvent(slowEv, svc, [slowEv]);
  assert.ok(res1.some(r => r.issue.ruleId === "latency.slow-api-response" && r.issue.severity === "critical"));
  assert.ok(res1.some(r => r.issue.ruleId === "size.large-response-payload"));

  const res2 = engine.onApiEvent(dupEv, svc, [slowEv, dupEv]);
  const dupIssue = res2.find(r => r.issue.ruleId === "pattern.duplicate-api-calls")?.issue;
  assert.ok(dupIssue);
  assert.ok(dupIssue.description.includes("not automatically bugs"));
  assert.ok(dupIssue.suggestions.some(s => /subscriptions|caching/i.test(s)));
});

test("6 & 7. Service crash detection (ignores user stop) and sustained memory / leak detection (ignores single spike)", () => {
  const engine = new DiagnosticEngine();
  engine.updateSettings({
    resources: {
      highMemoryBytes: 500 * 1024 * 1024,
      highCpuPct: 80,
      sustainedSamples: 3,
      memoryGrowthSamples: 4,
      memoryGrowthMinBytes: 50 * 1024 * 1024,
      restartLoopCount: 3,
      restartLoopWindowMs: 60_000
    }
  });
  const svc = makeService("svc-h", "Worker Service");

  // False positive guard: intentional user stop with code 1 must NOT trigger crash issue
  const intentionalStop = engine.onProcessExit(svc, { code: 1, signal: null, stopRequested: true, timestampMs: Date.now() });
  assert.equal(intentionalStop.length, 0);

  // Unexpected crash triggers critical exit issue; 3 crashes trigger restart-loop
  const t = Date.now();
  const crash1 = engine.onProcessExit(svc, { code: 1, signal: null, stopRequested: false, timestampMs: t });
  assert.ok(crash1.some(r => r.issue.ruleId === "health.unexpected-exit"));
  engine.onProcessExit(svc, { code: 1, signal: null, stopRequested: false, timestampMs: t + 1000 });
  const crash3 = engine.onProcessExit(svc, { code: 1, signal: null, stopRequested: false, timestampMs: t + 2000 });
  assert.ok(crash3.some(r => r.issue.ruleId === "health.repeated-restarts"));

  // Single high-memory spike must NOT alert
  const m1 = engine.onProcessMetrics(svc, { ts: t + 3000, memoryBytes: 700 * 1024 * 1024, cpuPct: 20 });
  assert.equal(m1.length, 0);

  // Drop back to normal (no sustained high memory)
  const m2 = engine.onProcessMetrics(svc, { ts: t + 6000, memoryBytes: 200 * 1024 * 1024, cpuPct: 20 });
  assert.equal(m2.length, 0);

  // Sustained growth across 4 samples + sustained high memory over 3 samples
  engine.onProcessMetrics(svc, { ts: t + 9000, memoryBytes: 510 * 1024 * 1024, cpuPct: 90 });
  engine.onProcessMetrics(svc, { ts: t + 12000, memoryBytes: 560 * 1024 * 1024, cpuPct: 92 });
  const sustained = engine.onProcessMetrics(svc, { ts: t + 15000, memoryBytes: 620 * 1024 * 1024, cpuPct: 95 });
  assert.ok(sustained.some(r => r.issue.ruleId === "health.sustained-high-memory"));
  assert.ok(sustained.some(r => r.issue.ruleId === "health.sustained-high-cpu"));
  assert.ok(sustained.some(r => r.issue.ruleId === "health.potential-memory-leak"));
});

test("8 & 9. Issue deduplication, resolution, and reopening", () => {
  const engine = new DiagnosticEngine();
  const svc = makeService();
  const t0 = Date.now() - 60_000;

  const ev1 = makeApiEvent({ id: "e1", statusCode: 500, isFailed: true, startTimeMs: t0 });
  const ev2 = makeApiEvent({ id: "e2", statusCode: 500, isFailed: true, startTimeMs: t0 + 20_000 });

  const r1 = engine.onApiEvent(ev1, svc, [ev1]);
  assert.equal(r1[0].action, "created");
  const issueId = r1[0].issue.id;

  const r2 = engine.onApiEvent(ev2, svc, [ev1, ev2]);
  assert.equal(r2[0].action, "updated");
  assert.equal(r2[0].issue.id, issueId);
  assert.equal(r2[0].issue.occurrences, 2);

  // Resolve
  const resolved = engine.resolveIssue(issueId);
  assert.equal(resolved.status, "resolved");
  assert.equal(engine.store.getSummary().active, 0);
  assert.equal(engine.store.getSummary().resolved, 1);

  // Reopen on new occurrence
  const ev3 = makeApiEvent({ id: "e3", statusCode: 500, isFailed: true, startTimeMs: t0 + 40_000 });
  const r3 = engine.onApiEvent(ev3, svc, [ev1, ev2, ev3]);
  assert.equal(r3[0].action, "reopened");
  assert.equal(r3[0].issue.status, "active");
  assert.equal(r3[0].issue.occurrences, 3);
});

test("10, 11 & 12. Evidence correlation, prompt generation, secret redaction, and missing evidence handling", () => {
  const engine = new DiagnosticEngine();
  const now = Date.now();
  const svc = makeService("svc-p", "Billing Service", [
    { ts: now + 5, raw: "err", clean: "MongoServerError: ECONNREFUSED req=req-xyz Authorization: Bearer secret123456 password=topsecret" },
    { ts: now + 1200, raw: "near", clean: "Nearby log without requestId token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.sig12345" }
  ]);

  const ev = makeApiEvent({
    id: "ev-p1",
    requestId: "req-xyz",
    serviceId: svc.id,
    serviceName: svc.name,
    method: "POST",
    url: "/api/billing/charge",
    path: "/api/billing/charge",
    normalizedEndpoint: "/api/billing/charge",
    statusCode: 500,
    isFailed: true,
    durationMs: 2450,
    errorMessage: "mongodb://admin:SuperSecretPass@localhost:27017/db failed",
    frontendTrace: { component: "BillingComponent", service: "Unknown", functionName: "Unknown", sourceFile: null, line: null }
  });

  const res = engine.onApiEvent(ev, svc, [ev]);
  const issue = res.find(r => r.issue.ruleId === "api.http-status-failure").issue;

  // Verify exact vs approximate log tagging
  assert.ok(issue.relatedLogs.some(l => l.matchType === "request-id"));
  assert.ok(issue.relatedLogs.some(l => l.matchType === "timestamp-approx"));
  assert.ok(issue.evidence.some(e => e.label === "Frontend Source Mapping" && /Unavailable/i.test(e.value)));

  // Verify secrets redacted in logs, evidence, and prompt
  const prompt = engine.generatePrompt(issue.id);
  assert.ok(prompt.includes("Billing Service"));
  assert.ok(prompt.includes("POST /api/billing/charge"));
  assert.ok(prompt.includes("Observed evidence:"));
  assert.ok(prompt.includes("Investigation requirements:"));
  assert.ok(!prompt.includes("secret123456"));
  assert.ok(!prompt.includes("topsecret"));
  assert.ok(!prompt.includes("SuperSecretPass"));
  assert.ok(!prompt.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"));
  assert.ok(redactText("password=abc Bearer tok123456").includes("[REDACTED]"));
});

test("13. Settings persistence across engine restarts", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lsm-diag-cfg-"));
  const settingsFile = path.join(tmpDir, "diagnostic-settings.json");
  try {
    const eng1 = new DiagnosticEngine({ settingsFilePath: settingsFile });
    eng1.store.saveSettingsSync({
      enabled: true,
      latency: { normalMaxMs: 200, moderateMaxMs: 800, slowMaxMs: 2000 },
      resources: { highCpuPct: 75 }
    });

    const eng2 = new DiagnosticEngine({ settingsFilePath: settingsFile });
    const loaded = eng2.getSettings();
    assert.equal(loaded.latency.normalMaxMs, 200);
    assert.equal(loaded.latency.moderateMaxMs, 800);
    assert.equal(loaded.latency.slowMaxMs, 2000);
    assert.equal(loaded.resources.highCpuPct, 75);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("14. Live server.js SSE broadcasting and diagnostic REST endpoints", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lsm-diag-srv-"));
  const dataFile = path.join(tmpDir, "services.json");
  const pidsFile = path.join(tmpDir, ".pids.json");
  const diagSettingsFile = path.join(tmpDir, "diagnostic-settings.json");
  const svcId = "11111111-1111-4111-8111-111111111111";

  fs.writeFileSync(dataFile, JSON.stringify([{
    id: svcId,
    name: "Diag Sample",
    cwd: tmpDir,
    command: "node app.js",
    apiMonitor: { enabled: true }
  }]));

  const serverPath = path.resolve(__dirname, "..", "server.js");
  const proc = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      LSM_PORT: "0",
      LSM_DATA_FILE: dataFile,
      LSM_PIDS_FILE: pidsFile,
      LSM_DIAG_SETTINGS_FILE: diagSettingsFile
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  const port = await new Promise((resolve, reject) => {
    let out = "";
    const t = setTimeout(() => reject(new Error(`server startup timeout: ${out}`)), 5000);
    proc.stdout.on("data", d => {
      out += d.toString();
      const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) { clearTimeout(t); resolve(Number(m[1])); }
    });
  });

  const reqJson = (method, urlPath, body) => new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: urlPath,
      method,
      headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}
    }, res => {
      let raw = "";
      res.on("data", c => { raw += c; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode, data: raw ? JSON.parse(raw) : raw }); }
        catch { resolve({ status: res.statusCode, data: raw }); }
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });

  let sseReq = null;
  const sseTypes = [];

  try {
    // Verify static diagnostic UI assets serve 200
    const cssRes = await reqJson("GET", "/diagnostics.css");
    const jsRes = await reqJson("GET", "/diagnostics.js");
    assert.equal(cssRes.status, 200);
    assert.equal(jsRes.status, 200);

    await new Promise(resolve => {
      sseReq = http.get(`http://127.0.0.1:${port}/api/events`, res => {
        res.on("data", chunk => {
          for (const block of chunk.toString().split("\n\n")) {
            if (block.startsWith("data: ")) {
              try {
                const parsed = JSON.parse(block.slice(6));
                if (parsed.type) sseTypes.push(parsed.type);
              } catch {}
            }
          }
        });
        resolve();
      });
    });

    // Inject malformed telemetry -> should cleanly 400 without crashing
    const badRes = await reqJson("POST", "/api/telemetry/backend", { serviceId: "invalid" });
    assert.equal(badRes.status, 400);

    // Inject valid 500 event
    const okIngest = await reqJson("POST", "/api/telemetry/backend", {
      type: "backend",
      serviceId: svcId,
      requestId: "diag-sse-500",
      method: "GET",
      url: "/api/orders",
      statusCode: 500,
      durationMs: 1250,
      startTimeMs: Date.now(),
      endTimeMs: Date.now() + 1250
    });
    assert.equal(okIngest.status, 202);

    await new Promise(r => setTimeout(r, 200));

    const issuesRes = await reqJson("GET", `/api/diagnostics/issues?serviceId=${svcId}`);
    assert.equal(issuesRes.status, 200);
    assert.ok(issuesRes.data.issues.length >= 2); // 500 + slow latency
    const firstId = issuesRes.data.issues[0].id;

    const promptRes = await reqJson("GET", `/api/diagnostics/issues/${firstId}/prompt`);
    assert.equal(promptRes.status, 200);
    assert.ok(promptRes.data.prompt.includes("Diag Sample"));

    const resolveRes = await reqJson("POST", `/api/diagnostics/issues/${firstId}/resolve`);
    assert.equal(resolveRes.status, 200);
    assert.equal(resolveRes.data.issue.status, "resolved");

    const reopenRes = await reqJson("POST", `/api/diagnostics/issues/${firstId}/reopen`);
    assert.equal(reopenRes.status, 200);
    assert.equal(reopenRes.data.issue.status, "active");

    await new Promise(r => setTimeout(r, 100));
    assert.ok(sseTypes.includes("diagnostic:new"));
    assert.ok(sseTypes.includes("diagnostic:resolved"));
    assert.ok(sseTypes.includes("diagnostic:updated"));
    assert.ok(sseTypes.includes("diagnostic:summary"));
    assert.ok(sseTypes.includes("diagnostic:metrics"));
  } finally {
    if (sseReq) sseReq.destroy();
    proc.kill();
    await new Promise(r => setTimeout(r, 150));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("15. Performance and bounded memory under 500 repeated API events & malformed inputs", () => {
  const engine = new DiagnosticEngine();
  const svc = makeService();
  const events = [];

  // Malformed calls should not throw
  assert.deepEqual(engine.onApiEvent(null, svc, []), []);
  assert.deepEqual(engine.onLogLine(null, svc, []), []);
  assert.deepEqual(engine.onProcessMetrics(svc, null), []);

  const t0 = performance.now();
  for (let i = 0; i < 500; i++) {
    const ev = makeApiEvent({
      id: `perf-${i}`,
      requestId: `perf-req-${i}`,
      statusCode: 500,
      isFailed: true,
      durationMs: 250,
      startTimeMs: 1_700_000_000_000 + i * 20
    });
    events.push(ev);
    if (events.length > 100) events.shift();
    engine.onApiEvent(ev, svc, events);
  }
  const elapsedMs = performance.now() - t0;

  const list = engine.store.listIssues({ serviceId: svc.id, status: "all" });
  assert.ok(list.length <= 5, "Deduplication must collapse repeated identical issues");
  const httpIssue = list.find(i => i.ruleId === "api.http-status-failure");
  assert.equal(httpIssue.occurrences, 500);
  assert.ok(elapsedMs < 3000, `Expected fast processing, took ${elapsedMs}ms`);
});
