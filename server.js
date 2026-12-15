const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn, execFile, execFileSync } = require("node:child_process");
const { validateBackendEvent, validateFrontendEvent } = require("./api-monitor/request-tracker");
const { normalizeApiMonitorConfig, ApiEventStore } = require("./api-monitor/event-store");
const { SourceMapResolver, correlateLogs } = require("./api-monitor/correlation");
const { filterEventsByWindow, computeStats, detectDuplicates, investigateLatency, generateAiContext } = require("./api-monitor/diagnostics");
const { DiagnosticEngine } = require("./diagnostics/diagnostic-engine");

const HOST = "127.0.0.1";
const PORT = process.env.LSM_PORT !== undefined && Number.isFinite(Number(process.env.LSM_PORT))
  ? Number(process.env.LSM_PORT)
  : 4173;
let activePort = PORT;
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, "public");
const DATA_FILE = process.env.LSM_DATA_FILE ? path.resolve(process.env.LSM_DATA_FILE) : path.join(ROOT, "services.json");
const PIDS_FILE = process.env.LSM_PIDS_FILE ? path.resolve(process.env.LSM_PIDS_FILE) : path.join(ROOT, ".pids.json");
const DIAG_SETTINGS_FILE = process.env.LSM_DIAG_SETTINGS_FILE
  ? path.resolve(process.env.LSM_DIAG_SETTINGS_FILE)
  : path.join(ROOT, "diagnostic-settings.json");
const PRELOAD_SCRIPT = path.join(ROOT, "api-preload.js");
const MAX_LOG_LINES = 500;
const CPU_COUNT = Math.max(1, os.cpus()?.length || 1);

let services = [];
const processes = new Map();
const clients = new Set();
const apiEventStore = new ApiEventStore();
const sourceMapResolver = new SourceMapResolver();
const diagnosticEngine = new DiagnosticEngine({
  settingsFilePath: DIAG_SETTINGS_FILE,
  emitEvent: payload => broadcast(payload)
});

function normalizeEnv(rawEnv) {
  if (!rawEnv) return undefined;
  const out = {};
  if (typeof rawEnv === "string") {
    for (const rawLine of rawEnv.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) out[key] = val;
    }
  } else if (typeof rawEnv === "object" && !Array.isArray(rawEnv)) {
    for (const [k, v] of Object.entries(rawEnv)) {
      const key = String(k || "").trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) out[key] = String(v ?? "");
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function hasCustomApiMonitorConfig(cfg) {
  if (!cfg || typeof cfg !== "object") return false;
  const norm = normalizeApiMonitorConfig(cfg);
  return norm.enabled ||
    norm.captureErrorBody ||
    norm.retentionLimit !== 1000 ||
    norm.maxBodyBytes !== 2048 ||
    norm.logWindowMs !== 5000 ||
    norm.thresholds.normalMaxMs !== 300 ||
    norm.thresholds.moderateMaxMs !== 1000 ||
    norm.thresholds.slowMaxMs !== 3000 ||
    norm.thresholds.largePayloadBytes !== 512 * 1024;
}

function loadServices() {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    if (!Array.isArray(raw)) return [];
    // Always initialize runtime-only fields fresh so no service appears "running" on startup
    return raw.map(s => {
      const env = normalizeEnv(s.env);
      const apiMonitor = normalizeApiMonitorConfig(s.apiMonitor);
      const command = String(s.command || "npm start").trim() || "npm start";
      apiEventStore.setServiceRuntimeState(s.id, {
        enabled: apiMonitor.enabled,
        isRunning: false,
        command
      });
      return {
        id: s.id,
        name: s.name,
        cwd: s.cwd,
        command,
        ...(env ? { env } : {}),
        ...(hasCustomApiMonitorConfig(apiMonitor) ? { apiMonitor } : {}),
        logs: [],
        logMeta: [],
        detectedPort: null,
        lastExitCode: null,
        lastExitSignal: null
      };
    });
  } catch {
    return [];
  }
}

function save() {
  const clean = services.map(({ id, name, cwd, command, env, apiMonitor }) => ({
    id,
    name,
    cwd,
    command: command || "npm start",
    ...(env && Object.keys(env).length > 0 ? { env } : {}),
    ...(hasCustomApiMonitorConfig(apiMonitor) ? { apiMonitor: normalizeApiMonitorConfig(apiMonitor) } : {})
  }));
  fs.writeFileSync(DATA_FILE, JSON.stringify(clean, null, 2));
}

function writePidFile(extraPidsMap) {
  const entries = [];
  for (const [id, child] of processes.entries()) {
    if (child?.pid) {
      entries.push({
        id,
        pid: child.pid,
        descendants: extraPidsMap?.get(id) || child._descendants || []
      });
    }
  }
  try {
    if (entries.length === 0) {
      if (fs.existsSync(PIDS_FILE)) fs.unlinkSync(PIDS_FILE);
    } else {
      fs.writeFileSync(PIDS_FILE, JSON.stringify(entries, null, 2));
    }
  } catch {}
}

function trackDescendants(id, child) {
  if (!child?.pid) return;
  setTimeout(() => {
    if (processes.get(id) !== child) return;
    if (process.platform !== "win32") {
      sampleProcessMetrics();
      return;
    }
    execFile("powershell", [
      "-NoProfile", "-NonInteractive", "-Command",
      `$q = @(${Number(child.pid)}); $all = @(); while ($q.Count -gt 0) { $cur = $q[0]; $q = @($q | Select-Object -Skip 1); $ch = Get-CimInstance Win32_Process -Filter ('ParentProcessId=' + $cur) -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ProcessId; foreach ($c in $ch) { $all += $c; $q += $c } }; $all -join ','`
    ], { encoding: "utf8", windowsHide: true, timeout: 6000 }, (err, stdout) => {
      if (err || processes.get(id) !== child) return;
      const pids = String(stdout || "").trim().split(",").map(Number).filter(Boolean);
      if (pids.length > 0) {
        child._descendants = pids;
        writePidFile();
      }
      sampleProcessMetrics();
    });
  }, 1500);
}

let metricsSampling = false;
function sampleProcessMetrics() {
  if (metricsSampling || processes.size === 0) return;
  const targets = [];
  for (const [id, child] of processes.entries()) {
    if (child?.pid) targets.push({ id, pid: Number(child.pid), child });
  }
  if (targets.length === 0) return;
  metricsSampling = true;

  const applySample = (byPid, childrenByParent) => {
    const metrics = {};
    const now = Date.now();
    let pidFileChanged = false;
    for (const { id, pid, child } of targets) {
      if (processes.get(id) !== child) continue;
      const seen = new Set();
      const queue = [pid];
      let totalBytes = 0;
      let totalCpuMs = 0;
      let hasCpuTime = false;
      let sumPcpu = 0;
      let hasPcpu = false;
      const descendants = [];
      const curCpuByPid = new Map();
      while (queue.length > 0) {
        const cur = queue.shift();
        if (seen.has(cur)) continue;
        seen.add(cur);
        const info = byPid.get(cur);
        if (info) {
          totalBytes += info.bytes;
          if (typeof info.cpuMs === "number") {
            totalCpuMs += info.cpuMs;
            curCpuByPid.set(cur, info.cpuMs);
            hasCpuTime = true;
          }
          if (typeof info.pcpu === "number") {
            sumPcpu += info.pcpu;
            hasPcpu = true;
          }
        }
        if (cur !== pid) descendants.push(cur);
        const kids = childrenByParent.get(cur);
        if (kids) {
          for (const k of kids) if (!seen.has(k)) queue.push(k);
        }
      }
      let cpuPct = null;
      if (hasCpuTime) {
        if (child._prevCpuByPid && child._prevCpuSampleTs) {
          const wallDeltaMs = Math.max(100, now - child._prevCpuSampleTs);
          let cpuDeltaMs = 0;
          for (const [p, ms] of curCpuByPid.entries()) {
            const prevMs = child._prevCpuByPid.get(p);
            if (typeof prevMs === "number" && ms >= prevMs) {
              cpuDeltaMs += (ms - prevMs);
            }
          }
          cpuPct = Math.min(100, Math.max(0, Math.round((cpuDeltaMs / (wallDeltaMs * CPU_COUNT)) * 1000) / 10));
        }
        child._prevCpuByPid = curCpuByPid;
        child._prevCpuSampleTs = now;
      } else if (hasPcpu) {
        cpuPct = Math.min(100, Math.max(0, Math.round((sumPcpu / CPU_COUNT) * 10) / 10));
      }

      child._memoryBytes = totalBytes;
      child._cpuPct = cpuPct;
      child._pidCount = seen.has(pid) && byPid.has(pid) ? seen.size : descendants.length;
      if (descendants.length > 0) {
        const prevKey = (child._descendants || []).join(",");
        const nextKey = descendants.join(",");
        if (prevKey !== nextKey) {
          child._descendants = descendants;
          pidFileChanged = true;
        }
      }
      metrics[id] = { memoryBytes: child._memoryBytes, cpuPct: child._cpuPct, pidCount: child._pidCount };
      const svc = services.find(s => s.id === id);
      if (svc && seen.has(pid) && byPid.has(pid)) {
        setImmediate(() => {
          diagnosticEngine.onProcessMetrics(svc, { ts: now, memoryBytes: totalBytes, cpuPct });
        });
      }
    }
    if (pidFileChanged) writePidFile();
    if (Object.keys(metrics).length > 0) broadcast({ type: "metrics", metrics });
  };

  if (process.platform === "win32") {
    execFile("powershell", [
      "-NoProfile", "-NonInteractive", "-Command",
      "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize,KernelModeTime,UserModeTime | ForEach-Object { \"$($_.ProcessId),$($_.ParentProcessId),$($_.WorkingSetSize),$($_.KernelModeTime),$($_.UserModeTime)\" }"
    ], { encoding: "utf8", windowsHide: true, timeout: 6000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      metricsSampling = false;
      if (err || !stdout) return;
      const byPid = new Map();
      const childrenByParent = new Map();
      for (const line of stdout.split(/\r?\n/)) {
        const parts = line.trim().split(",");
        if (parts.length < 3) continue;
        const pid = Number(parts[0]);
        const ppid = Number(parts[1]);
        const bytes = Number(parts[2]) || 0;
        const kTicks = Number(parts[3]);
        const uTicks = Number(parts[4]);
        const cpuMs = (Number.isFinite(kTicks) && Number.isFinite(uTicks)) ? (kTicks + uTicks) / 10_000 : null;
        if (!pid) continue;
        byPid.set(pid, { ppid, bytes, cpuMs });
        if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, []);
        childrenByParent.get(ppid).push(pid);
      }
      applySample(byPid, childrenByParent);
    });
  } else {
    execFile("ps", ["-eo", "pid=,ppid=,rss=,pcpu="], { encoding: "utf8", timeout: 4000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      metricsSampling = false;
      if (err || !stdout) return;
      const byPid = new Map();
      const childrenByParent = new Map();
      for (const line of stdout.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 3) continue;
        const pid = Number(parts[0]);
        const ppid = Number(parts[1]);
        const bytes = (Number(parts[2]) || 0) * 1024;
        const pcpu = parts.length >= 4 && Number.isFinite(Number(parts[3])) ? Number(parts[3]) : null;
        if (!pid) continue;
        byPid.set(pid, { ppid, bytes, pcpu });
        if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, []);
        childrenByParent.get(ppid).push(pid);
      }
      applySample(byPid, childrenByParent);
    });
  }
}

setInterval(() => {
  if (processes.size > 0) sampleProcessMetrics();
}, 3000);

function clearPidFile() {
  try {
    if (fs.existsSync(PIDS_FILE)) fs.unlinkSync(PIDS_FILE);
  } catch {}
}

function killProcessTreeSync(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true
      });
    } catch {}
  } else {
    try { process.kill(-pid, "SIGTERM"); }
    catch { try { process.kill(pid, "SIGTERM"); } catch {} }
  }
}

function cleanupOrphanPids() {
  if (!fs.existsSync(PIDS_FILE)) return;
  try {
    const stale = JSON.parse(fs.readFileSync(PIDS_FILE, "utf8"));
    if (Array.isArray(stale) && stale.length > 0) {
      const candidatePids = new Set();
      for (const entry of stale) {
        if (Number(entry?.pid)) candidatePids.add(Number(entry.pid));
        if (Array.isArray(entry?.descendants)) {
          for (const d of entry.descendants) {
            if (Number(d)) candidatePids.add(Number(d));
          }
        }
      }
      if (candidatePids.size > 0) {
        if (process.platform === "win32") {
          try {
            const out = execFileSync("tasklist", ["/FO", "CSV", "/NH"], {
              encoding: "utf8",
              windowsHide: true,
              maxBuffer: 10 * 1024 * 1024
            });
            const toKill = [];
            for (const line of out.split(/\r?\n/)) {
              if (!line) continue;
              const match = line.match(/^"([^"]+)","(\d+)"/);
              if (!match) continue;
              const [, imageName, pidStr] = match;
              const pid = Number(pidStr);
              if (candidatePids.has(pid) && /^(node|cmd)\.exe$/i.test(imageName)) {
                toKill.push("/PID", String(pid));
              }
            }
            if (toKill.length > 0) {
              try {
                execFileSync("taskkill", ["/T", "/F", ...toKill], {
                  stdio: "ignore",
                  windowsHide: true
                });
              } catch {}
            }
          } catch {}
        } else {
          for (const pid of candidatePids) {
            try {
              process.kill(pid, 0);
              killProcessTreeSync(pid);
            } catch {}
          }
        }
      }
    }
  } catch {}
  clearPidFile();
}

services = loadServices();
cleanupOrphanPids();
// Normalize services.json if it previously stored logs or stale lastStatus
save();

function stripAnsiControl(str) {
  return String(str || "").replace(/\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g, "");
}

function log(id, message, { internal = false } = {}) {
  const service = services.find(s => s.id === id);
  if (!service) return;
  service.logs ||= [];
  service.logMeta ||= [];
  const cleanMsg = String(message).replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/^\n+|\n+$/g, "");
  const plain = stripAnsiControl(cleanMsg);
  if (!cleanMsg || !plain.trim()) return;
  const line = `[${new Date().toLocaleTimeString()}] ${cleanMsg}`;
  const now = Date.now();
  const logEntry = { ts: now, raw: line, clean: `[${new Date(now).toLocaleTimeString()}] ${plain}` };
  service.logs.push(line);
  service.logMeta.push(logEntry);
  if (service.logs.length > MAX_LOG_LINES) service.logs.splice(0, service.logs.length - MAX_LOG_LINES);
  if (service.logMeta.length > MAX_LOG_LINES) service.logMeta.splice(0, service.logMeta.length - MAX_LOG_LINES);
  if (!/\/v1\/traces\b|otlp|tracing initialized/i.test(plain)) {
    const portMatch = plain.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})/i)
      || plain.match(/\b(?:listening|running|started)\s+(?:on|at)\s+(?:port\s+|::1:|localhost:|127\.0\.0\.1:|0\.0\.0\.0:)?(\d{4,5})\b/i)
      || plain.match(/\b(?:listening|running|started)\b[^\n]{0,40}?\bport\s*:?\s*(\d{4,5})\b/i);
    if (portMatch) {
      const portNum = Number(portMatch[1]);
      if (portNum > 0 && portNum <= 65535 && portNum !== activePort && portNum !== 4318) service.detectedPort = portNum;
    }
  }
  broadcast({ type: "log", id, line });
  if (!internal) {
    setImmediate(() => {
      diagnosticEngine.onLogLine(logEntry, service, apiEventStore.getEvents(id));
    });
  }
}

function createLineLogger(id) {
  let buffer = "";
  let flushTimer = null;

  const emitLine = rawLine => {
    const cleaned = rawLine.replace(/\r/g, "");
    if (!stripAnsiControl(cleaned).trim()) return;
    log(id, cleaned);
  };

  const flush = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!buffer) return;
    const rem = buffer;
    buffer = "";
    emitLine(rem);
  };

  return {
    push(chunk) {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      buffer += String(chunk || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const parts = buffer.split("\n");
      buffer = parts.pop() || "";
      for (const line of parts) emitLine(line);
      if (buffer) {
        flushTimer = setTimeout(flush, 80);
      }
    },
    flush
  };
}

function publicService(s) {
  const proc = processes.get(s.id);
  const apiMonitor = normalizeApiMonitorConfig(s.apiMonitor);
  const apiState = apiEventStore.getServiceState(s.id);
  let failedCount = 0;
  let slowCount = 0;
  for (const ev of apiState.events) {
    if (ev.isFailed) failedCount++;
    if (ev.isSlow) slowCount++;
  }
  const diagSummary = diagnosticEngine.store.getSummary(s.id);
  return {
    id: s.id,
    name: s.name,
    cwd: s.cwd,
    command: s.command || "npm start",
    env: s.env || {},
    apiMonitor,
    apiMonitorStatus: apiState.status,
    apiMonitorStatusReason: apiState.statusReason,
    apiEventCount: apiState.events.length,
    apiFailedCount: failedCount,
    apiSlowCount: slowCount,
    diagnosticActiveCount: diagSummary.active,
    diagnosticCriticalCount: diagSummary.critical,
    detectedPort: s.detectedPort || null,
    status: proc ? "running" : "stopped",
    pid: proc ? (proc.pid ?? null) : null,
    startedAt: proc ? (proc._startedAt ?? null) : null,
    lastExitCode: s.lastExitCode ?? null,
    lastExitSignal: s.lastExitSignal ?? null,
    memoryBytes: proc ? (proc._memoryBytes ?? null) : null,
    cpuPct: proc ? (proc._cpuPct ?? null) : null,
    pidCount: proc ? (proc._pidCount ?? 0) : 0,
    logs: s.logs || []
  };
}

function broadcast(data) {
  const payload = `data: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try { res.write(payload); } catch {}
  }
}

function send(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => {
      body += chunk;
      if (body.length > 100_000) {
        reject(new Error("Request too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { reject(new Error("Invalid JSON")); }
    });
    req.on("error", reject);
  });
}

function validateServiceCommand(cwd, command) {
  const pkgPath = path.join(cwd, "package.json");
  if (/^npm(\.cmd)?\s+start\b/i.test(command)) {
    if (!fs.existsSync(pkgPath)) {
      return "No package.json found in that folder. Enter the repository root folder.";
    }
    return null;
  }
  const runMatch = command.match(/^npm(?:\.cmd)?\s+run\s+([^\s]+)/i);
  if (runMatch) {
    if (!fs.existsSync(pkgPath)) {
      return "No package.json found in that folder for npm run.";
    }
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const scriptName = runMatch[1];
      if (!pkg.scripts || !Object.prototype.hasOwnProperty.call(pkg.scripts, scriptName)) {
        return `Script "${scriptName}" was not found in package.json.`;
      }
    } catch {
      return "Could not parse package.json in that folder.";
    }
  }
  return null;
}

function readNpmrcNodeOptions(cwd) {
  if (!cwd) return "";
  try {
    let dir = path.resolve(cwd);
    for (let depth = 0; depth < 6; depth++) {
      const npmrcPath = path.join(dir, ".npmrc");
      if (fs.existsSync(npmrcPath) && fs.statSync(npmrcPath).isFile()) {
        const raw = fs.readFileSync(npmrcPath, "utf8");
        for (const line of raw.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
          const m = trimmed.match(/^node-options\s*=\s*(.+)$/i);
          if (m) {
            return m[1].trim().replace(/^(['"])(.*)\1$/, "$2").trim();
          }
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {}
  return "";
}

function buildMonitoredNodeOptions(existingNodeOptions, npmrcNodeOptions) {
  const normalizedPreload = PRELOAD_SCRIPT.replace(/\\/g, "/");
  const requireFlag = `--require="${normalizedPreload}"`;
  const stripPreload = str => String(str || "")
    .replace(/--require=(?:"[^"]*api-preload\.js"|'[^']*api-preload\.js'|\S*api-preload\.js)/g, "")
    .trim();
  const parts = [];
  const npmrcClean = stripPreload(npmrcNodeOptions);
  const existingClean = stripPreload(existingNodeOptions);
  if (npmrcClean) parts.push(npmrcClean);
  if (existingClean && existingClean !== npmrcClean) parts.push(existingClean);
  parts.push(requireFlag);
  return parts.join(" ").trim();
}

function startService(service) {
  if (processes.has(service.id)) return false;
  if (!service.cwd || !fs.existsSync(service.cwd) || !fs.statSync(service.cwd).isDirectory()) {
    log(service.id, `ERROR: Directory not found: ${service.cwd || "(empty)"}`);
    return false;
  }
  const cmd = String(service.command || "npm start").trim() || "npm start";
  const monitorCfg = normalizeApiMonitorConfig(service.apiMonitor);
  const childEnv = { ...process.env, ...(service.env || {}) };
  let preloadInjected = false;
  if (monitorCfg.enabled) {
    if (fs.existsSync(PRELOAD_SCRIPT)) {
      const npmrcOpts = readNpmrcNodeOptions(service.cwd);
      const mergedOpts = buildMonitoredNodeOptions(childEnv.NODE_OPTIONS, npmrcOpts);
      childEnv.NODE_OPTIONS = mergedOpts;
      // npm overwrites NODE_OPTIONS when .npmrc specifies node-options=...; npm_config_node_options preserves our preload
      childEnv.npm_config_node_options = mergedOpts;
      childEnv.LSM_MONITOR_ENABLED = "1";
      childEnv.LSM_SERVICE_ID = service.id;
      childEnv.LSM_SERVICE_NAME = service.name;
      childEnv.LSM_TELEMETRY_URL = `http://${HOST}:${activePort}/api/telemetry/backend`;
      childEnv.LSM_CAPTURE_ERROR_BODY = monitorCfg.captureErrorBody ? "1" : "0";
      childEnv.LSM_MAX_BODY_BYTES = String(monitorCfg.maxBodyBytes);
      preloadInjected = true;
      apiEventStore.setServiceRuntimeState(service.id, { enabled: true, isRunning: true, command: cmd, preloadInjected: true });
    } else {
      apiEventStore.markServiceUnsupported(service.id, "api-preload.js was not found in the manager directory.");
    }
  } else {
    delete childEnv.LSM_MONITOR_ENABLED;
    if (String(childEnv.npm_config_node_options || "").includes("api-preload.js")) {
      delete childEnv.npm_config_node_options;
    }
    apiEventStore.setServiceRuntimeState(service.id, { enabled: false, isRunning: true, command: cmd, preloadInjected: false });
  }

  service.lastExitCode = null;
  service.lastExitSignal = null;
  log(service.id, `Starting: ${cmd} (${service.cwd})${monitorCfg.enabled ? " [API Monitor enabled]" : ""}`, { internal: true });
  const child = spawn(cmd, [], {
    cwd: service.cwd,
    shell: true,
    windowsHide: true,
    detached: process.platform !== "win32",
    env: childEnv
  });
  child._startedAt = Date.now();
  child._apiMonitorActive = preloadInjected;
  child._stopRequested = false;
  processes.set(service.id, child);
  writePidFile();
  trackDescendants(service.id, child);
  setTimeout(() => sampleProcessMetrics(), 500);

  const stdoutLogger = createLineLogger(service.id);
  const stderrLogger = createLineLogger(service.id);
  child.stdout?.on("data", data => stdoutLogger.push(data.toString()));
  child.stderr?.on("data", data => stderrLogger.push(data.toString()));
  child.on("error", err => log(service.id, `ERROR: ${err.message}`));
  child.on("close", (code, signal) => {
    stdoutLogger.flush();
    stderrLogger.flush();
    if (processes.get(service.id) === child) {
      processes.delete(service.id);
      service.lastExitCode = code;
      service.lastExitSignal = signal || null;
      apiEventStore.setServiceRuntimeState(service.id, {
        enabled: normalizeApiMonitorConfig(service.apiMonitor).enabled,
        isRunning: false,
        command: service.command
      });
      writePidFile();
      log(service.id, `Process exited (code=${code}, signal=${signal || "none"}).`, { internal: true });
      const exitInfo = {
        code,
        signal: signal || null,
        stopRequested: Boolean(child._stopRequested),
        uptimeMs: child._startedAt ? Date.now() - child._startedAt : null,
        timestampMs: Date.now()
      };
      setImmediate(() => diagnosticEngine.onProcessExit(service, exitInfo));
      broadcast({ type: "changed" });
    }
  });
  return true;
}

function stopService(id) {
  const child = processes.get(id);
  if (!child) return Promise.resolve(false);
  child._stopRequested = true;
  log(id, "Stop requested...", { internal: true });
  return new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (processes.get(id) === child) {
        processes.delete(id);
        writePidFile();
      }
      const svc = services.find(s => s.id === id);
      if (svc) {
        apiEventStore.setServiceRuntimeState(id, {
          enabled: normalizeApiMonitorConfig(svc.apiMonitor).enabled,
          isRunning: false,
          command: svc.command
        });
      }
      broadcast({ type: "changed" });
      resolve(true);
    };

    child.once("close", finish);
    const safetyTimer = setTimeout(finish, 2500);

    if (process.platform === "win32" && child.pid) {
      execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {
        setTimeout(() => {
          clearTimeout(safetyTimer);
          finish();
        }, 120);
      });
    } else if (child.pid) {
      try { process.kill(-child.pid, "SIGTERM"); }
      catch { try { child.kill("SIGTERM"); } catch {} }
    } else {
      clearTimeout(safetyTimer);
      finish();
    }
  });
}

function getLocalhostCorsHeaders(req) {
  const origin = req.headers.origin;
  if (typeof origin === "string" && /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/i.test(origin)) {
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin"
    };
  }
  return {};
}

function sendWithHeaders(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function resolveServiceForFrontendEvent(frontendEvent) {
  if (frontendEvent.serviceId) {
    const byId = services.find(s => s.id === frontendEvent.serviceId);
    if (byId) return { serviceId: byId.id, serviceName: byId.name, config: byId.apiMonitor };
  }
  if (frontendEvent.targetPort) {
    const byPort = services.find(s => s.detectedPort === frontendEvent.targetPort && normalizeApiMonitorConfig(s.apiMonitor).enabled);
    if (byPort) return { serviceId: byPort.id, serviceName: byPort.name, config: byPort.apiMonitor };
  }
  return null;
}

function maybeResolveSourceMapAsync(serviceId, event) {
  const ft = event?.frontendTrace;
  if (!ft || ft.sourceFile || !ft.generatedFile || !ft.generatedLine) return;
  sourceMapResolver.resolveLocation(ft.generatedFile, ft.generatedLine, ft.generatedColumn).then(resolved => {
    if (!resolved) return;
    ft.sourceFile = resolved.sourceFile;
    ft.line = resolved.line;
    ft.column = resolved.column;
    if ((!ft.functionName || ft.functionName === "Unknown") && resolved.symbolName) {
      ft.functionName = resolved.symbolName;
    }
    broadcast({ type: "api-event-updated", serviceId, event });
  }).catch(() => {});
}

function filterApiEvents(events, params) {
  let list = filterEventsByWindow(events, params.get("window") || "all");
  const statusFilter = params.get("status") || "all";
  const speedFilter = params.get("speed") || "all";
  const largeOnly = params.get("largeOnly") === "1";
  const methodFilter = (params.get("method") || "ALL").toUpperCase();
  const q = (params.get("q") || "").trim().toLowerCase();
  const sort = params.get("sort") || "newest";

  list = list.filter(ev => {
    if (statusFilter === "success" && ev.classification !== "success") return false;
    if (statusFilter === "redirect" && ev.classification !== "redirect") return false;
    if (statusFilter === "failed" && !ev.isFailed) return false;
    if (statusFilter === "client-error" && ev.classification !== "client-error") return false;
    if (statusFilter === "server-error" && ev.classification !== "server-error") return false;
    if (statusFilter === "aborted" && ev.classification !== "aborted") return false;
    if (statusFilter === "network-error" && ev.classification !== "network-error") return false;

    if (speedFilter === "moderate-plus" && !ev.isModerateOrSlower) return false;
    if (speedFilter === "slow-plus" && !ev.isSlow) return false;
    if (speedFilter === "critical" && ev.speedClass !== "critical") return false;

    if (largeOnly && !ev.isLargePayload) return false;
    if (methodFilter !== "ALL" && ev.method !== methodFilter) return false;

    if (q) {
      const hay = [
        ev.method,
        ev.url,
        ev.path,
        ev.requestId,
        String(ev.statusCode ?? ""),
        ev.errorMessage || "",
        ev.frontendTrace?.component || "",
        ev.frontendTrace?.service || "",
        ev.frontendTrace?.functionName || "",
        ev.frontendTrace?.sourceFile || ""
      ].join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sorted = list.slice();
  if (sort === "slowest") sorted.sort((a, b) => (b.durationMs || 0) - (a.durationMs || 0));
  else if (sort === "largest") sorted.sort((a, b) => (b.responseSizeBytes || 0) - (a.responseSizeBytes || 0));
  else if (sort === "status") sorted.sort((a, b) => (b.statusCode || 0) - (a.statusCode || 0));
  else sorted.sort((a, b) => (b.startTimeMs || 0) - (a.startTimeMs || 0));

  return sorted;
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  if (req.method === "OPTIONS" && url.pathname === "/api/telemetry/frontend") {
    const cors = getLocalhostCorsHeaders(req);
    res.writeHead(204, cors);
    return res.end();
  }

  if (req.method === "POST" && url.pathname === "/api/telemetry/backend") {
    const body = await readBody(req);
    const knownIds = new Set(services.map(s => s.id));
    const { event, error } = validateBackendEvent(body, knownIds);
    if (error) return send(res, 400, { error });
    const service = services.find(s => s.id === event.serviceId);
    if (!service) return send(res, 404, { error: "Service not found." });
    const cfg = normalizeApiMonitorConfig(service.apiMonitor);
    if (!cfg.enabled) {
      return send(res, 200, { ok: true, ignored: true });
    }
    const stored = apiEventStore.recordBackendEvent(event, { ...cfg, serviceName: service.name });
    maybeResolveSourceMapAsync(service.id, stored);
    broadcast({ type: "api-event", serviceId: service.id, event: stored });
    setImmediate(() => {
      diagnosticEngine.onApiEvent(stored, service, apiEventStore.getEvents(service.id));
    });
    return send(res, 202, { ok: true, id: stored.id });
  }

  if (req.method === "POST" && url.pathname === "/api/telemetry/frontend") {
    const cors = getLocalhostCorsHeaders(req);
    const body = await readBody(req);
    const { event, error } = validateFrontendEvent(body);
    if (error) return sendWithHeaders(res, 400, { error }, cors);
    const result = apiEventStore.recordFrontendEvent(event, resolveServiceForFrontendEvent);
    if (result.matchedEvent) {
      maybeResolveSourceMapAsync(result.updatedServiceId, result.matchedEvent);
      broadcast({
        type: result.createdNetworkError ? "api-event" : "api-event-updated",
        serviceId: result.updatedServiceId,
        event: result.matchedEvent
      });
      const svc = services.find(s => s.id === result.updatedServiceId);
      setImmediate(() => {
        if (result.createdNetworkError && svc) {
          diagnosticEngine.onApiEvent(result.matchedEvent, svc, apiEventStore.getEvents(svc.id));
        } else {
          diagnosticEngine.onApiEventUpdated(result.matchedEvent);
        }
      });
    }
    return sendWithHeaders(res, 202, { ok: true, correlated: Boolean(result.matchedEvent) }, cors);
  }

  if (req.method === "GET" && url.pathname === "/api/services") {
    return send(res, 200, services.map(publicService));
  }

  if (req.method === "GET" && url.pathname === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "Access-Control-Allow-Origin": "null"
    });
    res.write(": connected\n\n");
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/services") {
    const body = await readBody(req);
    const name = String(body.name || "").trim();
    const rawCwd = String(body.cwd || "").trim();
    const command = String(body.command || "npm start").trim() || "npm start";
    const env = normalizeEnv(body.env);
    if (!name || !rawCwd) return send(res, 400, { error: "Service name and folder path are required." });
    const cwd = path.resolve(rawCwd);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      return send(res, 400, { error: "Directory not found. Enter a valid absolute folder path." });
    }
    const cmdErr = validateServiceCommand(cwd, command);
    if (cmdErr) return send(res, 400, { error: cmdErr });
    const id = require("node:crypto").randomUUID();
    const apiMonitor = normalizeApiMonitorConfig(body.apiMonitor);
    apiEventStore.setServiceRuntimeState(id, { enabled: apiMonitor.enabled, isRunning: false, command });
    services.push({
      id,
      name,
      cwd,
      command,
      ...(env ? { env } : {}),
      ...(hasCustomApiMonitorConfig(apiMonitor) ? { apiMonitor } : {}),
      logs: [],
      logMeta: [],
      detectedPort: null,
      lastExitCode: null,
      lastExitSignal: null
    });
    save();
    broadcast({ type: "changed" });
    return send(res, 201, publicService(services[services.length - 1]));
  }

  if ((req.method === "PUT" || req.method === "PATCH") && /^\/api\/services\/([^/]+)$/.test(url.pathname)) {
    const id = url.pathname.split("/").pop();
    const service = services.find(s => s.id === id);
    if (!service) return send(res, 404, { error: "Service not found." });

    const body = await readBody(req);
    const name = String(body.name ?? service.name).trim();
    const rawCwd = String(body.cwd ?? service.cwd).trim();
    const command = String(body.command ?? service.command ?? "npm start").trim() || "npm start";
    const hasEnvField = Object.prototype.hasOwnProperty.call(body, "env");
    const nextEnv = hasEnvField ? normalizeEnv(body.env) : service.env;

    if (!name || !rawCwd) return send(res, 400, { error: "Display name and repository path are required." });
    const cwd = path.resolve(rawCwd);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      return send(res, 400, { error: "Directory not found. Enter a valid absolute folder path." });
    }
    const cmdErr = validateServiceCommand(cwd, command);
    if (cmdErr) return send(res, 400, { error: cmdErr });
    const envChanged = hasEnvField && JSON.stringify(nextEnv || {}) !== JSON.stringify(service.env || {});
    if (processes.has(id) && (cwd !== service.cwd || command !== (service.command || "npm start") || envChanged)) {
      return send(res, 409, { error: "Stop the service before changing its repository path, start command, or environment variables." });
    }

    service.name = name;
    service.cwd = cwd;
    service.command = command;
    if (nextEnv) service.env = nextEnv;
    else delete service.env;
    save();
    broadcast({ type: "changed" });
    return send(res, 200, publicService(service));
  }

  const match = url.pathname.match(/^\/api\/services\/([^/]+)\/(start|stop|restart|clear-logs)$/);
  if (req.method === "POST" && match) {
    const [, id, action] = match;
    const service = services.find(s => s.id === id);
    if (!service) return send(res, 404, { error: "Service not found." });

    if (action === "clear-logs") {
      service.logs = [];
      service.logMeta = [];
      broadcast({ type: "logs-cleared", id });
      return send(res, 200, { ok: true });
    }

    if (action === "stop") {
      await stopService(id);
      return send(res, 200, { ok: true });
    }

    if (action === "restart") {
      await stopService(id);
      const started = startService(service);
      broadcast({ type: "changed" });
      if (!started) return send(res, 400, { error: `Failed to start "${service.name}". Check its repository path.` });
      return send(res, 200, { ok: true });
    }

    if (processes.has(id)) return send(res, 409, { error: "Service is already running." });
    const started = startService(service);
    broadcast({ type: "changed" });
    if (!started) return send(res, 400, { error: `Failed to start "${service.name}". Check its repository path.` });
    return send(res, 200, { ok: true });
  }

  const apiEventsMatch = url.pathname.match(/^\/api\/services\/([^/]+)\/api-events$/);
  if (req.method === "GET" && apiEventsMatch) {
    const id = apiEventsMatch[1];
    const service = services.find(s => s.id === id);
    if (!service) return send(res, 404, { error: "Service not found." });
    const cfg = normalizeApiMonitorConfig(service.apiMonitor);
    const state = apiEventStore.getServiceState(id);
    const windowRaw = url.searchParams.get("window") || "all";
    const windowMs = windowRaw === "all" ? "all" : Number(windowRaw);
    const stats = computeStats(state.events, windowMs, cfg);
    const windowedEvents = filterEventsByWindow(state.events, windowMs);
    const duplicates = detectDuplicates(windowedEvents);
    const filtered = filterApiEvents(state.events, url.searchParams);
    return send(res, 200, {
      serviceId: id,
      serviceName: service.name,
      config: cfg,
      status: state.status,
      statusReason: state.statusReason,
      runtime: state.runtime,
      stats,
      duplicates,
      events: filtered
    });
  }

  const apiEventDetailMatch = url.pathname.match(/^\/api\/services\/([^/]+)\/api-events\/([^/]+)$/);
  if (req.method === "GET" && apiEventDetailMatch) {
    const [, id, eventId] = apiEventDetailMatch;
    const service = services.find(s => s.id === id);
    if (!service) return send(res, 404, { error: "Service not found." });
    const event = apiEventStore.getEventById(id, eventId);
    if (!event) return send(res, 404, { error: "API event not found." });
    if (event.frontendTrace && !event.frontendTrace.sourceFile && event.frontendTrace.generatedFile && event.frontendTrace.generatedLine) {
      const resolved = await sourceMapResolver.resolveLocation(
        event.frontendTrace.generatedFile,
        event.frontendTrace.generatedLine,
        event.frontendTrace.generatedColumn
      );
      if (resolved) {
        event.frontendTrace.sourceFile = resolved.sourceFile;
        event.frontendTrace.line = resolved.line;
        event.frontendTrace.column = resolved.column;
        if ((!event.frontendTrace.functionName || event.frontendTrace.functionName === "Unknown") && resolved.symbolName) {
          event.frontendTrace.functionName = resolved.symbolName;
        }
      }
    }
    const cfg = normalizeApiMonitorConfig(service.apiMonitor);
    const relatedLogs = correlateLogs(event, service.logMeta || [], cfg.logWindowMs);
    const latency = investigateLatency(event, apiEventStore.getEvents(id), relatedLogs, cfg);
    const aiContext = generateAiContext(event, service, relatedLogs, latency);
    return send(res, 200, { event, relatedLogs, latency, aiContext });
  }

  const clearApiMatch = url.pathname.match(/^\/api\/services\/([^/]+)\/api-events\/clear$/);
  if (req.method === "POST" && clearApiMatch) {
    const id = clearApiMatch[1];
    const service = services.find(s => s.id === id);
    if (!service) return send(res, 404, { error: "Service not found." });
    apiEventStore.clearServiceEvents(id);
    broadcast({ type: "api-events-cleared", id });
    broadcast({ type: "changed" });
    return send(res, 200, { ok: true });
  }

  const monitorCfgMatch = url.pathname.match(/^\/api\/services\/([^/]+)\/api-monitor$/);
  if ((req.method === "PUT" || req.method === "PATCH") && monitorCfgMatch) {
    const id = monitorCfgMatch[1];
    const service = services.find(s => s.id === id);
    if (!service) return send(res, 404, { error: "Service not found." });
    const body = await readBody(req);
    const prevCfg = normalizeApiMonitorConfig(service.apiMonitor);
    const nextCfg = normalizeApiMonitorConfig({
      ...prevCfg,
      ...body,
      thresholds: {
        ...prevCfg.thresholds,
        ...(body.thresholds && typeof body.thresholds === "object" ? body.thresholds : {})
      }
    });
    if (hasCustomApiMonitorConfig(nextCfg)) service.apiMonitor = nextCfg;
    else delete service.apiMonitor;
    save();
    apiEventStore.reclassifyServiceEvents(id, nextCfg);
    const proc = processes.get(id);
    const isRunning = Boolean(proc);
    apiEventStore.setServiceRuntimeState(id, {
      enabled: nextCfg.enabled,
      isRunning,
      command: service.command,
      preloadInjected: Boolean(proc?._apiMonitorActive)
    });
    const restartRequired = isRunning && (
      (nextCfg.enabled && !proc?._apiMonitorActive) ||
      prevCfg.enabled !== nextCfg.enabled ||
      prevCfg.captureErrorBody !== nextCfg.captureErrorBody ||
      prevCfg.maxBodyBytes !== nextCfg.maxBodyBytes
    );
    const state = apiEventStore.getServiceState(id);
    broadcast({ type: "changed" });
    return send(res, 200, {
      config: nextCfg,
      status: state.status,
      statusReason: state.statusReason,
      restartRequired
    });
  }

  if (req.method === "GET" && url.pathname === "/api/diagnostics/summary") {
    const serviceId = url.searchParams.get("serviceId") || "all";
    return send(res, 200, {
      enabled: diagnosticEngine.getSettings().enabled,
      summary: diagnosticEngine.store.getSummary(serviceId)
    });
  }

  if (req.method === "GET" && url.pathname === "/api/diagnostics/settings") {
    return send(res, 200, diagnosticEngine.getSettings());
  }

  if ((req.method === "PUT" || req.method === "PATCH") && url.pathname === "/api/diagnostics/settings") {
    const body = await readBody(req);
    const saved = diagnosticEngine.updateSettings(body);
    return send(res, 200, saved);
  }

  if (req.method === "GET" && url.pathname === "/api/diagnostics/rules") {
    return send(res, 200, diagnosticEngine.ruleEngine.listRules());
  }

  if (req.method === "GET" && url.pathname === "/api/diagnostics/issues") {
    const serviceId = url.searchParams.get("serviceId") || "all";
    const issues = diagnosticEngine.store.listIssues({
      serviceId,
      severity: url.searchParams.get("severity") || "all",
      category: url.searchParams.get("category") || "all",
      status: url.searchParams.get("status") || "all",
      windowMs: url.searchParams.get("window") || "all",
      q: url.searchParams.get("q") || ""
    });
    return send(res, 200, {
      enabled: diagnosticEngine.getSettings().enabled,
      summary: diagnosticEngine.store.getSummary(serviceId),
      issues
    });
  }

  if (req.method === "POST" && url.pathname === "/api/diagnostics/clear") {
    const body = await readBody(req).catch(() => ({}));
    const removed = diagnosticEngine.store.clearIssues({
      onlyResolved: Boolean(body?.onlyResolved),
      serviceId: body?.serviceId && body.serviceId !== "all" ? body.serviceId : null
    });
    diagnosticEngine.broadcastSummary();
    return send(res, 200, { ok: true, removed });
  }

  const diagActionMatch = url.pathname.match(/^\/api\/diagnostics\/issues\/([^/]+)\/(resolve|reopen|prompt)$/);
  if (diagActionMatch) {
    const [, issueId, action] = diagActionMatch;
    if (action === "prompt" && req.method === "GET") {
      const prompt = diagnosticEngine.generatePrompt(issueId);
      if (prompt === null) return send(res, 404, { error: "Diagnostic issue not found." });
      return send(res, 200, { issueId, prompt });
    }
    if (action === "resolve" && req.method === "POST") {
      const issue = diagnosticEngine.resolveIssue(issueId);
      if (!issue) return send(res, 404, { error: "Diagnostic issue not found." });
      return send(res, 200, { issue });
    }
    if (action === "reopen" && req.method === "POST") {
      const issue = diagnosticEngine.reopenIssue(issueId);
      if (!issue) return send(res, 404, { error: "Diagnostic issue not found." });
      return send(res, 200, { issue });
    }
  }

  const diagIssueMatch = url.pathname.match(/^\/api\/diagnostics\/issues\/([^/]+)$/);
  if (req.method === "GET" && diagIssueMatch) {
    const issueId = diagIssueMatch[1];
    const issue = diagnosticEngine.store.getIssue(issueId);
    if (!issue) return send(res, 404, { error: "Diagnostic issue not found." });
    const prompt = diagnosticEngine.generatePrompt(issueId);
    return send(res, 200, { issue, prompt });
  }

  if (req.method === "DELETE" && url.pathname.startsWith("/api/services/")) {
    const id = url.pathname.split("/").pop();
    if (processes.has(id)) return send(res, 409, { error: "Stop the service before removing it." });
    services = services.filter(s => s.id !== id);
    apiEventStore.deleteService(id);
    diagnosticEngine.deleteService(id);
    save();
    broadcast({ type: "changed" });
    return send(res, 200, { ok: true });
  }

  if (req.method === "POST" && url.pathname === "/api/api-monitor/enable-backends") {
    const updated = [];
    for (const s of services) {
      const isFrontendDev = /\b(?:nx\s+serve|ng\s+serve|vite|webpack-dev-server)\b/i.test(s.command || "")
        || /\bui\b/i.test(s.name || "");
      const prevCfg = normalizeApiMonitorConfig(s.apiMonitor);
      const nextCfg = normalizeApiMonitorConfig({ ...prevCfg, enabled: !isFrontendDev });
      if (hasCustomApiMonitorConfig(nextCfg)) s.apiMonitor = nextCfg;
      else delete s.apiMonitor;
      const proc = processes.get(s.id);
      apiEventStore.setServiceRuntimeState(s.id, {
        enabled: nextCfg.enabled,
        isRunning: Boolean(proc),
        command: s.command,
        preloadInjected: Boolean(proc?._apiMonitorActive)
      });
      updated.push({
        id: s.id,
        name: s.name,
        enabled: nextCfg.enabled,
        restartRequired: Boolean(proc && nextCfg.enabled && !proc._apiMonitorActive)
      });
    }
    save();
    broadcast({ type: "changed" });
    return send(res, 200, { ok: true, updated });
  }

  if (req.method === "POST" && url.pathname === "/api/start-all") {
    for (const s of services) {
      startService(s);
    }
    broadcast({ type: "changed" });
    return send(res, 200, { ok: true });
  }

  if (req.method === "POST" && url.pathname === "/api/stop-all") {
    await Promise.all(services.map(s => stopService(s.id)));
    broadcast({ type: "changed" });
    return send(res, 200, { ok: true });
  }

  if (req.method === "GET") {
    const requested = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
    const file = path.resolve(PUBLIC, requested);
    if (!file.startsWith(PUBLIC + path.sep) && file !== path.join(PUBLIC, "index.html")) {
      return send(res, 403, { error: "Forbidden" });
    }
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, { error: "Not found" });
    const ext = path.extname(file).toLowerCase();
    const mimeTypes = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".svg": "image/svg+xml",
      ".json": "application/json; charset=utf-8"
    };
    res.writeHead(200, { "Content-Type": mimeTypes[ext] || "text/plain; charset=utf-8" });
    return fs.createReadStream(file).pipe(res);
  }

  send(res, 404, { error: "Not found" });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(err => send(res, 500, { error: err.message }));
});
server.listen(PORT, HOST, () => {
  activePort = server.address()?.port || PORT;
  console.log(`Local Service Manager: http://${HOST}:${activePort}`);
});

let shuttingDown = false;
function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const [id, child] of processes.entries()) {
    if (child?.pid) killProcessTreeSync(child.pid);
    processes.delete(id);
  }
  clearPidFile();
  for (const res of clients) {
    try { res.end(); } catch {}
  }
  clients.clear();
  try { server.close(); } catch {}
  process.exit(exitCode);
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]) {
  process.on(sig, () => shutdown(0));
}

process.on("exit", () => {
  for (const child of processes.values()) {
    if (child?.pid) killProcessTreeSync(child.pid);
  }
  clearPidFile();
});
