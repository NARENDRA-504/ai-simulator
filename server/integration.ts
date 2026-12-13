import { deliveryStore, trimDeliveryStoreIfNeeded } from './store.ts';
import type { DeliveryEntry, TelemetryRecord } from './types.ts';

let pausedLatch = true;
let stopRevision = 0;
let deliveryInFlight: Promise<unknown> | null = null;

export function transmissionPaused(): boolean {
  return pausedLatch;
}

export function setTransmissionPaused(paused: boolean): void {
  if (paused) stopRevision += 1;
  pausedLatch = paused;
}

export async function waitForDeliveryIdle(): Promise<void> {
  if (deliveryInFlight) {
    try {
      await deliveryInFlight;
    } catch {
      // Ignore in-flight errors while settling
    }
  }
}

export interface PushConfig {
  enabled: boolean;
  receiver_url: string;
  api_key: string;
  auth_header: string;
  connect_timeout: number;
  max_retries: number;
  errors: string[];
  configured: boolean;
}

function positiveFloat(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const val = Number(raw);
  if (!Number.isFinite(val) || val <= 0) {
    throw new Error(`${name} must be greater than zero`);
  }
  return val;
}

function boundedInt(name: string, fallback: number, maximum = 10): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const val = Number(raw);
  if (!Number.isInteger(val) || val < 0 || val > maximum) {
    throw new Error(`${name} must be between 0 and ${maximum}`);
  }
  return val;
}

export function getConfig(): PushConfig {
  const enabledValue = (process.env.TELEMETRY_PUSH_ENABLED ?? 'false').trim().toLowerCase();
  const errors: string[] = [];
  if (!['true', 'false', '1', '0', 'yes', 'no'].includes(enabledValue)) {
    errors.push('TELEMETRY_PUSH_ENABLED must be true or false');
  }
  const enabled = ['true', '1', 'yes'].includes(enabledValue);
  const receiverUrl = (process.env.TELEMETRY_RECEIVER_URL ?? '').trim();
  const apiKey = process.env.TELEMETRY_API_KEY ?? '';
  const authHeader = (process.env.TELEMETRY_AUTH_HEADER ?? '').trim();

  let connectTimeout = 3;
  try {
    connectTimeout = positiveFloat('TELEMETRY_CONNECT_TIMEOUT', 3);
  } catch {
    errors.push('TELEMETRY_CONNECT_TIMEOUT must be a positive number');
  }

  let maxRetries = 3;
  try {
    maxRetries = boundedInt('TELEMETRY_MAX_RETRIES', 3, 10);
  } catch {
    errors.push('TELEMETRY_MAX_RETRIES must be between 0 and 10');
  }

  if (enabled && !receiverUrl) {
    errors.push('Set TELEMETRY_RECEIVER_URL before enabling delivery');
  }
  if (receiverUrl && (receiverUrl.includes('<') || receiverUrl.includes('>'))) {
    errors.push('Replace the TELEMETRY_RECEIVER_URL placeholder with the confirmed receiver URL');
  }
  if (receiverUrl) {
    try {
      const parsed = new URL(receiverUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        errors.push('TELEMETRY_RECEIVER_URL must be an HTTP or HTTPS URL');
      }
    } catch {
      errors.push('TELEMETRY_RECEIVER_URL must be an HTTP or HTTPS URL');
    }
  }
  if (Boolean(apiKey) !== Boolean(authHeader)) {
    errors.push('Set both TELEMETRY_API_KEY and TELEMETRY_AUTH_HEADER, or leave both empty');
  }
  if (enabled && !apiKey && !authHeader) {
    errors.push('Set TELEMETRY_API_KEY and TELEMETRY_AUTH_HEADER before enabling delivery');
  }
  if (apiKey.startsWith('<') && apiKey.endsWith('>')) {
    errors.push('Replace the TELEMETRY_API_KEY placeholder before enabling delivery');
  }
  if (authHeader && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(authHeader)) {
    errors.push('TELEMETRY_AUTH_HEADER must be a valid header name');
  }
  if (apiKey && /[\r\n]/.test(apiKey)) {
    errors.push('TELEMETRY_API_KEY contains invalid header characters');
  }

  return {
    enabled,
    receiver_url: receiverUrl,
    api_key: apiKey,
    auth_header: authHeader,
    connect_timeout: connectTimeout,
    max_retries: maxRetries,
    errors,
    configured: Boolean(receiverUrl) && errors.length === 0,
  };
}

export function enqueueRecords(records: TelemetryRecord[]): number {
  const config = getConfig();
  if (!config.enabled || !records.length) return 0;
  const queuedAt = new Date().toISOString();
  let inserted = 0;
  for (const row of records) {
    const readingId = String(row.reading_id);
    const existing = deliveryStore.get(readingId);
    if (!existing) {
      deliveryStore.set(readingId, {
        reading_id: readingId,
        payload_json: JSON.stringify(row),
        status: 'PENDING',
        attempts: 0,
        next_attempt_at: queuedAt,
        created_at: queuedAt,
        last_attempt_at: null,
        last_success_at: null,
        last_error: null,
        duplicate_count: 0,
      });
      inserted += 1;
    } else {
      existing.duplicate_count += 1;
    }
  }
  trimDeliveryStoreIfNeeded();
  return inserted;
}

function deliveryBlocked(manualRevision: number | null): boolean {
  return (manualRevision !== null && manualRevision !== stopRevision) || (pausedLatch && manualRevision === null);
}

function recordFailure(
  entry: DeliveryEntry,
  error: string,
  attemptedAt: string,
  retryable: boolean,
  config: PushConfig
): void {
  const attempts = entry.attempts + 1;
  const canRetry = retryable && attempts <= config.max_retries;
  const delaySec = Math.min(60, 2 ** Math.min(attempts, 6));
  const nextAttempt = new Date(Date.now() + delaySec * 1000).toISOString();
  entry.status = canRetry ? 'PENDING' : 'FAILED';
  entry.attempts = attempts;
  entry.last_attempt_at = attemptedAt;
  entry.next_attempt_at = nextAttempt;
  entry.last_error = error;
}

async function runDeliverDueOnce(opts: {
  newestLimit?: number;
  oldestLimit?: number;
  readingIds?: string[];
  preferBatch?: boolean;
  manualRevision?: number | null;
}): Promise<number> {
  const config = getConfig();
  if (!config.enabled || !config.configured) return 0;

  const nowIso = new Date().toISOString();
  const rowsMap = new Map<string, DeliveryEntry>();

  if (opts.readingIds !== undefined) {
    const idSet = new Set(opts.readingIds.filter(Boolean).map(String));
    for (const id of idSet) {
      const entry = deliveryStore.get(id);
      if (entry && entry.status === 'PENDING' && entry.next_attempt_at <= nowIso) {
        rowsMap.set(id, entry);
      }
    }
  } else {
    const pending: DeliveryEntry[] = [];
    for (const entry of deliveryStore.values()) {
      if (entry.status === 'PENDING' && entry.next_attempt_at <= nowIso) {
        pending.push(entry);
      }
    }
    pending.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
    const oldestLimit = opts.oldestLimit ?? 40;
    const newestLimit = opts.newestLimit ?? 80;
    for (const entry of pending.slice(0, oldestLimit)) {
      rowsMap.set(entry.reading_id, entry);
    }
    for (const entry of pending.slice(-newestLimit).reverse()) {
      rowsMap.set(entry.reading_id, entry);
    }
  }

  const rows = Array.from(rowsMap.values());
  if (!rows.length) return 0;

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.api_key && config.auth_header) {
    headers[config.auth_header] = config.api_key;
  }

  const manualRevision = opts.manualRevision ?? null;

  const deliverRow = async (entry: DeliveryEntry) => {
    if (deliveryBlocked(manualRevision)) return;
    const attemptedAt = new Date().toISOString();
    try {
      const res = await fetch(config.receiver_url, {
        method: 'POST',
        headers,
        body: entry.payload_json,
        signal: AbortSignal.timeout(config.connect_timeout * 1000),
      });
      if (!res.ok) {
        const retryable = [408, 425, 429].includes(res.status) || res.status >= 500;
        recordFailure(entry, `Receiver returned HTTP ${res.status}`, attemptedAt, retryable, config);
        return;
      }
      entry.status = 'DELIVERED';
      entry.attempts += 1;
      entry.last_attempt_at = attemptedAt;
      entry.last_success_at = attemptedAt;
      entry.last_error = null;
    } catch (err) {
      const msg =
        err instanceof Error && err.name === 'TimeoutError'
          ? 'Receiver request timed out'
          : 'Could not connect to receiver';
      recordFailure(entry, msg, attemptedAt, true, config);
    }
  };

  if (opts.preferBatch) {
    for (let i = 0; i < rows.length; i += 100) {
      if (deliveryBlocked(manualRevision)) break;
      const chunk = rows.slice(i, i + 100);
      const batchUrl = config.receiver_url.replace(/\/+$/, '') + '/batch';
      const attemptedAt = new Date().toISOString();
      try {
        const res = await fetch(batchUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({ readings: chunk.map((r) => JSON.parse(r.payload_json)) }),
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) {
          if ([404, 405, 409, 422].includes(res.status)) {
            await Promise.all(chunk.map((row) => deliverRow(row)));
          } else {
            const retryable = [408, 425, 429].includes(res.status) || res.status >= 500;
            for (const row of chunk) {
              recordFailure(row, `Receiver returned HTTP ${res.status}`, attemptedAt, retryable, config);
            }
          }
          continue;
        }
        const json = (await res.json()) as { accepted_reading_ids?: string[] };
        const accepted = new Set(json.accepted_reading_ids || []);
        const expected = new Set(chunk.map((r) => r.reading_id));
        if (accepted.size !== expected.size || ![...expected].every((id) => accepted.has(id))) {
          for (const row of chunk) {
            recordFailure(row, 'Receiver did not acknowledge the complete batch', attemptedAt, true, config);
          }
          continue;
        }
        const stamp = new Date().toISOString();
        for (const row of chunk) {
          row.status = 'DELIVERED';
          row.attempts += 1;
          row.last_attempt_at = stamp;
          row.last_success_at = stamp;
          row.last_error = null;
        }
      } catch {
        for (const row of chunk) {
          recordFailure(row, 'Receiver network request failed', attemptedAt, true, config);
        }
      }
    }
  } else {
    const concurrency = 12;
    for (let i = 0; i < rows.length; i += concurrency) {
      await Promise.all(rows.slice(i, i + concurrency).map((row) => deliverRow(row)));
    }
  }

  return rows.length;
}

export async function deliverDueOnce(opts: {
  newestLimit?: number;
  oldestLimit?: number;
  readingIds?: string[];
  preferBatch?: boolean;
} = {}): Promise<number> {
  if (pausedLatch) return 0;
  await waitForDeliveryIdle();
  if (pausedLatch) return 0;
  const task = runDeliverDueOnce({ ...opts, manualRevision: null });
  deliveryInFlight = task;
  try {
    return await task;
  } finally {
    if (deliveryInFlight === task) deliveryInFlight = null;
  }
}

export async function deliverSelectedOnce(
  readingIds: string[],
  preferBatch = false
): Promise<number> {
  const ids = Array.from(new Set(readingIds.filter(Boolean).map(String)));
  if (!ids.length || ids.length > 256) {
    throw new Error('Manual delivery requires 1–256 explicit reading IDs');
  }
  const revision = stopRevision;
  await waitForDeliveryIdle();
  if (revision !== stopRevision) return 0;
  const task = runDeliverDueOnce({
    readingIds: ids,
    newestLimit: 0,
    oldestLimit: 0,
    manualRevision: revision,
    preferBatch,
  });
  deliveryInFlight = task;
  try {
    return await task;
  } finally {
    if (deliveryInFlight === task) deliveryInFlight = null;
  }
}

export function deliveryStates(readingIds: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawId of readingIds) {
    const id = String(rawId || '');
    if (!id) continue;
    const entry = deliveryStore.get(id);
    if (entry) result[id] = entry.status;
  }
  return result;
}

export function deliveryStatus() {
  const config = getConfig();
  const entries = Array.from(deliveryStore.values()).slice(-1000);
  const counts: Record<string, number> = { PENDING: 0, FAILED: 0, DELIVERED: 0 };
  let duplicates = 0;
  let retrying = 0;
  let lastAttempt: string | null = null;
  let lastSuccess: string | null = null;
  let latestError: { error: string; time: string } | null = null;

  for (const entry of entries) {
    counts[entry.status] = (counts[entry.status] || 0) + 1;
    duplicates += entry.duplicate_count;
    if (entry.status === 'PENDING' && entry.attempts > 0) retrying += 1;
    if (entry.last_attempt_at && (!lastAttempt || entry.last_attempt_at > lastAttempt)) {
      lastAttempt = entry.last_attempt_at;
    }
    if (entry.last_success_at && (!lastSuccess || entry.last_success_at > lastSuccess)) {
      lastSuccess = entry.last_success_at;
    }
    if (
      entry.last_error &&
      entry.last_attempt_at &&
      (!latestError || entry.last_attempt_at > latestError.time)
    ) {
      latestError = { error: entry.last_error, time: entry.last_attempt_at };
    }
  }

  const errorIsStale = Boolean(latestError && lastSuccess && latestError.time <= lastSuccess);
  return {
    enabled: config.enabled,
    configured: config.configured,
    ready: config.enabled && config.configured && !pausedLatch,
    paused: pausedLatch,
    configuration_errors: config.errors,
    last_attempt_at: lastAttempt,
    last_success_at: lastSuccess,
    counts_scope: entries.length === 1000 ? 'latest_1000_entries' : 'all_entries',
    sample_size: entries.length,
    pending: counts.PENDING,
    failed: counts.FAILED,
    delivered: counts.DELIVERED,
    queued: counts.PENDING,
    retrying,
    duplicates,
    latest_error: latestError && !errorIsStale ? latestError.error : null,
  };
}

export function startDeliveryWorker(): () => void {
  let stopped = false;
  let batchSupported = false;

  const loop = async () => {
    const config = getConfig();
    if (config.enabled && config.configured) {
      try {
        const headers: Record<string, string> = {};
        if (config.api_key && config.auth_header) {
          headers[config.auth_header] = config.api_key;
        }
        const res = await fetch(config.receiver_url.replace(/\/+$/, '') + '/capabilities', {
          headers,
          signal: AbortSignal.timeout(config.connect_timeout * 1000),
        });
        if (res.ok) {
          const data = (await res.json()) as { batch_version?: number };
          batchSupported = data.batch_version === 1;
        }
      } catch {
        batchSupported = false;
      }
    }

    while (!stopped) {
      try {
        if (!pausedLatch) {
          await deliverDueOnce({
            newestLimit: batchSupported ? 800 : 80,
            oldestLimit: 40,
            preferBatch: batchSupported,
          });
        }
      } catch {
        // Retain queue for retry
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  void loop();
  return () => {
    stopped = true;
  };
}
