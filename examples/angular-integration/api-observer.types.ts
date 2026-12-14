export type AttributionMode = 'http-context' | 'component-scope' | 'stack-trace' | 'unknown';

export interface ApiOriginMetadata {
  component: string;
  service: string;
  functionName: string;
  sourceFile: string | null;
  line: number | null;
  column: number | null;
  generatedFile: string | null;
  generatedLine: number | null;
  generatedColumn: number | null;
  stack: string | null;
  attributionMode: AttributionMode;
}

export interface FrontendTelemetryEvent {
  type: 'frontend';
  requestId: string;
  serviceId?: string | null;
  timestampMs: number;
  method: string;
  url: string;
  targetPort?: number | null;
  statusCode: number | null;
  networkError: boolean;
  errorMessage: string | null;
  durationMs: number;
  origin: ApiOriginMetadata;
}

export interface ApiOriginDescriptor {
  component?: string;
  service?: string;
  functionName?: string;
}
