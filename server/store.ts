import { MACHINES } from './catalog.ts';
import type { DeliveryEntry, MachineState, TelemetryRecord } from './types.ts';

const MAX_TELEMETRY_ROWS = 40000;
const MAX_EVENTS = 5000;
const MAX_DELIVERY_ROWS = 10000;

export interface StoredTelemetryRecord extends TelemetryRecord {
  id: number;
  created_at: string;
}

export interface StoredSimulationEvent {
  event: string;
  details: string;
  timestamp: string;
  machine_id: string;
  display_name?: string | null;
}

let nextTelemetryId = 1;
const telemetryRows: StoredTelemetryRecord[] = [];
const simulationEvents: { event_type: string; details: string; timestamp: string; machine_id: string }[] = [];
const faultEvents: { fault_mode: string; details: string; timestamp: string; machine_id: string }[] = [];
export const deliveryStore = new Map<string, DeliveryEntry>();
const runtimeCheckpoints = new Map<string, Record<string, unknown>>();
export const machineTable = new Map<string, Record<string, string>>();

const CHECKPOINT_FIELDS = [
  'good_parts',
  'scrap_parts',
  'production_elapsed',
  'cycle_remaining',
  'last_cycle_time',
  'production_mode',
  'values',
  'scenario_seed',
  'operations_model',
] as const;

export function initializeStore(): void {
  for (const m of Object.values(MACHINES)) {
    machineTable.set(m.machine_id, {
      machine_id: m.machine_id,
      machine_type: m.machine_type,
      department: m.department,
      production_line: m.production_line,
      location: m.location,
      status: m.status,
    });
  }
}

export function saveRecords(records: TelemetryRecord[]): void {
  if (!records.length) return;
  const createdAt = new Date().toISOString();
  for (const r of records) {
    telemetryRows.push({
      ...r,
      id: nextTelemetryId++,
      created_at: createdAt,
    });
  }
  if (telemetryRows.length > MAX_TELEMETRY_ROWS) {
    telemetryRows.splice(0, telemetryRows.length - MAX_TELEMETRY_ROWS);
  }
}

export function addEvent(machineId: string, eventType: string, details: string, isFault = false): void {
  const timestamp = new Date().toISOString();
  if (isFault) {
    faultEvents.push({ machine_id: machineId, fault_mode: eventType, details, timestamp });
    if (faultEvents.length > MAX_EVENTS) {
      faultEvents.splice(0, faultEvents.length - MAX_EVENTS);
    }
  } else {
    simulationEvents.push({ machine_id: machineId, event_type: eventType, details, timestamp });
    if (simulationEvents.length > MAX_EVENTS) {
      simulationEvents.splice(0, simulationEvents.length - MAX_EVENTS);
    }
  }
}

export function withDisplayName<T extends { machine_id?: string }>(row: T): T & { display_name: string | null } {
  const machine = row.machine_id ? MACHINES[row.machine_id] : undefined;
  return {
    ...row,
    display_name: machine ? machine.display_name : null,
  };
}

export function queryTelemetryHistory(
  machineId: string,
  limit: number,
  fromIso: string | null,
  toIso: string | null
): (StoredTelemetryRecord & { display_name: string | null })[] {
  const matches: StoredTelemetryRecord[] = [];
  for (let i = telemetryRows.length - 1; i >= 0; i--) {
    const row = telemetryRows[i];
    if (row.machine_id !== machineId) continue;
    if (fromIso && row.timestamp < fromIso) continue;
    if (toIso && row.timestamp > toIso) continue;
    matches.push(row);
  }
  matches.sort((a, b) => {
    if (a.timestamp === b.timestamp) return b.id - a.id;
    return a.timestamp < b.timestamp ? 1 : -1;
  });
  return matches.slice(0, limit).map((r) => withDisplayName(r));
}

export function queryEvents(machineId: string | null, limit: number): StoredSimulationEvent[] {
  const combined: StoredSimulationEvent[] = [];
  for (const e of simulationEvents) {
    if (machineId && e.machine_id !== machineId) continue;
    combined.push(
      withDisplayName({
        event: e.event_type,
        details: e.details,
        timestamp: e.timestamp,
        machine_id: e.machine_id,
      })
    );
  }
  for (const e of faultEvents) {
    if (machineId && e.machine_id !== machineId) continue;
    combined.push(
      withDisplayName({
        event: `FAULT: ${e.fault_mode}`,
        details: e.details,
        timestamp: e.timestamp,
        machine_id: e.machine_id,
      })
    );
  }
  combined.sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));
  return combined.slice(0, limit);
}

export function saveRuntimeCheckpoint(states: Record<string, MachineState>): void {
  for (const [mid, state] of Object.entries(states)) {
    const saved: Record<string, unknown> = {};
    for (const key of CHECKPOINT_FIELDS) {
      if (state[key] !== undefined) {
        saved[key] = structuredClone(state[key]);
      }
    }
    runtimeCheckpoints.set(mid, saved);
  }
}

export function restoreRuntimeCheckpoint(states: Record<string, MachineState>): void {
  for (const [mid, saved] of runtimeCheckpoints.entries()) {
    const state = states[mid];
    if (!state) continue;
    for (const key of CHECKPOINT_FIELDS) {
      if (!(key in saved)) continue;
      if (key === 'values' && typeof saved.values === 'object' && saved.values !== null) {
        for (const [sensorName, val] of Object.entries(saved.values as Record<string, number>)) {
          if (sensorName in state.values) {
            state.values[sensorName] = val;
          }
        }
      } else {
        (state as unknown as Record<string, unknown>)[key] = structuredClone(saved[key]);
      }
    }
  }
}

export function trimDeliveryStoreIfNeeded(): void {
  if (deliveryStore.size <= MAX_DELIVERY_ROWS) return;
  const toDelete = deliveryStore.size - MAX_DELIVERY_ROWS;
  let removed = 0;
  for (const [key, entry] of deliveryStore.entries()) {
    if (entry.status !== 'PENDING') {
      deliveryStore.delete(key);
      removed++;
      if (removed >= toDelete) break;
    }
  }
}
