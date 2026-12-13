import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  CUSTOM_PROFILE_PATH,
  MACHINES,
  ROOT_DIR,
  SENSORS,
  customProfiles,
} from './server/catalog.ts';
import { FAULTS, Simulator, createInitialState } from './server/engine.ts';
import {
  deliverDueOnce,
  deliveryStates,
  deliveryStatus,
  enqueueRecords,
  setTransmissionPaused,
  startDeliveryWorker,
  transmissionPaused,
  waitForDeliveryIdle,
} from './server/integration.ts';
import { registerManualScenarios } from './server/manualScenarios.ts';
import { saveAssumptions } from './server/operations.ts';
import {
  addEvent,
  initializeStore,
  machineTable,
  queryEvents,
  queryTelemetryHistory,
  restoreRuntimeCheckpoint,
  saveRecords,
  saveRuntimeCheckpoint,
} from './server/store.ts';
import type {
  MachineRecord,
  MachineStatus,
  NoiseLevel,
  OperationsAssumptions,
  ProductionMode,
  SpeedMode,
  TelemetryRecord,
} from './server/types.ts';

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const sim = new Simulator();
const dashboardSampleOwned = new Map<string, [boolean, boolean]>();
const fleetMachineIds = new Set<string>();
let samplingIntervalSeconds = 5.0;
const apiKey = process.env.SIMULATOR_API_KEY || '';

initializeStore();
restoreRuntimeCheckpoint(sim.states);
setTransmissionPaused(true);
for (const state of Object.values(sim.states)) {
  state.running = false;
  state.paused = false;
  state.sample_elapsed = 0;
}
fleetMachineIds.clear();

function requireMachine(machineId: string): MachineRecord {
  const m = MACHINES[machineId];
  if (!m) throw new HttpError(404, 'Machine not found');
  return m;
}

function controlStatus(machineId: string): MachineStatus {
  const state = sim.states[machineId];
  if (state.maintenance) return 'MAINTENANCE';
  if (state.paused) return 'IDLE';
  if (state.running) return 'RUNNING' as unknown as MachineStatus;
  return 'STOPPED';
}

function formatMachine(machineId: string) {
  const { kind: _kind, ...rest } = MACHINES[machineId];
  return {
    ...rest,
    status: controlStatus(machineId),
    simulation: sim.states[machineId],
  };
}

function persistFleetRound(records: TelemetryRecord[]): void {
  saveRecords(records);
  enqueueRecords(records);
  saveRuntimeCheckpoint(sim.states);
}

function validateMachineIds(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 40) {
    throw new HttpError(422, 'machine_ids must contain 1 to 40 items');
  }
  const ids = raw.map((x) => {
    if (typeof x !== 'string' || !x.trim()) throw new HttpError(422, 'Invalid machine_id');
    return x;
  });
  if (new Set(ids).size !== ids.length) {
    throw new HttpError(422, 'machine_ids must not contain duplicates');
  }
  for (const id of ids) requireMachine(id);
  return ids;
}

function toUtcIso(raw: string): string {
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) {
    throw new HttpError(422, 'Invalid timestamp');
  }
  return new Date(parsed).toISOString();
}

function telemetryHistory(
  machineId: string,
  limit: number,
  fromTimestamp: string | null,
  toTimestamp: string | null
) {
  requireMachine(machineId);
  const fromIso = fromTimestamp ? toUtcIso(fromTimestamp) : null;
  const toIso = toTimestamp ? toUtcIso(toTimestamp) : null;
  if (fromIso && toIso && fromIso > toIso) {
    throw new HttpError(422, 'from_timestamp must be earlier than or equal to to_timestamp');
  }
  return queryTelemetryHistory(machineId, limit, fromIso, toIso);
}

function dashboardSampleMachineIds(): string[] {
  const selected = new Map<string, string>();
  for (const [machineId, machine] of Object.entries(MACHINES)) {
    if (!selected.has(machine.plant)) {
      selected.set(machine.plant, machineId);
    }
  }
  return Array.from(selected.values());
}

const app = express();
app.use(express.json({ limit: '2mb' }));

const SCENARIO_BYPASS_POST_PATHS = new Set([
  '/api/v1/simulation/emergency-stop',
  '/api/v1/simulation/stop-all',
  '/api/v1/simulation/fleet/stop',
  '/api/v1/simulation/scenarios/stop',
  '/api/v1/telemetry/latest-selected',
]);

const PAUSED_BYPASS_POST_PATHS = new Set([
  '/api/v1/simulation/emergency-stop',
  '/api/v1/simulation/resume-delivery',
  '/api/v1/simulation/stop-all',
  '/api/v1/simulation/fleet/stop',
  '/api/v1/simulation/scenarios/send',
  '/api/v1/simulation/scenarios/stop',
  '/api/v1/telemetry/latest-selected',
]);

const manualScenarios = registerManualScenarios(app, sim, persistFleetRound, requireMachine);

app.use((req: Request, res: Response, next: NextFunction) => {
  if (
    req.method !== 'OPTIONS' &&
    apiKey &&
    req.path.startsWith('/api/') &&
    req.headers['x-api-key'] !== apiKey
  ) {
    res.status(401).json({ detail: 'Invalid or missing API key' });
    return;
  }
  if (req.method === 'POST' && manualScenarios.active && !SCENARIO_BYPASS_POST_PATHS.has(req.path)) {
    res.status(409).json({
      detail: 'A finite incident test is running. Stop it before changing continuous controls.',
    });
    return;
  }
  if (req.method === 'POST' && transmissionPaused() && !PAUSED_BYPASS_POST_PATHS.has(req.path)) {
    res.status(409).json({
      detail: 'All streams and delivery are stopped. Resume delivery first.',
    });
    return;
  }
  next();
});

app.get('/api/v1/health', (_req, res) => {
  const push = deliveryStatus();
  const externalConnected =
    push.ready && push.last_success_at && push.last_success_at >= (push.last_attempt_at || '');
  res.json({
    status: 'ok',
    database: 'CONNECTED',
    external_smart_factory: externalConnected ? 'CONNECTED' : 'NOT CONNECTED',
    telemetry_push: push,
  });
});

app.get('/api/v1/integration/status', (_req, res) => {
  res.json(deliveryStatus());
});

app.get('/api/v1/simulation/fleet', (_req, res) => {
  const selected = Array.from(fleetMachineIds).sort();
  res.json({
    machine_ids: selected,
    selected: selected.length,
    running: selected.filter((mid) => sim.states[mid].running && !sim.states[mid].paused).length,
    paused: selected.filter((mid) => sim.states[mid].paused).length,
    sampling_interval_seconds: samplingIntervalSeconds,
  });
});

app.post('/api/v1/simulation/sampling-interval', (req, res) => {
  const seconds = Number((req.body || {}).seconds);
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 60) {
    throw new HttpError(422, 'seconds must be between 1 and 60');
  }
  samplingIntervalSeconds = seconds;
  res.json({
    sampling_interval_seconds: samplingIntervalSeconds,
    note: 'Intervals below 5 seconds require load testing; a 1-second full-fleet round is not load-tested.',
  });
});

app.post('/api/v1/simulation/fleet/start', (req, res) => {
  const machineIds = validateMachineIds((req.body || {}).machine_ids);
  for (const machineId of machineIds) {
    if (sim.states[machineId].maintenance) {
      throw new HttpError(409, `Complete simulator maintenance for ${machineId} before starting`);
    }
  }
  const nextSet = new Set(machineIds);
  const outbound: TelemetryRecord[] = [];
  for (const previousId of fleetMachineIds) {
    if (!nextSet.has(previousId)) {
      const prev = sim.states[previousId];
      if (prev.running || prev.paused) {
        outbound.push(...sim.generate(previousId, 'STOPPED', 0));
        prev.running = false;
        prev.paused = false;
        addEvent(previousId, 'STOP', 'Removed from active fleet selection');
      }
    }
  }
  fleetMachineIds.clear();
  for (const id of machineIds) fleetMachineIds.add(id);

  for (const machineId of machineIds) {
    const state = sim.states[machineId];
    state.running = true;
    state.paused = false;
    state.sample_elapsed = 0;
    state.production_published = false;
    outbound.push(...sim.generate(machineId, null, 0));
    addEvent(machineId, 'START', 'Fleet simulation started');
  }
  if (outbound.length) enqueueRecords(outbound);
  res.json({
    machine_ids: Array.from(fleetMachineIds).sort(),
    selected: fleetMachineIds.size,
    running: fleetMachineIds.size,
    stored: outbound.length,
    sampling_interval_seconds: samplingIntervalSeconds,
    data_note: 'Simulated training telemetry; not measured production.',
  });
});

app.post('/api/v1/simulation/fleet/pause', (_req, res) => {
  const outbound: TelemetryRecord[] = [];
  let paused = 0;
  for (const machineId of fleetMachineIds) {
    const state = sim.states[machineId];
    if (state.running && !state.paused) {
      state.paused = true;
      outbound.push(...sim.generate(machineId, 'IDLE', 0));
      addEvent(machineId, 'PAUSE', 'Fleet simulation paused');
      paused += 1;
    }
  }
  if (outbound.length) enqueueRecords(outbound);
  res.json({
    paused,
    stored: outbound.length,
    machine_ids: Array.from(fleetMachineIds).sort(),
  });
});

app.post('/api/v1/simulation/fleet/resume', (_req, res) => {
  const outbound: TelemetryRecord[] = [];
  let resumed = 0;
  for (const machineId of fleetMachineIds) {
    const state = sim.states[machineId];
    if (state.paused && !state.maintenance) {
      state.paused = false;
      state.sample_elapsed = 0;
      outbound.push(...sim.generate(machineId, null, 0));
      addEvent(machineId, 'RESUME', 'Fleet simulation resumed');
      resumed += 1;
    }
  }
  if (outbound.length) enqueueRecords(outbound);
  res.json({
    resumed,
    stored: outbound.length,
    machine_ids: Array.from(fleetMachineIds).sort(),
  });
});

function handleStopFleet() {
  manualScenarios.stop();
  const active = Object.entries(sim.states)
    .filter(([, state]) => state.running || state.paused)
    .map(([mid]) => mid);
  for (const state of Object.values(sim.states)) {
    state.running = false;
    state.paused = false;
    state.sample_elapsed = 0;
  }
  fleetMachineIds.clear();
  dashboardSampleOwned.clear();
  const outbound: TelemetryRecord[] = [];
  for (const mid of active) {
    outbound.push(...sim.generate(mid, 'STOPPED', 0, { persist: false }));
  }
  if (outbound.length) {
    persistFleetRound(outbound);
  }
  for (const mid of active) {
    addEvent(mid, 'STOP', 'All machine streams stopped by Stop all');
  }
  return {
    status: 'STOPPED',
    stopped: active.length,
    stored: outbound.length,
    machine_ids: [],
    running: 0,
    note: 'All generation stopped. Already queued readings and final STOPPED snapshots still deliver.',
  };
}

app.post('/api/v1/simulation/stop-all', (_req, res) => {
  res.json(handleStopFleet());
});

app.post('/api/v1/simulation/fleet/stop', (_req, res) => {
  res.json(handleStopFleet());
});

app.post('/api/v1/simulation/emergency-stop', async (_req, res) => {
  manualScenarios.stop();
  setTransmissionPaused(true);
  const result = handleStopFleet();
  await waitForDeliveryIdle();
  res.json({
    ...result,
    delivery_paused: true,
    note: 'All streams stopped and MySQL delivery paused. Queued readings retained.',
  });
});

app.post('/api/v1/simulation/resume-delivery', (_req, res) => {
  setTransmissionPaused(false);
  res.json({
    delivery_paused: false,
    note: 'Delivery resumed. Use Start to run machines.',
  });
});

app.get('/api/v1/machines', (_req, res) => {
  res.json(Object.keys(MACHINES).map((mid) => formatMachine(mid)));
});

app.get('/api/v1/machines/:machine_id', (req, res) => {
  requireMachine(req.params.machine_id);
  res.json(formatMachine(req.params.machine_id));
});

app.get('/api/v1/machines/:machine_id/live', (req, res) => {
  const machineId = req.params.machine_id;
  requireMachine(machineId);
  const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 640;
  const limit = Number.isInteger(rawLimit) ? Math.max(32, Math.min(960, rawLimit)) : 640;
  const history = telemetryHistory(machineId, limit, null, null);
  const states = deliveryStates(history.map((r) => r.reading_id));
  const latest: Record<string, (typeof history)[number]> = {};
  const summary: Record<string, number> = {};

  for (const row of history) {
    const dState = states[row.reading_id] || 'NOT_QUEUED';
    row.delivery_status = dState;
    summary[dState] = (summary[dState] || 0) + 1;
    if (!(row.sensor_name in latest)) {
      latest[row.sensor_name] = row;
    }
  }

  res.json({
    machine: formatMachine(machineId),
    latest: Object.values(latest),
    history,
    delivery_summary: summary,
    delivery_paused: transmissionPaused(),
    sampling_interval_seconds: samplingIntervalSeconds,
    checked_at: new Date().toISOString(),
  });
});

app.post('/api/v1/telemetry', (req, res) => {
  const record = (req.body || {}) as Partial<TelemetryRecord>;
  if (!record.machine_id || !(record.machine_id in MACHINES)) {
    throw new HttpError(422, 'Unknown machine_id');
  }
  if (!record.reading_id || !record.timestamp) {
    throw new HttpError(422, 'Missing required telemetry fields');
  }
  const machine = MACHINES[record.machine_id];
  const row: TelemetryRecord = {
    ...(record as TelemetryRecord),
    timestamp: toUtcIso(String(record.timestamp)),
    machine_type: machine.machine_type,
    department: machine.department,
    production_line: machine.production_line,
  };
  saveRecords([row]);
  enqueueRecords([row]);
  res.json({ stored: 1, reading_id: record.reading_id });
});

app.get('/api/v1/telemetry/latest/:machine_id', (req, res) => {
  const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 100;
  const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(1000, rawLimit)) : 100;
  const fromTs = typeof req.query.from_timestamp === 'string' ? req.query.from_timestamp : null;
  const toTs = typeof req.query.to_timestamp === 'string' ? req.query.to_timestamp : null;
  res.json(telemetryHistory(req.params.machine_id, limit, fromTs, toTs));
});

app.post('/api/v1/telemetry/latest-selected', (req, res) => {
  const machineIds = validateMachineIds((req.body || {}).machine_ids);
  const result = machineIds.map((machineId) => {
    const rows = telemetryHistory(machineId, 500, null, null);
    const latestBySensor: Record<string, (typeof rows)[number]> = {};
    for (const row of rows) {
      if (!(row.sensor_name in latestBySensor)) {
        latestBySensor[row.sensor_name] = row;
      }
    }
    const machine = MACHINES[machineId];
    return {
      machine_id: machineId,
      machine_code: machine.machine_code,
      display_name: machine.display_name,
      machine_type: machine.machine_type,
      plant: machine.plant,
      production_line: machine.production_line,
      status: controlStatus(machineId),
      readings: Object.values(latestBySensor),
    };
  });
  res.json({ machines: result });
});

app.get('/api/v1/telemetry/history/:machine_id', (req, res) => {
  const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 1000;
  const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(10000, rawLimit)) : 1000;
  const fromTs = typeof req.query.from_timestamp === 'string' ? req.query.from_timestamp : null;
  const toTs = typeof req.query.to_timestamp === 'string' ? req.query.to_timestamp : null;
  res.json(telemetryHistory(req.params.machine_id, limit, fromTs, toTs));
});

app.post('/api/v1/simulation/send-selected-snapshots', async (req, res) => {
  const machineIds = validateMachineIds((req.body || {}).machine_ids);
  const machineResults: { machine_id: string; stored: number; skipped: string | null }[] = [];
  const outbound: TelemetryRecord[] = [];

  for (const machineId of machineIds) {
    const state = sim.states[machineId];
    if (state.maintenance) {
      machineResults.push({ machine_id: machineId, stored: 0, skipped: 'Simulator maintenance mode' });
      continue;
    }
    const wasRunning = state.running;
    const wasPaused = state.paused;
    state.running = true;
    state.paused = false;
    let records: TelemetryRecord[] = [];
    try {
      records = sim.generate(machineId, null, 0.5, { persist: false });
    } finally {
      const shutdown = !state.running;
      state.running = shutdown ? false : wasRunning;
      state.paused = shutdown ? false : wasPaused;
    }
    outbound.push(...records);
    machineResults.push({ machine_id: machineId, stored: records.length, skipped: null });
  }

  if (outbound.length) {
    persistFleetRound(outbound);
  }
  const queued = outbound.length;
  const readingIds = outbound.map((r) => String(r.reading_id));
  const attempted = readingIds.length
    ? await deliverDueOnce({ readingIds, newestLimit: 0, oldestLimit: 0 })
    : 0;
  const states = deliveryStates(readingIds);
  const stateValues = Object.values(states);
  const counts = {
    DELIVERED: stateValues.filter((s) => s === 'DELIVERED').length,
    PENDING: stateValues.filter((s) => s === 'PENDING').length,
    FAILED: stateValues.filter((s) => s === 'FAILED').length,
  };

  let deliveryState = 'LOCAL_ONLY';
  if (readingIds.length && counts.DELIVERED === readingIds.length) deliveryState = 'DELIVERED';
  else if (counts.FAILED && !counts.DELIVERED) deliveryState = 'FAILED';
  else if (counts.PENDING && !counts.DELIVERED) deliveryState = 'QUEUED';
  else if (counts.DELIVERED) deliveryState = 'PARTIAL';

  res.json({
    machine_count: machineIds.length,
    stored: outbound.length,
    queued,
    delivery: {
      state: deliveryState,
      attempted,
      delivered: counts.DELIVERED,
      pending: counts.PENDING,
      failed: counts.FAILED,
    },
    machines: machineResults,
  });
});

app.post('/api/v1/simulation/start', (req, res) => {
  const body = (req.body || {}) as { machine_id?: string; seed?: number | null };
  const machineId = String(body.machine_id || '');
  requireMachine(machineId);
  const state = sim.states[machineId];
  if (state.maintenance) {
    throw new HttpError(409, 'Complete simulator maintenance before starting production');
  }
  const seed = body.seed !== undefined && body.seed !== null ? Number(body.seed) : null;
  if (seed !== null) {
    if (!Number.isInteger(seed) || seed < 0 || seed > 4294967295) {
      throw new HttpError(422, 'Seed must be an integer from 0 to 4294967295');
    }
    if (state.running) {
      throw new HttpError(409, 'Stop and reset this machine before starting a seeded training run');
    }
    sim.setSeed(machineId, seed);
  }
  state.running = true;
  state.paused = false;
  state.production_published = false;
  const records = sim.generate(machineId, null, 0);
  if (records.length) enqueueRecords(records);
  addEvent(machineId, 'START', 'Simulation started');
  res.json({ status: 'RUNNING', stored: records.length, seed });
});

app.post('/api/v1/simulation/start-dashboard-sample', (_req, res) => {
  const machineIds = dashboardSampleMachineIds();
  const started: string[] = [];
  const skipped: string[] = [];
  const outbound: TelemetryRecord[] = [];

  for (const machineId of machineIds) {
    const state = sim.states[machineId];
    const priorState: [boolean, boolean] = [state.running, state.paused];
    if (state.maintenance) {
      skipped.push(machineId);
      continue;
    }
    if (!state.running || state.paused) {
      state.running = true;
      state.paused = false;
      dashboardSampleOwned.set(machineId, priorState);
      started.push(machineId);
      addEvent(machineId, 'START', 'Dashboard sample started for plant comparison');
    }
    state.production_published = false;
    outbound.push(...sim.generate(machineId, null, 0));
  }
  if (outbound.length) enqueueRecords(outbound);
  res.json({
    status: 'RUNNING',
    machine_ids: machineIds,
    started_machine_ids: started,
    skipped_maintenance_machine_ids: skipped,
    started: started.length,
    active: machineIds.filter((mid) => sim.states[mid].running && !sim.states[mid].paused).length,
    plants: machineIds.map((mid) => MACHINES[mid].plant),
    stored: outbound.length,
    data_note: 'Simulator training data; not measured factory production.',
  });
});

app.post('/api/v1/simulation/stop-dashboard-sample', (_req, res) => {
  const machineIds = dashboardSampleMachineIds();
  const outbound: TelemetryRecord[] = [];
  let stopped = 0;

  for (const machineId of machineIds) {
    const state = sim.states[machineId];
    const priorState = dashboardSampleOwned.get(machineId);
    if (priorState && state.running) {
      const [wasRunning, wasPaused] = priorState;
      if (wasRunning) {
        state.running = wasRunning;
        state.paused = wasPaused;
      } else {
        const records = sim.generate(machineId, 'STOPPED');
        outbound.push(...records);
        state.running = false;
        state.paused = false;
        addEvent(machineId, 'STOP', 'Dashboard sample stopped; final STOPPED snapshot stored');
      }
      stopped += 1;
    }
    dashboardSampleOwned.delete(machineId);
  }
  if (outbound.length) enqueueRecords(outbound);
  res.json({ status: 'STOPPED', machine_ids: machineIds, stopped, stored: outbound.length });
});

app.post('/api/v1/simulation/send', (req, res) => {
  const machineId = String((req.body || {}).machine_id || '');
  requireMachine(machineId);
  const state = sim.states[machineId];
  if (state.maintenance) {
    throw new HttpError(409, 'Cannot send production telemetry while simulator maintenance is active');
  }
  const wasRunning = state.running;
  const wasPaused = state.paused;
  state.running = true;
  state.paused = false;
  let records: TelemetryRecord[] = [];
  try {
    records = sim.generate(machineId, null, 0);
  } finally {
    const shutdown = !state.running;
    state.running = shutdown ? false : wasRunning;
    state.paused = shutdown ? false : wasPaused;
  }
  enqueueRecords(records);
  res.json({ stored: records.length, records });
});

app.post('/api/v1/simulation/stop', (req, res) => {
  const machineId = String((req.body || {}).machine_id || '');
  requireMachine(machineId);
  dashboardSampleOwned.delete(machineId);
  const state = sim.states[machineId];
  state.maintenance = false;
  const records = sim.generate(machineId, 'STOPPED', 0);
  state.running = false;
  state.paused = false;
  enqueueRecords(records);
  addEvent(machineId, 'STOP', 'Simulation stopped; final STOPPED snapshot stored');
  res.json({ status: 'STOPPED', stored: records.length });
});

app.post('/api/v1/simulation/pause', (req, res) => {
  const machineId = String((req.body || {}).machine_id || '');
  requireMachine(machineId);
  const state = sim.states[machineId];
  if (!state.running && !state.paused) {
    throw new HttpError(409, 'Start this machine before pausing or resuming it');
  }
  let records: TelemetryRecord[];
  let action: string;
  let detail: string;
  if (state.paused) {
    state.paused = false;
    records = sim.generate(machineId, null, 0);
    action = 'RESUME';
    detail = 'Simulation resumed; current machine condition snapshot stored';
  } else {
    state.paused = true;
    records = sim.generate(machineId, 'IDLE', 0);
    action = 'PAUSE';
    detail = 'Simulation paused; IDLE snapshot stored';
  }
  enqueueRecords(records);
  addEvent(machineId, action, detail);
  const status = !state.running ? 'STOPPED' : state.paused ? 'PAUSED' : 'RUNNING';
  res.json({ status, stored: records.length });
});

app.post('/api/v1/simulation/production-mode', (req, res) => {
  const body = (req.body || {}) as { machine_id?: string; mode?: ProductionMode };
  const machineId = String(body.machine_id || '');
  requireMachine(machineId);
  const state = sim.states[machineId];
  if (state.maintenance) {
    throw new HttpError(409, 'Complete simulator maintenance before changing production mode');
  }
  if (!body.mode || !['nominal', 'reduced_performance', 'production_defects'].includes(body.mode)) {
    throw new HttpError(422, 'Unknown production training mode');
  }
  sim.setProductionMode(machineId, body.mode);
  const records =
    state.running && !state.paused ? sim.generate(machineId, null, 0) : [];
  if (records.length) enqueueRecords(records);
  res.json({
    status: body.mode,
    stored: records.length,
    data_note: 'Modeled Simulator training data; not measured factory production.',
  });
});

app.post('/api/v1/simulation/maintenance', (req, res) => {
  const body = (req.body || {}) as { machine_id?: string; enabled?: boolean };
  const machineId = String(body.machine_id || '');
  requireMachine(machineId);
  const enabled = Boolean(body.enabled);
  sim.setMaintenance(machineId, enabled);
  const status: MachineStatus = enabled ? 'MAINTENANCE' : 'IDLE';
  const records = sim.generate(machineId, status, 0);
  enqueueRecords(records);
  res.json({
    status,
    stored: records.length,
    data_note: 'Simulator training state only; no FactoryPulse work order is changed.',
  });
});

app.post('/api/v1/simulation/fault', (req, res) => {
  const body = (req.body || {}) as { machine_id?: string; fault_type?: string };
  const machineId = String(body.machine_id || '');
  requireMachine(machineId);
  if (sim.states[machineId].maintenance) {
    throw new HttpError(409, 'Complete simulator maintenance before starting a fault scenario');
  }
  const faultType = String(body.fault_type || '');
  if (!(FAULTS as readonly string[]).includes(faultType)) {
    throw new HttpError(422, 'Unknown fault type');
  }
  sim.setFault(machineId, faultType);
  res.json({ fault: faultType, status: 'started' });
});

app.post('/api/v1/simulation/noise', (req, res) => {
  const body = (req.body || {}) as { machine_id?: string; level?: NoiseLevel };
  const machineId = String(body.machine_id || '');
  requireMachine(machineId);
  if (!body.level || !['OFF', 'LOW', 'MEDIUM', 'HIGH'].includes(body.level)) {
    throw new HttpError(422, 'Invalid noise level');
  }
  sim.states[machineId].noise = body.level;
  addEvent(machineId, 'NOISE', body.level);
  res.json({ noise: body.level });
});

app.post('/api/v1/simulation/speed', (req, res) => {
  const body = (req.body || {}) as { machine_id?: string; speed?: SpeedMode };
  const machineId = String(body.machine_id || '');
  requireMachine(machineId);
  if (!body.speed || !['real_time', '2x', '5x', '10x'].includes(body.speed)) {
    throw new HttpError(422, 'Invalid simulation speed');
  }
  sim.states[machineId].speed = body.speed;
  addEvent(machineId, 'SPEED', body.speed);
  res.json({ speed: body.speed });
});

app.post('/api/v1/simulation/reset', (req, res) => {
  const machineId = String((req.body || {}).machine_id || '');
  requireMachine(machineId);
  const state = sim.states[machineId];
  state.running = false;
  state.paused = false;
  dashboardSampleOwned.delete(machineId);
  sim.clearSeed(machineId);
  state.fault = null;
  state.tick = 0;
  state.noise = 'OFF';
  state.maintenance = false;
  state.production_mode = 'nominal';
  state.speed = 'real_time';
  state.elapsed = 0;
  state.good_parts = 0;
  state.scrap_parts = 0;
  state.production_elapsed = 0;
  state.cycle_remaining = 360;
  state.last_cycle_time = null;
  state.production_published = false;
  const sensorGroup = SENSORS[MACHINES[machineId].kind];
  state.values = Object.fromEntries(
    Object.entries(sensorGroup).map(([s, spec]) => [s, (spec.min + spec.max) / 2])
  );
  const records = sim.generate(machineId, 'STOPPED', 0);
  enqueueRecords(records);
  addEvent(machineId, 'RESET', 'Machine reset; zeroed production snapshot stored as STOPPED');
  res.json({ status: 'RESET', stored: records.length });
});

app.get('/api/v1/simulation/events', (req, res) => {
  const machineId = typeof req.query.machine_id === 'string' && req.query.machine_id ? req.query.machine_id : null;
  if (machineId) requireMachine(machineId);
  const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 100;
  const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(1000, rawLimit)) : 100;
  res.json(queryEvents(machineId, limit));
});

app.get('/api/v1/simulation/operations-assumptions', (_req, res) => {
  res.json(sim.operations_assumptions);
});

app.post('/api/v1/simulation/operations-assumptions', (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  const allowedKeys = new Set([
    'motor_efficiency',
    'standby_kw',
    'scrap_inr_per_part',
    'downtime_inr_per_hour',
  ]);
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) throw new HttpError(422, `Unexpected field: ${key}`);
  }
  const nextValues: OperationsAssumptions = {
    motor_efficiency: Number(body.motor_efficiency ?? 0.9),
    standby_kw: Number(body.standby_kw ?? 1.2),
    scrap_inr_per_part: Number(body.scrap_inr_per_part ?? 0),
    downtime_inr_per_hour: Number(body.downtime_inr_per_hour ?? 0),
  };
  if (
    !Object.values(nextValues).every((v) => Number.isFinite(v)) ||
    nextValues.motor_efficiency < 0.1 ||
    nextValues.motor_efficiency > 1 ||
    nextValues.standby_kw < 0 ||
    nextValues.standby_kw > 1000 ||
    nextValues.scrap_inr_per_part < 0 ||
    nextValues.scrap_inr_per_part > 1000000 ||
    nextValues.downtime_inr_per_hour < 0 ||
    nextValues.downtime_inr_per_hour > 100000000
  ) {
    throw new HttpError(422, 'Invalid operations assumptions values');
  }
  sim.operations_assumptions = saveAssumptions(nextValues);
  res.json(sim.operations_assumptions);
});

app.post('/api/v1/simulation/operations-window/reset', (_req, res) => {
  for (const state of Object.values(sim.states)) {
    delete state.operations_model;
  }
  saveRuntimeCheckpoint(sim.states);
  res.json({
    reset_machines: Object.keys(sim.states).length,
    production_counters_preserved: true,
  });
});

app.post('/api/v1/onboarding/register', (req, res) => {
  if (!apiKey) {
    throw new HttpError(503, 'Configure Simulator API authentication before onboarding');
  }
  const payload = (req.body || {}) as {
    identity?: Record<string, unknown>;
    template_machine_id?: string;
  };
  const identity = payload.identity || {};
  const mid = typeof identity.machineId === 'string' ? identity.machineId : '';
  if (!/^MCH-[0-9A-Za-z_-]{3,16}$/.test(mid)) {
    throw new HttpError(422, 'Invalid machine identity');
  }
  const template = payload.template_machine_id ? MACHINES[payload.template_machine_id] : undefined;
  if (!template) {
    throw new HttpError(422, 'Choose an existing machine as sensor template');
  }
  const required = ['machineCode', 'displayName', 'machineType', 'shopFloor', 'productionLine', 'plant'];
  if (
    required.some(
      (k) =>
        typeof identity[k] !== 'string' ||
        !(identity[k] as string).trim() ||
        (identity[k] as string).length > 255
    )
  ) {
    throw new HttpError(422, 'Incomplete machine metadata');
  }
  if (mid in MACHINES) {
    if (MACHINES[mid].machine_code !== identity.machineCode) {
      throw new HttpError(409, 'Machine ID already has another code');
    }
    res.json({
      registered: true,
      machine_id: mid,
      already_registered: true,
      started: Boolean(sim.states[mid].running),
    });
    return;
  }

  const saved = customProfiles();
  if (Object.keys(saved).length >= 100) {
    throw new HttpError(409, 'Additional machine limit reached');
  }
  const machine: MachineRecord = {
    ...template,
    machine_id: mid,
    machine_code: identity.machineCode as string,
    display_name: identity.displayName as string,
    telemetry_key: identity.machineCode as string,
    machine_type: identity.machineType as string,
    department: identity.shopFloor as string,
    production_line: identity.productionLine as string,
    location: identity.shopFloor as string,
    shop_floor: identity.shopFloor as string,
    plant: identity.plant as string,
    status: 'STOPPED',
  };

  saved[mid] = machine;
  try {
    fs.mkdirSync(path.dirname(CUSTOM_PROFILE_PATH), { recursive: true });
    const temp = `${CUSTOM_PROFILE_PATH}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(saved, null, 2), 'utf-8');
    fs.renameSync(temp, CUSTOM_PROFILE_PATH);
  } catch {
    // Non-fatal in ephemeral containers
  }

  MACHINES[mid] = machine;
  sim.states[mid] = createInitialState(mid, machine.kind);
  machineTable.set(mid, {
    machine_id: mid,
    machine_type: machine.machine_type,
    department: machine.department,
    production_line: machine.production_line,
    location: machine.location,
    status: 'STOPPED',
  });

  res.json({
    registered: true,
    machine_id: mid,
    already_registered: false,
    started: false,
  });
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ detail: err.message });
    return;
  }
  res.status(500).json({ detail: 'Internal simulator error' });
});

// Background continuous simulation loop matching backend/app/main.py
const SPEED_FACTORS: Record<SpeedMode, number> = {
  real_time: 1,
  '2x': 2,
  '5x': 5,
  '10x': 10,
};

let previousLoopTime = Date.now() / 1000;
setInterval(() => {
  const current = Date.now() / 1000;
  const elapsed = Math.min(current - previousLoopTime, 0.5);
  previousLoopTime = current;
  if (transmissionPaused()) return;

  const outbound: TelemetryRecord[] = [];
  for (const [mid, state] of Object.entries(sim.states)) {
    if (state.running || fleetMachineIds.has(mid)) {
      const speedFactor = fleetMachineIds.has(mid) ? 1 : SPEED_FACTORS[state.speed];
      state.sample_elapsed += elapsed * speedFactor;
      if (state.sample_elapsed >= samplingIntervalSeconds) {
        const sampledElapsed = state.sample_elapsed;
        state.sample_elapsed %= samplingIntervalSeconds;
        try {
          const forced: MachineStatus | null = state.maintenance
            ? 'MAINTENANCE'
            : state.paused
              ? 'IDLE'
              : !state.running
                ? 'STOPPED'
                : null;
          const records = sim.generate(mid, forced, sampledElapsed, { persist: false });
          if (records.length) outbound.push(...records);
        } catch {
          // Isolate per-machine loop errors
        }
      }
    }
  }
  if (outbound.length) {
    persistFleetRound(outbound);
  }
}, 20);

startDeliveryWorker();

async function startServer() {
  const port = 3000;
  const host = '0.0.0.0';
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      configFile: path.resolve(ROOT_DIR, 'frontend/vite.config.js'),
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(ROOT_DIR, 'frontend/dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(port, host, () => {
    console.log(`AI Simulator listening on http://${host}:${port}`);
  });
}

void startServer();
