# Local Service Manager

A zero-dependency, local-only Node.js dashboard to launch, stop, restart, configure, and monitor multiple local development services and their live console output from one place.

---

## Requirements

- **Node.js** (v18 or newer recommended)
- Each service repository you add should already have its dependencies installed (for example, `npm install` completed in that repo)
- If a service uses the default `npm start` command, its folder must contain a `package.json` with a `start` script (custom commands such as `npm run dev` or `node index.js` are also supported)

No `npm install` is required in this folder — `server.js` uses only built-in Node.js modules.

---

## Quick Start

### Option 1: One-Click Launch on Windows (`.bat` file)

This repository includes [`start-manager.bat`](./start-manager.bat) for instant one-click startup:

```bat
@echo off
cd /d "%~dp0"

start "" http://127.0.0.1:4173

node server.js

pause
```

- **Double-click `start-manager.bat`** inside the project folder to open `http://127.0.0.1:4173` in your default browser and start `server.js`.
- `cd /d "%~dp0"` automatically switches into whichever folder holds `start-manager.bat`, so it works anywhere without editing paths.

#### Put a One-Click Launcher on Your Desktop

If you want a `.bat` file directly on your Desktop (or in another folder), either:
- Right-click `start-manager.bat` -> **Send to** -> **Desktop (create shortcut)**, **or**
- Create a `.bat` file on your Desktop and replace the folder path with your actual project location:

```bat
@echo off
cd /d "D:\path\to\local-service-manager"

start "" http://127.0.0.1:4173

node server.js

pause
```

> **Tip:** Leave the terminal window open while using the dashboard. Closing the terminal stops `server.js` and terminates all services started by it.

---

### Option 2: Run Manually from Terminal (Windows / macOS / Linux)

1. Open PowerShell, Command Prompt, or your terminal in the project folder:
   ```powershell
   cd path\to\local-service-manager
   ```
2. Start the manager:
   ```powershell
   node server.js
   ```
3. Open your browser to:
   ```text
   http://127.0.0.1:4173
   ```

---

## Adding & Managing Services

1. Click **New service** in the top-right bar.
2. Fill in:
   - **Service name**: Display name shown in the sidebar and detail header (for example, `Auth Service`).
   - **Repository folder (absolute path)**: Full path to the project root (for example, `D:\Projects\auth-service`).
   - **Start command**: Defaults to `npm start`, or enter any command you run in that repo (`npm run dev`, `node app.js`, etc.).
   - **Environment variables (optional)**: Optional `KEY=VALUE` lines passed to the spawned process.
3. Click **Add service**. Registered services are saved in `services.json`.

### Editing or Removing a Service

- Open the **Configuration** tab to view or edit a service's display name, working directory, or start command.
- If a service is currently running, **stop it first** before changing its folder path or start command.
- Removing a service deletes its entry from `services.json` only — your repository files on disk are never touched.

---

## Features

- **Fleet Controls**: Start, stop, or restart individual services, or use **Start all** / **Stop all** from the top bar.
- **Live Console Output**: Streams real-time `stdout` and `stderr` line-by-line over Server-Sent Events (latest `500` lines kept in memory per service) with ANSI color rendering, clickable URLs (plus a quick **Open** link when a local port is detected), text search with match highlights, log level filtering (`Info`, `Success`, `Warning`, `Error`, `Exit`), line wrap toggle, auto-scroll toggle (auto-pauses when scrolling up), one-click **Copy** (visible filtered lines), and `.log` file download.
- **Live Process Telemetry**: Tracks Command, Process status (`Running` / `Stopped`), Last exit code, live Uptime, live **Memory usage**, and live **CPU %** across the entire spawned process tree (sampled every 3 seconds via `Win32_Process` on Windows or `ps` on Linux/macOS).
- **API Monitor & AI Debugging**: Dedicated **API Monitor** tab per service (`Logs | Configuration | API Monitor | Diagnostics | Activity`) powered by a zero-dependency Node.js HTTP preload (`api-preload.js`):
  - **Opt-in per service**: Toggle **Monitor APIs** in the API Monitor or Configuration tab (and start/restart the service) to inject `NODE_OPTIONS=--require=.../api-preload.js` safely across CommonJS, ESM, and `nodemon`.
  - **Failure & Abort Detection**: Classifies `2xx`, `3xx`, `4xx`, `5xx`, aborted requests, and client-reported network failures.
  - **Latency & Payload Diagnostics**: Configurable thresholds (Normal `<300ms`, Moderate `300–1000ms`, Slow `1000–3000ms`, Critical `>=3000ms`), TTFB/write timing, large response warnings, P50/P95/P99 latency, and duplicate API call detection.
  - **AI Debugging Context**: One-click **Copy AI Context**, **Copy Error Details**, **Copy Request ID**, **Copy Related Logs**, and **Copy Frontend Trace** generating a structured Markdown prompt ready for Codex, Claude Code, or Antigravity.
  - **Angular Frontend Attribution (Optional)**: See [`examples/angular-integration/README.md`](./examples/angular-integration/README.md) for drop-in `HttpClient` interceptor, `HttpContext` attribution helpers, and automatic localhost `.js.map` source-map resolution.
- **Built-in Non-AI Diagnostic Engine**: Dedicated **Diagnostics** tab (`diagnostics/`) using purely local, deterministic rules—zero external AI APIs or npm dependencies:
  - **API, Latency & Pattern Rules**: Classifies `400`–`504`, aborted, and network failures; flags slow/critical latency, large payloads, duplicate/high-frequency call bursts, and elevated endpoint failure rates; distinguishes observed facts from rule hypotheses.
  - **Service Health & Resource Rules**: Detects unexpected process exits (ignoring user-requested stops), crash/restart loops, sustained high CPU/memory, and potential memory growth trends over rolling samples.
  - **Deduplication, Lifecycle & Prompt Export**: Deduplicates repeated occurrences, supports resolving/reopening issues, persists thresholds in `diagnostic-settings.json`, streams `diagnostic:*` events via SSE, and generates secret-redacted **Copy Prompt** briefs ready for external coding agents.
- **Lifecycle Activity**: Dedicated **Activity** tab showing recent start, stop, exit, and error events.
- **Themes & Workspace Preferences**: Click the theme button in the top bar to pick from **9 colourways** (6 dark: `Graphite`, `Obsidian`, `Amber room`, `Nordic`, `Phosphor`, `Crimson lab`; 3 light: `Paper`, `Blueprint`, `Mint paper`), adjust workspace density (`Compact`, `Default`, `Spacious`), change console font size (`12px`, `14px`, `16px`), and toggle line numbers or level tags.
- **Responsive Layout**: Resizable sidebar on desktop (double-click divider to reset) and a collapsible Services drawer on mobile/tablet screens. Active service and tab state sync to the URL (`?service=...&tab=...`).

### Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `/` or `Ctrl + K` / `Cmd + K` | Focus service search |
| `Ctrl + B` / `Cmd + B` | Collapse / expand services sidebar |
| `↑` / `↓` | Switch between visible services |
| `Escape` | Clear focused search or close menus/dialogs |

---

## Notes & Limitations

- **Local-only by design**: `server.js` binds strictly to `127.0.0.1:4173` and has no authentication. Do **not** expose it directly to your LAN or the public internet.
- **Process lifecycle**: Closing the browser tab leaves your services running, but stopping `server.js` (or closing its terminal window) automatically terminates all child process trees it started. Stale PIDs tracked in `.pids.json` are cleaned up on next startup.
- **Log & API retention**: Console logs (`500` lines max per service) and API Monitor events (`1000` requests max per service by default, configurable) are held in memory and cleared independently. Use the download button in the console toolbar if you want to save a `.log` snapshot.
- **Sensitive data protection**: `Authorization` headers, cookies, CSRF/API-key headers, and sensitive query parameters (`token`, `password`, `secret`, etc.) are automatically redacted or stripped before storage. Request and response bodies are not captured by default (error JSON snippets are opt-in and capped).
- **Development utility**: Built for local multi-service development workflows rather than production process supervision (use PM2 or systemd for production workloads).

## Verification & Tests

Run syntax checks and the zero-dependency Node test suite:

```powershell
node --test tests/api-monitor.test.js tests/diagnostic-engine.test.js
```
