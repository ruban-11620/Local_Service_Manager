import { Injectable } from '@angular/core';
import { ApiOriginDescriptor, ApiOriginMetadata, FrontendTelemetryEvent } from './api-observer.types';

const DEFAULT_MANAGER_URL = 'http://127.0.0.1:4173/api/telemetry/frontend';

const INTERNAL_FRAME_RE = /(?:api-observer\.|zone\.js|rxjs|@angular\/common|@angular\/core|node_modules)/i;

@Injectable({ providedIn: 'root' })
export class ApiObserverService {
  private managerUrl = DEFAULT_MANAGER_URL;
  private enabled = true;
  private correlationHeader = 'X-Correlation-Id';

  configure(options: { enabled?: boolean; managerUrl?: string; correlationHeader?: string }): void {
    if (typeof options.enabled === 'boolean') this.enabled = options.enabled;
    if (options.managerUrl) this.managerUrl = options.managerUrl;
    if (options.correlationHeader) this.correlationHeader = options.correlationHeader;
  }

  getCorrelationHeaderName(): string {
    return this.correlationHeader;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isManagerTelemetryUrl(url: string): boolean {
    return url.startsWith('http://127.0.0.1:4173/api/telemetry') || url.startsWith('http://localhost:4173/api/telemetry');
  }

  createRequestId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `lsm-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  captureOrigin(explicitContext: ApiOriginDescriptor | null, scopedOrigin: ApiOriginDescriptor | null): ApiOriginMetadata {
    const rawStack = new Error().stack || null;
    const frame = this.extractFirstAppFrame(rawStack);

    if (explicitContext && (explicitContext.component || explicitContext.service || explicitContext.functionName)) {
      return {
        component: explicitContext.component || 'Unknown',
        service: explicitContext.service || frame.service || 'Unknown',
        functionName: explicitContext.functionName || frame.functionName || 'Unknown',
        sourceFile: null,
        line: null,
        column: null,
        generatedFile: frame.generatedFile,
        generatedLine: frame.generatedLine,
        generatedColumn: frame.generatedColumn,
        stack: rawStack,
        attributionMode: 'http-context'
      };
    }

    if (scopedOrigin && (scopedOrigin.component || scopedOrigin.service || scopedOrigin.functionName)) {
      return {
        component: scopedOrigin.component || 'Unknown',
        service: scopedOrigin.service || frame.service || 'Unknown',
        functionName: scopedOrigin.functionName || frame.functionName || 'Unknown',
        sourceFile: null,
        line: null,
        column: null,
        generatedFile: frame.generatedFile,
        generatedLine: frame.generatedLine,
        generatedColumn: frame.generatedColumn,
        stack: rawStack,
        attributionMode: 'component-scope'
      };
    }

    return {
      component: frame.component || 'Unknown',
      service: frame.service || 'Unknown',
      functionName: frame.functionName || 'Unknown',
      sourceFile: null,
      line: null,
      column: null,
      generatedFile: frame.generatedFile,
      generatedLine: frame.generatedLine,
      generatedColumn: frame.generatedColumn,
      stack: rawStack,
      attributionMode: frame.hasFrame ? 'stack-trace' : 'unknown'
    };
  }

  sendTelemetry(event: FrontendTelemetryEvent): void {
    if (!this.enabled || typeof fetch !== 'function') return;
    try {
      // Bypass Angular HttpClient completely so telemetry never loops through the interceptor
      void fetch(this.managerUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
        keepalive: true
      }).catch(() => {});
    } catch {
      // Never affect host Angular app if Local Service Manager is offline
    }
  }

  private extractFirstAppFrame(stack: string | null): {
    hasFrame: boolean;
    component: string | null;
    service: string | null;
    functionName: string | null;
    generatedFile: string | null;
    generatedLine: number | null;
    generatedColumn: number | null;
  } {
    if (!stack) {
      return {
        hasFrame: false,
        component: null,
        service: null,
        functionName: null,
        generatedFile: null,
        generatedLine: null,
        generatedColumn: null
      };
    }

    let component: string | null = null;
    let service: string | null = null;
    let functionName: string | null = null;
    let generatedFile: string | null = null;
    let generatedLine: number | null = null;
    let generatedColumn: number | null = null;

    const lines = stack.split('\n').slice(1);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || INTERNAL_FRAME_RE.test(line)) continue;

      // Chrome/V8 stack frame: "at ClassName.methodName (http://localhost:4400/main.js:123:45)"
      const v8Match = line.match(/^at\s+(?:([^\s(]+)\s+\()?((?:https?:\/\/|webpack:\/\/)[^):]+):(\d+):(\d+)\)?$/);
      if (!v8Match) continue;

      const symbol = v8Match[1] || '';
      const fileUrl = v8Match[2] || null;
      const ln = Number(v8Match[3]);
      const col = Number(v8Match[4]);

      if (!generatedFile && fileUrl) {
        generatedFile = fileUrl;
        generatedLine = Number.isFinite(ln) ? ln : null;
        generatedColumn = Number.isFinite(col) ? col : null;
      }

      if (symbol) {
        const dotIdx = symbol.lastIndexOf('.');
        const owner = dotIdx > 0 ? symbol.slice(0, dotIdx) : null;
        const fn = dotIdx > 0 ? symbol.slice(dotIdx + 1) : symbol;
        if (!functionName && fn && !/^_+$/.test(fn)) functionName = fn;
        if (owner) {
          if (/Component$/i.test(owner) && !component) component = owner;
          else if (/Service$/i.test(owner) && !service) service = owner;
        }
      }

      if (component && service) break;
    }

    return {
      hasFrame: Boolean(generatedFile || functionName || component || service),
      component,
      service,
      functionName,
      generatedFile,
      generatedLine,
      generatedColumn
    };
  }
}
