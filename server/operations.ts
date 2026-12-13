import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from './catalog.ts';
import type {
  MachineRecord,
  MachineState,
  MachineStatus,
  OperationsAssumptions,
  TelemetryRecord,
} from './types.ts';

export const OPERATIONS_CONFIG_PATH = path.resolve(ROOT_DIR, 'data', 'operations-assumptions.json');

export const DEFAULTS: OperationsAssumptions = {
  motor_efficiency: 0.9,
  standby_kw: 1.2,
  scrap_inr_per_part: 0,
  downtime_inr_per_hour: 0,
};

export const UNITS: Record<string, string> = {
  'Model Planned Time': 's',
  'Model Run Time': 's',
  'Model Down Time': 's',
  'Model Ideal Time': 's',
  'Model Window Good': 'parts',
  'Model Window Scrap': 'parts',
  'Model Electrical Power': 'kW',
  'Model Electrical Energy': 'kWh',
  'Model Scrap Cost': 'INR',
  'Model Downtime Loss': 'INR',
  'Model Motor Efficiency': '%',
  'Model Scrap Unit Cost': 'INR/part',
  'Model Downtime Hour Cost': 'INR/h',
};

let inMemoryAssumptions: OperationsAssumptions | null = null;

function isValidAssumptions(values: OperationsAssumptions): boolean {
  return (
    Object.values(values).every((v) => typeof v === 'number' && Number.isFinite(v)) &&
    values.motor_efficiency >= 0.1 &&
    values.motor_efficiency <= 1 &&
    values.standby_kw >= 0 &&
    values.standby_kw <= 1000 &&
    values.scrap_inr_per_part >= 0 &&
    values.scrap_inr_per_part <= 1000000 &&
    values.downtime_inr_per_hour >= 0 &&
    values.downtime_inr_per_hour <= 100000000
  );
}

export function assumptions(): OperationsAssumptions {
  if (inMemoryAssumptions) return { ...inMemoryAssumptions };
  try {
    const raw = fs.readFileSync(OPERATIONS_CONFIG_PATH, 'utf-8');
    const data = JSON.parse(raw) as Record<string, unknown>;
    const values: OperationsAssumptions = {
      motor_efficiency: Number(data.motor_efficiency ?? DEFAULTS.motor_efficiency),
      standby_kw: Number(data.standby_kw ?? DEFAULTS.standby_kw),
      scrap_inr_per_part: Number(data.scrap_inr_per_part ?? DEFAULTS.scrap_inr_per_part),
      downtime_inr_per_hour: Number(data.downtime_inr_per_hour ?? DEFAULTS.downtime_inr_per_hour),
    };
    if (!isValidAssumptions(values)) return { ...DEFAULTS };
    inMemoryAssumptions = values;
    return { ...values };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveAssumptions(nextValues: OperationsAssumptions): OperationsAssumptions {
  inMemoryAssumptions = { ...nextValues };
  try {
    fs.mkdirSync(path.dirname(OPERATIONS_CONFIG_PATH), { recursive: true });
    const temp = `${OPERATIONS_CONFIG_PATH}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(nextValues), 'utf-8');
    fs.renameSync(temp, OPERATIONS_CONFIG_PATH);
  } catch {
    // Ephemeral environments may disallow or reset disk writes; in-memory state stays authoritative.
  }
  return { ...nextValues };
}

function makeReadingId(): string {
  return 'READ-' + crypto.randomUUID().replace(/-/g, '').toUpperCase();
}

export function advance(
  state: MachineState,
  records: TelemetryRecord[],
  elapsed: number,
  status: MachineStatus,
  machine: MachineRecord,
  config: OperationsAssumptions
): TelemetryRecord[] {
  if (!state.operations_model) {
    state.operations_model = {
      planned: 0,
      run: 0,
      ideal: 0,
      energy: 0,
      energy_seconds: 0,
      scrap_cost: 0,
      loss: 0,
      last_good: state.good_parts,
      last_scrap: state.scrap_parts,
      good: 0,
      scrap: 0,
    };
  }
  const m = state.operations_model;
  const dt = Math.max(0, Number(elapsed) || 0);
  const running =
    (status === 'NORMAL' || status === 'WARNING' || status === 'CRITICAL') &&
    state.running &&
    !state.paused &&
    !state.maintenance;

  m.planned += dt;
  if (running) {
    m.run += dt;
    let cycle = state.last_cycle_time || 360;
    if (state.production_mode === 'reduced_performance' && cycle <= 360) {
      cycle = 468;
    }
    m.ideal += dt * Math.min(1, 360 / cycle);
  }

  const dg = Math.max(0, state.good_parts - m.last_good);
  const ds = Math.max(0, state.scrap_parts - m.last_scrap);
  m.good += dg;
  m.scrap += ds;
  m.last_good = state.good_parts;
  m.last_scrap = state.scrap_parts;
  m.scrap_cost += ds * config.scrap_inr_per_part;
  m.loss += ((running ? 0 : dt) * config.downtime_inr_per_hour) / 3600;

  const shaft = records.find((r) => r.sensor_name === 'Motor Power');
  let power: number | null = null;
  if (!running) {
    power = config.standby_kw;
  } else if (
    shaft &&
    shaft.data_quality === 'GOOD' &&
    typeof shaft.sensor_value === 'number' &&
    Number.isFinite(shaft.sensor_value) &&
    shaft.sensor_value >= 0
  ) {
    power = shaft.sensor_value / config.motor_efficiency;
  }

  if (power !== null) {
    m.energy += (power * dt) / 3600;
    m.energy_seconds += dt;
  }

  const complete = Math.abs(m.planned - m.energy_seconds) < 0.001;
  const values: (number | null)[] = [
    m.planned,
    m.run,
    m.planned - m.run,
    m.ideal,
    m.good,
    m.scrap,
    power,
    complete ? m.energy : null,
    config.scrap_inr_per_part ? m.scrap_cost : null,
    config.downtime_inr_per_hour ? m.loss : null,
    config.motor_efficiency * 100,
    config.scrap_inr_per_part || null,
    config.downtime_inr_per_hour || null,
  ];

  const stamp = new Date().toISOString();
  const unitEntries = Object.entries(UNITS);
  return unitEntries.map(([name, unit], idx) => {
    const rawVal = values[idx];
    return {
      reading_id: makeReadingId(),
      timestamp: stamp,
      machine_id: machine.machine_id,
      machine_type: machine.machine_type,
      department: machine.department,
      production_line: machine.production_line,
      sensor_name: name,
      sensor_unit: unit,
      sensor_value: rawVal !== null && rawVal !== undefined ? Math.round(rawVal * 1e6) / 1e6 : null,
      expected_min: 0,
      expected_max: 1000000000,
      machine_status: status,
      data_quality: 'GOOD',
      fault_mode: state.fault,
    };
  });
}
