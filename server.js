const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFile, execFileSync } = require("node:child_process");

const HOST = "127.0.0.1";
const PORT = 4173;
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, "public");
const DATA_FILE = path.join(ROOT, "services.json");
const PIDS_FILE = path.join(ROOT, ".pids.json");
const MAX_LOG_LINES = 500;

let services = [];
const processes = new Map();
const clients = new Set();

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

function loadServices() {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    if (!Array.isArray(raw)) return [];
    // Always initialize runtime-only fields fresh so no service appears "running" on startup
    return raw.map(s => {
      const env = normalizeEnv(s.env);
      return {
        id: s.id,
        name: s.name,
        cwd: s.cwd,
        command: String(s.command || "npm start").trim() || "npm start",
        ...(env ? { env } : {}),
        logs: [],
        lastExitCode: null,
        lastExitSignal: null
      };
    });
  } catch {
    return [];
  }
}

function save() {
  const clean = services.map(({ id, name, cwd, command, env }) => ({
    id,
    name,
    cwd,
    command: command || "npm start",
    ...(env && Object.keys(env).length > 0 ? { env } : {})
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
    let pidFileChanged = false;
    for (const { id, pid, child } of targets) {
      if (processes.get(id) !== child) continue;
      const seen = new Set();
      const queue = [pid];
      let totalBytes = 0;
      const descendants = [];
      while (queue.length > 0) {
        const cur = queue.shift();
        if (seen.has(cur)) continue;
        seen.add(cur);
        const info = byPid.get(cur);
        if (info) totalBytes += info.bytes;
        if (cur !== pid) descendants.push(cur);
        const kids = childrenByParent.get(cur);
        if (kids) {
          for (const k of kids) if (!seen.has(k)) queue.push(k);
        }
      }
      child._memoryBytes = totalBytes;
      child._pidCount = seen.has(pid) && byPid.has(pid) ? seen.size : descendants.length;
      if (descendants.length > 0) {
        const prevKey = (child._descendants || []).join(",");
        const nextKey = descendants.join(",");
        if (prevKey !== nextKey) {
          child._descendants = descendants;
          pidFileChanged = true;
        }
      }
      metrics[id] = { memoryBytes: child._memoryBytes, pidCount: child._pidCount };
    }
    if (pidFileChanged) writePidFile();
    if (Object.keys(metrics).length > 0) broadcast({ type: "metrics", metrics });
  };

  if (process.platform === "win32") {
    execFile("powershell", [
      "-NoProfile", "-NonInteractive", "-Command",
      "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize | ForEach-Object { \"$($_.ProcessId),$($_.ParentProcessId),$($_.WorkingSetSize)\" }"
    ], { encoding: "utf8", windowsHide: true, timeout: 6000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      metricsSampling = false;
      if (err || !stdout) return;
      const byPid = new Map();
      const childrenByParent = new Map();
      for (const line of stdout.split(/\r?\n/)) {
        const parts = line.trim().split(",");
        if (parts.length !== 3) continue;
        const pid = Number(parts[0]);
        const ppid = Number(parts[1]);
        const bytes = Number(parts[2]) || 0;
        if (!pid) continue;
        byPid.set(pid, { ppid, bytes });
        if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, []);
        childrenByParent.get(ppid).push(pid);
      }
      applySample(byPid, childrenByParent);
    });
  } else {
    execFile("ps", ["-eo", "pid=,ppid=,rss="], { encoding: "utf8", timeout: 4000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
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
        if (!pid) continue;
        byPid.set(pid, { ppid, bytes });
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

function log(id, message) {
  const service = services.find(s => s.id === id);
  if (!service) return;
  service.logs ||= [];
  const cleanMsg = String(message).replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/^\n+|\n+$/g, "");
  if (!cleanMsg || !stripAnsiControl(cleanMsg).trim()) return;
  const line = `[${new Date().toLocaleTimeString()}] ${cleanMsg}`;
  service.logs.push(line);
  if (service.logs.length > MAX_LOG_LINES) service.logs.splice(0, service.logs.length - MAX_LOG_LINES);
  broadcast({ type: "log", id, line });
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
  return {
    id: s.id,
    name: s.name,
    cwd: s.cwd,
    command: s.command || "npm start",
    env: s.env || {},
    status: proc ? "running" : "stopped",
    pid: proc ? (proc.pid ?? null) : null,
    startedAt: proc ? (proc._startedAt ?? null) : null,
    lastExitCode: s.lastExitCode ?? null,
    lastExitSignal: s.lastExitSignal ?? null,
    memoryBytes: proc ? (proc._memoryBytes ?? null) : null,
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

function startService(service) {
  if (processes.has(service.id)) return false;
  if (!service.cwd || !fs.existsSync(service.cwd) || !fs.statSync(service.cwd).isDirectory()) {
    log(service.id, `ERROR: Directory not found: ${service.cwd || "(empty)"}`);
    return false;
  }
  const cmd = String(service.command || "npm start").trim() || "npm start";
  service.lastExitCode = null;
  service.lastExitSignal = null;
  log(service.id, `Starting: ${cmd} (${service.cwd})`);
  const child = spawn(cmd, [], {
    cwd: service.cwd,
    shell: true,
    windowsHide: true,
    detached: process.platform !== "win32",
    env: { ...process.env, ...(service.env || {}) }
  });
  child._startedAt = Date.now();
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
      writePidFile();
      log(service.id, `Process exited (code=${code}, signal=${signal || "none"}).`);
      broadcast({ type: "changed" });
    }
  });
  return true;
}

function stopService(id) {
  const child = processes.get(id);
  if (!child) return Promise.resolve(false);
  log(id, "Stop requested...");
  return new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (processes.get(id) === child) {
        processes.delete(id);
        writePidFile();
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

async function handle(req, res) {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);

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
    services.push({
      id,
      name,
      cwd,
      command,
      ...(env ? { env } : {}),
      logs: [],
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

  if (req.method === "DELETE" && url.pathname.startsWith("/api/services/")) {
    const id = url.pathname.split("/").pop();
    if (processes.has(id)) return send(res, 409, { error: "Stop the service before removing it." });
    services = services.filter(s => s.id !== id);
    save();
    broadcast({ type: "changed" });
    return send(res, 200, { ok: true });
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
  console.log(`Local Service Manager: http://${HOST}:${PORT}`);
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
