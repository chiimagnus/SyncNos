export type CaptureCompleteness = 'complete' | 'partial';

export type CaptureMeta = {
  completeness: CaptureCompleteness;
  identityVerified: boolean;
  reasons?: string[];
  metrics?: Record<string, number | boolean>;
};

export type CaptureMessageMergePolicy =
  | 'preserve-existing-markdown'
  | 'preserve-existing-content'
  | 'preserve-existing-content-with-images';

export type CaptureMessageTransientFields = {
  captureSequencePolicy?: 'preserve-existing-tail' | 'reconcile-existing-order';
  captureMergePolicy?: CaptureMessageMergePolicy;
};

export type CapturePersistencePlan = {
  mode: 'snapshot' | 'append';
  diff: { added: string[]; updated: string[]; removed: string[] } | null;
};

export type CaptureIntegritySuccess = {
  ok: true;
  snapshot: any;
  meta: CaptureMeta | null;
  persistence: CapturePersistencePlan;
};

export type CaptureIntegrityFailure = {
  ok: false;
  code: 'capture_integrity_unverified' | 'capture_integrity_no_safe_messages';
  meta: CaptureMeta;
};

export type CaptureIntegrityResult = CaptureIntegritySuccess | CaptureIntegrityFailure;

export const CAPTURE_INTEGRITY_GUARDED_COLLECTOR_IDS = new Set<string>([
  'chatgpt',
  'claude',
  'googleaistudio',
  'deepseek',
  'doubao',
  'kimi',
  'notionai',
  'poe',
  'yuanbao',
  'zai',
  'grok',
]);

function stableString(value: unknown): string {
  return String(value || '').trim();
}

function stableIdentityString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function dedupeStrings(values: unknown): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of Array.isArray(values) ? values : []) {
    const text = stableString(value);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
  }
  return result;
}

function normalizeMetrics(value: unknown): Record<string, number | boolean> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const metrics: Record<string, number | boolean> = {};
  for (const [key, metric] of Object.entries(value as Record<string, unknown>)) {
    const normalizedKey = stableString(key);
    if (!normalizedKey || (typeof metric !== 'number' && typeof metric !== 'boolean')) continue;
    if (typeof metric === 'number' && !Number.isFinite(metric)) continue;
    metrics[normalizedKey] = metric;
  }
  return Object.keys(metrics).length ? metrics : undefined;
}

function normalizeMeta(raw: unknown): CaptureMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  if (input.completeness !== 'complete' && input.completeness !== 'partial') return null;
  if (typeof input.identityVerified !== 'boolean') return null;
  const reasons = dedupeStrings(input.reasons);
  const metrics = normalizeMetrics(input.metrics);
  return {
    completeness: input.completeness,
    identityVerified: input.identityVerified,
    ...(reasons.length ? { reasons } : null),
    ...(metrics ? { metrics } : null),
  };
}

function normalizedMergePolicy(value: unknown): CaptureMessageMergePolicy | null {
  return value === 'preserve-existing-markdown' ||
    value === 'preserve-existing-content' ||
    value === 'preserve-existing-content-with-images'
    ? value
    : null;
}

function isStablePartialKey(value: unknown): value is string {
  const key = stableIdentityString(value);
  return !!key && !key.toLowerCase().startsWith('fallback_');
}

function failureMeta(meta: CaptureMeta | null, reason: string): CaptureMeta {
  return {
    completeness: 'partial',
    identityVerified: meta?.identityVerified === true,
    reasons: dedupeStrings([...(meta?.reasons || []), reason]),
    ...(meta?.metrics ? { metrics: meta.metrics } : null),
  };
}

export function resolveCaptureIntegrity(collectorId: unknown, snapshot: any): CaptureIntegrityResult {
  const normalizedCollectorId = stableIdentityString(collectorId).toLowerCase();
  const isGuarded = CAPTURE_INTEGRITY_GUARDED_COLLECTOR_IDS.has(normalizedCollectorId);
  const meta = normalizeMeta(snapshot?.captureMeta);
  const rawMessages = Array.isArray(snapshot?.messages) ? snapshot.messages : [];

  if (isGuarded) {
    const source = stableIdentityString(snapshot?.conversation?.source).toLowerCase();
    const conversationKey = stableIdentityString(snapshot?.conversation?.conversationKey);
    if (!meta || meta.identityVerified !== true || source !== normalizedCollectorId || !conversationKey) {
      return {
        ok: false,
        code: 'capture_integrity_unverified',
        meta: failureMeta(meta, 'capture_integrity_unverified'),
      };
    }
  }

  if (!meta && !isGuarded) {
    return {
      ok: true,
      snapshot,
      meta: null,
      persistence: { mode: 'snapshot', diff: null },
    };
  }

  let effectiveMeta = meta as CaptureMeta;
  const completeKeys: string[] = rawMessages.map((message: any) => stableIdentityString(message?.messageKey));
  const completeKeysAreSafe =
    rawMessages.length > 0 &&
    completeKeys.every((key) => isStablePartialKey(key)) &&
    new Set(completeKeys).size === completeKeys.length;
  const unsafeComplete = isGuarded && effectiveMeta.completeness === 'complete' && !completeKeysAreSafe;
  if (unsafeComplete) {
    effectiveMeta = failureMeta(effectiveMeta, 'capture_integrity_complete_untrusted');
  }
  const forcePartial = effectiveMeta.completeness === 'partial' || unsafeComplete;

  if (!forcePartial) {
    return {
      ok: true,
      snapshot: { ...snapshot, captureMeta: effectiveMeta },
      meta: effectiveMeta,
      persistence: { mode: 'snapshot', diff: null },
    };
  }

  const hasUntrustedOrder = (effectiveMeta.reasons || []).some(
    (reason) => reason === 'order_unanchored' || reason === 'order_conflict',
  );
  const anchoredDomTail = normalizedCollectorId === 'chatgpt' && effectiveMeta.metrics?.stoppedAtKey === true;
  const captureSequencePolicy =
    hasUntrustedOrder || anchoredDomTail ? 'preserve-existing-tail' : 'reconcile-existing-order';
  const firstPositions: string[] = [];
  const byKey = new Map<string, any>();
  for (const message of rawMessages) {
    const key = stableIdentityString(message?.messageKey);
    if (!isStablePartialKey(key)) continue;
    if (!byKey.has(key)) firstPositions.push(key);
    const captureMergePolicy =
      normalizedMergePolicy(message?.captureMergePolicy) ??
      (normalizedCollectorId === 'chatgpt' ? 'preserve-existing-content' : null);
    byKey.set(key, {
      ...message,
      messageKey: key,
      captureSequencePolicy,
      ...(captureMergePolicy ? { captureMergePolicy } : null),
    });
  }

  const messages = firstPositions.map((key) => byKey.get(key));
  if (!messages.length) {
    return {
      ok: false,
      code: 'capture_integrity_no_safe_messages',
      meta: failureMeta(effectiveMeta, 'capture_integrity_no_safe_messages'),
    };
  }

  const normalizedMeta: CaptureMeta = {
    ...effectiveMeta,
    completeness: 'partial',
  };
  const keys = messages.map((message: any) => message.messageKey);
  return {
    ok: true,
    snapshot: { ...snapshot, messages, captureMeta: normalizedMeta },
    meta: normalizedMeta,
    persistence: {
      mode: 'append',
      diff: { added: keys, updated: [], removed: [] },
    },
  };
}
