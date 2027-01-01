type LogLevel = 'info' | 'warn' | 'error';

export interface ObservabilityContext {
  requestId: string;
  correlationId: string;
}

interface LambdaContextLike {
  awsRequestId?: string;
}

type EventLike = {
  headers?: Record<string, string | undefined>;
  requestContext?: { requestId?: string };
};

const REDACTED = '[REDACTED]';
const CORRELATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const JWT_PATTERN = /(?:^|\s)eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\s|$)/;
const AUTHORIZATION_PATTERN = /^\s*(?:Bearer|Basic|Digest|HMAC|AWS4-HMAC-SHA256)\s+/i;
const OBSERVED_SERVICES = [
  'router',
  'post-confirmation',
  'pre-signup',
  'account-closure-worker',
  'account-closure-reconciler',
  'commercial-config-broker',
  'commercial-inventory-executor',
  'catalog',
  'access-reader',
  'access-code-redeemer',
  'sponsored-access-broker',
  'family-pilot-broker',
  'family-majority-reconciler',
  'account-closure-request',
  'privacy-maintenance',
] as const;
export type ObservedService = (typeof OBSERVED_SERVICES)[number];
const COMMERCIAL_METRICS = new Set([
  'ConfigurationDrift',
  'CommercialConfigurationUnavailable',
  'CommercialConfigurationStale',
  'AccessCodeIssued',
  'AccessCodeRedeemed',
  'AccessCodeRevoked',
  'AccessCodeExtended',
  'AccessCodeInvalid',
  'AccessCodeRateLimited',
  'AccessCodeConflict',
]);
const COMMERCIAL_STAGES = new Set(['dev', 'test', 'prod']);
export type CommercialEmfMetricName =
  | 'ConfigurationDrift'
  | 'CommercialConfigurationUnavailable'
  | 'CommercialConfigurationStale'
  | 'AccessCodeIssued'
  | 'AccessCodeRedeemed'
  | 'AccessCodeRevoked'
  | 'AccessCodeExtended'
  | 'AccessCodeInvalid'
  | 'AccessCodeRateLimited'
  | 'AccessCodeConflict';
export type CommercialMetricStage = 'dev' | 'test' | 'prod';
export type SyncMetricRoute = 'changes' | 'push';
export const SYNC_ROUTE_METRICS = {
  namespace: 'RoadMap2U/Sync',
  latency: 'Latency',
  serverErrors: 'ServerErrors',
} as const;

function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, '').toLowerCase();
  return (
    normalized === 'authorization' ||
    normalized === 'body' ||
    normalized === 'code' ||
    normalized.endsWith('code') ||
    normalized.includes('jwt') ||
    normalized.includes('token') ||
    normalized.includes('password') ||
    normalized.includes('secret') ||
    normalized.includes('hmac') ||
    normalized.includes('signature') ||
    normalized.includes('cookie') ||
    normalized === 'email' ||
    normalized.includes('phone') ||
    normalized.includes('address') ||
    normalized === 'sub' ||
    normalized === 'userid' ||
    normalized === 'username' ||
    normalized === 'displayname' ||
    normalized === 'userattributes'
  );
}

function redactValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return JWT_PATTERN.test(value) || AUTHORIZATION_PATTERN.test(value) ? REDACTED : value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);

  if (value instanceof Error) {
    return { name: value.name };
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, seen));

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      isSensitiveKey(key) ? REDACTED : redactValue(item, seen),
    ]),
  );
}

function redact(details: Record<string, unknown>): Record<string, unknown> {
  return redactValue(details, new WeakSet()) as Record<string, unknown>;
}

function correlationHeader(
  headers: Record<string, string | undefined> | undefined,
): string | undefined {
  const entry = Object.entries(headers ?? {}).find(
    ([name]) => name.toLowerCase() === 'x-correlation-id',
  );
  const value = entry?.[1]?.trim();
  return value && CORRELATION_ID_PATTERN.test(value) ? value : undefined;
}

export function resolveObservabilityContext(
  event: unknown,
  context?: LambdaContextLike,
): ObservabilityContext {
  const source = event && typeof event === 'object' ? (event as EventLike) : {};
  const requestId = source.requestContext?.requestId || context?.awsRequestId || 'unknown';
  return {
    requestId,
    correlationId: correlationHeader(source.headers) ?? requestId,
  };
}

export function structuredLog(
  level: LogLevel,
  event: string,
  context: ObservabilityContext,
  details: Record<string, unknown> = {},
): void {
  const entry = {
    ...redact(details),
    timestamp: new Date().toISOString(),
    level,
    event,
    requestId: context.requestId,
    correlationId: context.correlationId,
  };
  console[level](JSON.stringify(entry));
}

/** Emits only bounded, stage-level commercial metrics; no request or user data is accepted. */
export function emitCommercialMetric(
  metricName: CommercialEmfMetricName,
  stage: CommercialMetricStage,
): void {
  if (!COMMERCIAL_METRICS.has(metricName)) {
    throw new Error('commercial metric is not allowlisted');
  }
  if (!COMMERCIAL_STAGES.has(stage)) {
    throw new Error('commercial metric stage is not allowlisted');
  }
  console.info(
    JSON.stringify({
      _aws: process.env['ENABLE_PAID_MONITORING'] !== 'true' ? undefined : {
        Timestamp: Date.now(),
        CloudWatchMetrics: [
          {
            Namespace: 'RoadMap2U',
            Dimensions: [['stage']],
            Metrics: [{ Name: metricName, Unit: 'Count' }],
          },
        ],
      },
      stage,
      [metricName]: 1,
    }),
  );
}

export function emitCommercialBrokerAvailabilityMetric(
  statusCode: number,
  stage: CommercialMetricStage,
): void {
  if (statusCode === 503) {
    emitCommercialMetric('CommercialConfigurationUnavailable', stage);
  }
}

/** Sync metrics contain only fixed route/stage dimensions and numeric measurements. */
export function emitSyncRouteMetrics(
  route: SyncMetricRoute,
  stage: string | undefined,
  elapsedMs: number,
  statusCode: number,
): void {
  if (!stage || !COMMERCIAL_STAGES.has(stage) || (route !== 'changes' && route !== 'push')) return;
  const { namespace, latency, serverErrors } = SYNC_ROUTE_METRICS;
  // Write raw EMF so Lambda's console formatting cannot wrap the metric event.
  process.stdout.write(JSON.stringify({
    _aws: process.env['ENABLE_PAID_MONITORING'] !== 'true' ? undefined : {
      Timestamp: Date.now(),
      CloudWatchMetrics: [{
        Namespace: namespace,
        Dimensions: [['stage', 'route']],
        Metrics: [
          { Name: latency, Unit: 'Milliseconds' },
          { Name: serverErrors, Unit: 'Count' },
        ],
      }],
    },
    stage,
    route,
    [latency]: elapsedMs,
    [serverErrors]: statusCode >= 500 && statusCode < 600 ? 1 : 0,
  }) + '\n');
}

export function instrumentHandler<TEvent, TArgs extends unknown[], TResult>(
  service: ObservedService,
  handle: (event: TEvent, ...args: TArgs) => TResult | Promise<TResult>,
): (event: TEvent, ...args: TArgs) => Promise<TResult> {
  return async (event, ...args) => {
    const lambdaContext = args[0] as LambdaContextLike | undefined;
    const context = resolveObservabilityContext(event, lambdaContext);
    structuredLog('info', 'invocation.started', context, { service });
    try {
      const result = await handle(event, ...args);
      structuredLog('info', 'invocation.succeeded', context, { service });
      return result;
    } catch (error) {
      structuredLog('error', 'invocation.failed', context, { service, error });
      throw error;
    }
  };
}
