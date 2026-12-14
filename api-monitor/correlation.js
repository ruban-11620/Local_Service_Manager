const http = require("node:http");

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_VAL = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64_CHARS.length; i++) {
  BASE64_VAL[BASE64_CHARS.charCodeAt(i)] = i;
}

function decodeVlqSegment(str, startIdx) {
  const fields = [];
  let idx = startIdx;
  while (idx < str.length) {
    const ch = str.charCodeAt(idx);
    if (ch === 44 || ch === 59) break; // ',' or ';'
    let result = 0;
    let shift = 0;
    let continuation = true;
    while (continuation) {
      if (idx >= str.length) return { fields, nextIdx: idx };
      const code = str.charCodeAt(idx++);
      const digit = code < 128 ? BASE64_VAL[code] : -1;
      if (digit < 0) return { fields, nextIdx: idx };
      continuation = (digit & 32) !== 0;
      result += (digit & 31) << shift;
      shift += 5;
    }
    const isNeg = (result & 1) === 1;
    const val = result >> 1;
    fields.push(isNeg ? -val : val);
  }
  return { fields, nextIdx: idx };
}

function parseSourceMapMappings(rawMap) {
  if (!rawMap || typeof rawMap !== "object" || typeof rawMap.mappings !== "string") return null;
  const mappings = rawMap.mappings;
  const lines = [];
  let currentLine = [];
  let genCol = 0;
  let sourceIdx = 0;
  let origLine = 0;
  let origCol = 0;
  let nameIdx = 0;

  let i = 0;
  while (i < mappings.length) {
    const ch = mappings.charCodeAt(i);
    if (ch === 59) { // ';'
      lines.push(currentLine);
      currentLine = [];
      genCol = 0;
      i++;
      continue;
    }
    if (ch === 44) { // ','
      i++;
      continue;
    }
    const { fields, nextIdx } = decodeVlqSegment(mappings, i);
    i = nextIdx;
    if (fields.length >= 1) {
      genCol += fields[0];
      if (fields.length >= 4) {
        sourceIdx += fields[1];
        origLine += fields[2];
        origCol += fields[3];
        let segNameIdx = null;
        if (fields.length >= 5) {
          nameIdx += fields[4];
          segNameIdx = nameIdx;
        }
        currentLine.push({
          genCol,
          sourceIdx,
          origLine,
          origCol,
          nameIdx: segNameIdx
        });
      }
    }
  }
  lines.push(currentLine);

  return {
    sources: Array.isArray(rawMap.sources) ? rawMap.sources : [],
    names: Array.isArray(rawMap.names) ? rawMap.names : [],
    sourceRoot: typeof rawMap.sourceRoot === "string" ? rawMap.sourceRoot : "",
    lines
  };
}

function lookupSourcePosition(parsedMap, generatedLine1, generatedCol1 = 1) {
  if (!parsedMap || !Array.isArray(parsedMap.lines)) return null;
  const lineIdx = Math.max(0, Number(generatedLine1) - 1);
  const segments = parsedMap.lines[lineIdx];
  if (!segments || segments.length === 0) return null;

  const targetCol = Math.max(0, Number(generatedCol1 || 1) - 1);
  let lo = 0;
  let hi = segments.length - 1;
  let best = segments[0];
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segments[mid].genCol <= targetCol) {
      best = segments[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const rawSource = parsedMap.sources[best.sourceIdx];
  if (!rawSource) return null;
  const cleanSource = rawSource.replace(/^webpack:\/\/\/?|^\/@fs\//, "");
  return {
    sourceFile: parsedMap.sourceRoot ? `${parsedMap.sourceRoot}${cleanSource}` : cleanSource,
    line: best.origLine + 1,
    column: best.origCol + 1,
    symbolName: best.nameIdx !== null ? (parsedMap.names[best.nameIdx] || null) : null
  };
}

function isLocalhostHttpUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:") return false;
    return u.hostname === "localhost" || u.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

function fetchLocalText(url, maxBytes = 8 * 1024 * 1024, timeoutMs = 1200) {
  if (!isLocalhostHttpUrl(url)) return Promise.resolve(null);
  return new Promise(resolve => {
    let settled = false;
    const done = val => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.get(url, { timeout: timeoutMs }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        return done(null);
      }
      const chunks = [];
      let total = 0;
      res.on("data", chunk => {
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy();
          return done(null);
        }
        chunks.push(chunk);
      });
      res.on("end", () => done(Buffer.concat(chunks).toString("utf8")));
      res.on("error", () => done(null));
    });
    req.on("timeout", () => {
      req.destroy();
      done(null);
    });
    req.on("error", () => done(null));
  });
}

class SourceMapResolver {
  constructor(maxCache = 40) {
    this.maxCache = maxCache;
    /** @type {Map<string, object|null>} */
    this.cache = new Map();
  }

  setCache(key, value) {
    if (this.cache.size >= this.maxCache) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    this.cache.set(key, value);
  }

  async resolveLocation(generatedFile, generatedLine, generatedColumn) {
    if (!generatedFile || !generatedLine || !isLocalhostHttpUrl(generatedFile)) {
      return null;
    }

    let parsedMap = this.cache.get(generatedFile);
    if (parsedMap === undefined) {
      parsedMap = null;
      // 1. Try <generatedFile>.map directly
      const directMapUrl = generatedFile.split("?")[0] + ".map";
      let mapJsonText = await fetchLocalText(directMapUrl);

      // 2. If not found, inspect generated JS for //# sourceMappingURL=
      if (!mapJsonText) {
        const jsText = await fetchLocalText(generatedFile);
        if (jsText) {
          const match = jsText.match(/\/\/# sourceMappingURL=([^\s]+)\s*$/);
          if (match) {
            const ref = match[1];
            if (ref.startsWith("data:application/json;base64,")) {
              try {
                mapJsonText = Buffer.from(ref.slice("data:application/json;base64,".length), "base64").toString("utf8");
              } catch {}
            } else {
              try {
                const resolvedUrl = new URL(ref, generatedFile).toString();
                mapJsonText = await fetchLocalText(resolvedUrl);
              } catch {}
            }
          }
        }
      }

      if (mapJsonText) {
        try {
          const rawMap = JSON.parse(mapJsonText);
          parsedMap = parseSourceMapMappings(rawMap);
        } catch {
          parsedMap = null;
        }
      }
      this.setCache(generatedFile, parsedMap);
    }

    if (!parsedMap) return null;
    return lookupSourcePosition(parsedMap, generatedLine, generatedColumn);
  }
}

function correlateLogs(event, logMetaList, windowMs = 5000) {
  if (!event || !Array.isArray(logMetaList) || logMetaList.length === 0) return [];
  const start = (event.startTimeMs || 0) - windowMs;
  const end = (event.endTimeMs || event.startTimeMs || 0) + windowMs;
  const reqId = event.requestId ? String(event.requestId) : "";

  const matched = [];
  for (const entry of logMetaList) {
    if (!entry) continue;
    const hasReqId = Boolean(reqId && entry.clean && entry.clean.includes(reqId));
    const inWindow = typeof entry.ts === "number" && entry.ts >= start && entry.ts <= end;
    if (hasReqId || inWindow) {
      matched.push({
        line: entry.raw,
        clean: entry.clean,
        ts: entry.ts,
        matchType: hasReqId ? "request-id" : "timestamp-approx"
      });
    }
  }
  return matched.slice(-40);
}

module.exports = {
  parseSourceMapMappings,
  lookupSourcePosition,
  SourceMapResolver,
  correlateLogs
};
