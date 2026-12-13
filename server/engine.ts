import crypto from 'node:crypto';
import { MACHINES, SENSORS } from './catalog.ts';
import { advance, assumptions } from './operations.ts';
import { addEvent, saveRecords } from './store.ts';
import type {
  DataQuality,
  MachineState,
  MachineStatus,
  OperationsAssumptions,
  ProductionMode,
  TelemetryRecord,
} from './types.ts';

export const NOISE_RATE: Record<string, number> = {
  OFF: 0,
  LOW: 0.05,
  MEDIUM: 0.1,
  HIGH: 0.2,
};

export const FAULTS = [
  'Battery Overheating',
  'Motor Vibration',
  'Excessive Torque',
  'Voltage Abnormality',
  'Cooling Flow Low',
  'Hydraulic Pressure Low',
  'Motor Temperature High',
  'Machine Shutdown',
  'Sensor Failure',
] as const;

export const VIRTUAL_SHIFT_TARGET = 120;
export const VIRTUAL_SHIFT_HOURS = 12;
export const VIRTUAL_TARGET_CYCLE_SECONDS = (VIRTUAL_SHIFT_HOURS * 3600) / VIRTUAL_SHIFT_TARGET;
export const VIRTUAL_CYCLE_MIN_SECONDS = VIRTUAL_TARGET_CYCLE_SECONDS;
export const VIRTUAL_CYCLE_MAX_SECONDS = VIRTUAL_TARGET_CYCLE_SECONDS;
export const VIRTUAL_SCRAP_PROBABILITY = 0.02;

export const PRODUCTION_UNITS: Record<string, [string, number, number]> = {
  'Good Parts': ['parts', 0, VIRTUAL_SHIFT_TARGET],
  'Scrap Parts': ['parts', 0, VIRTUAL_SHIFT_TARGET],
  'Shift Target': ['parts', VIRTUAL_SHIFT_TARGET, VIRTUAL_SHIFT_TARGET],
  'Cycle Time': ['s/cycle', VIRTUAL_CYCLE_MIN_SECONDS, VIRTUAL_CYCLE_MAX_SECONDS],
  'Target Cycle Time': ['s/cycle', VIRTUAL_TARGET_CYCLE_SECONDS, VIRTUAL_TARGET_CYCLE_SECONDS],
  'Simulated Quality': ['%', 0, 100],
  'Simulated Performance': ['%', 0, 150],
};

interface Rng {
  random(): number;
  uniform(min: number, max: number): number;
  randint(min: number, max: number): number;
  choice<T>(items: readonly T[]): T;
}

const defaultRng: Rng = {
  random: () => Math.random(),
  uniform: (min, max) => min + Math.random() * (max - min),
  randint: (min, max) => Math.floor(Math.random() * (max - min + 1)) + min,
  choice: (items) => items[Math.floor(Math.random() * items.length)],
};

function createSeededRng(seed: number): Rng {
  let a = seed >>> 0;
  const next = () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    random: next,
    uniform: (min, max) => min + next() * (max - min),
    randint: (min, max) => Math.floor(next() * (max - min + 1)) + min,
    choice: (items) => items[Math.floor(next() * items.length)],
  };
}

function makeReadingId(): string {
  return 'READ-' + crypto.randomUUID().replace(/-/g, '').toUpperCase();
}

export function createInitialState(machineId: string, kind: string): MachineState {
  const sensorGroup = SENSORS[kind] || SENSORS.motor;
  const values: Record<string, number> = {};
  for (const [sensorName, spec] of Object.entries(sensorGroup)) {
    const digest = crypto.createHash('sha256').update(`${machineId}:${sensorName}`).digest();
    const ratio = digest.readUInt32BE(0) / 4294967295;
    values[sensorName] = spec.min + (spec.max - spec.min) * (0.35 + ratio * 0.3);
  }
  return {
    running: false,
    paused: false,
    noise: 'OFF',
    fault: null,
    speed: 'real_time',
    elapsed: 0,
    sample_elapsed: 0,
    tick: 0,
    values,
    good_parts: 0,
    scrap_parts: 0,
    production_elapsed: 0,
    cycle_remaining: VIRTUAL_TARGET_CYCLE_SECONDS,
    last_cycle_time: null,
    production_published: false,
    scenario_seed: null,
    production_mode: 'nominal',
    maintenance: false,
  };
}

export interface GenerateOptions {
  persist?: boolean;
  overrides?: Record<string, number | null>;
}

export class Simulator {
  states: Record<string, MachineState>;
  private randomizers: Map<string, Rng>;
  operations_assumptions: OperationsAssumptions;

  constructor() {
    this.states = {};
    for (const [mid, m] of Object.entries(MACHINES)) {
      this.states[mid] = createInitialState(mid, m.kind);
    }
    this.randomizers = new Map();
    this.operations_assumptions = assumptions();
  }

  setSeed(machineId: string, seed: number): void {
    this.randomizers.set(machineId, createSeededRng(seed));
    this.states[machineId].scenario_seed = seed;
  }

  clearSeed(machineId: string): void {
    this.randomizers.delete(machineId);
    this.states[machineId].scenario_seed = null;
  }

  private productionReadings(
    machineId: string,
    machine: (typeof MACHINES)[string],
    state: MachineState,
    status: MachineStatus
  ): TelemetryRecord[] {
    const completedParts = state.good_parts + state.scrap_parts;
    const quality =
      completedParts > 0 ? Math.round((state.good_parts / completedParts) * 10000) / 100 : null;
    const performance = state.last_cycle_time
      ? Math.round((VIRTUAL_TARGET_CYCLE_SECONDS / state.last_cycle_time) * 10000) / 100
      : null;

    const readings: [string, number | null][] = [
      ['Good Parts', state.good_parts],
      ['Scrap Parts', state.scrap_parts],
      ['Shift Target', VIRTUAL_SHIFT_TARGET],
      ['Target Cycle Time', VIRTUAL_TARGET_CYCLE_SECONDS],
      ['Cycle Time', state.last_cycle_time],
      ['Simulated Quality', quality],
      ['Simulated Performance', performance],
    ];

    const nowIso = new Date().toISOString();
    return readings.map(([name, value]) => {
      const [unit, minimum, maximum] = PRODUCTION_UNITS[name];
      return {
        reading_id: makeReadingId(),
        timestamp: nowIso,
        machine_id: machineId,
        machine_type: machine.machine_type,
        department: machine.department,
        production_line: machine.production_line,
        sensor_name: name,
        sensor_unit: unit,
        sensor_value: value,
        expected_min: minimum,
        expected_max: maximum,
        machine_status: status,
        data_quality: 'GOOD',
        fault_mode: state.fault,
      };
    });
  }

  generate(
    machineId: string,
    forceStatus: MachineStatus | null = null,
    elapsedSeconds = 0.5,
    opts: GenerateOptions = {}
  ): TelemetryRecord[] {
    const persist = opts.persist ?? true;
    const overrides = opts.overrides;
    const machine = MACHINES[machineId];
    const state = this.states[machineId];
    const rng = this.randomizers.get(machineId) ?? defaultRng;

    if (forceStatus === null && (!state.running || state.paused || state.maintenance)) {
      return [];
    }

    state.tick += 1;
    const tick = state.tick;
    let status: MachineStatus = state.maintenance
      ? 'MAINTENANCE'
      : state.fault
        ? 'WARNING'
        : 'NORMAL';
    const fault = state.fault;
    const records: TelemetryRecord[] = [];
    const sensorSpecs = SENSORS[machine.kind];
    const sensorNames = Object.keys(sensorSpecs);
    const firstSensorName = sensorNames[0];

    for (const [name, spec] of Object.entries(sensorSpecs)) {
      const prev = state.values[name];
      const midpoint = (spec.min + spec.max) / 2;
      let rawVal = prev + rng.uniform(-spec.step, spec.step) * 0.22 + (midpoint - prev) * 0.035;
      const key = (fault || '').toLowerCase();

      if (key.includes('overheat') && name === 'Temperature') rawVal += Math.min(7, tick * 0.9);
      if (key.includes('motor vibration') && name === 'Vibration') rawVal += Math.min(6, tick * 0.65);
      if (key.includes('torque') && name === 'Torque') rawVal += Math.min(100, tick * 5);
      if (key.includes('voltage') && name === 'Voltage') rawVal += Math.min(45, tick * 3.8);
      if (key.includes('cooling') && name === 'Coolant Flow') rawVal -= Math.min(22, tick * 0.45);
      if (key.includes('hydraulic pressure') && name === 'Pressure') rawVal -= Math.min(5.5, tick * 0.22);
      if (key.includes('motor temperature') && name === 'Motor Temperature') {
        rawVal += Math.min(50, tick * 2.5);
      } else if (key.includes('motor temperature') && name === 'Temperature') {
        rawVal += Math.min(35, tick * 1.5);
      }

      if (overrides && name in overrides && typeof overrides[name] === 'number') {
        rawVal = overrides[name] as number;
      }

      const roundedBase = Math.round(rawVal * 100) / 100;
      state.values[name] = roundedBase;

      if (roundedBase < spec.min || roundedBase > spec.max) {
        status = 'CRITICAL';
      } else if (status === 'NORMAL' && roundedBase > spec.min + 0.88 * (spec.max - spec.min)) {
        status = 'WARNING';
      }

      let emittedValue: number | string | null = roundedBase;
      let quality: DataQuality = 'GOOD';

      if (rng.random() < (NOISE_RATE[state.noise] ?? 0)) {
        quality = 'NOISY';
        const noiseKind = rng.choice(['missing', 'invalid', 'extreme', 'spike', 'small', 'error', 'late'] as const);
        if (noiseKind === 'missing') emittedValue = null;
        else if (noiseKind === 'invalid') emittedValue = -999;
        else if (noiseKind === 'extreme') emittedValue = 999999;
        else if (noiseKind === 'spike') emittedValue = Math.round(spec.max * 2.2 * 100) / 100;
        else if (noiseKind === 'error') emittedValue = 'ERROR';
        else if (noiseKind === 'small') {
          emittedValue = Math.round((roundedBase + rng.uniform(-spec.step, spec.step)) * 100) / 100;
        }
      }

      if (fault === 'Sensor Failure' && name === firstSensorName) {
        emittedValue = null;
      }

      if (overrides && name in overrides && overrides[name] === null) {
        emittedValue = null;
        quality = 'NOISY';
      }

      let stampMs = Date.now();
      if (quality === 'NOISY' && rng.random() < 0.12) {
        stampMs -= rng.randint(2, 30) * 1000;
      }

      const record: TelemetryRecord = {
        reading_id: makeReadingId(),
        timestamp: new Date(stampMs).toISOString(),
        machine_id: machineId,
        machine_type: machine.machine_type,
        department: machine.department,
        production_line: machine.production_line,
        sensor_name: name,
        sensor_unit: spec.unit,
        sensor_value: emittedValue,
        expected_min: spec.min,
        expected_max: spec.max,
        machine_status: status,
        data_quality: quality,
        fault_mode: fault,
      };
      records.push(record);

      if (quality === 'NOISY' && rng.random() < (NOISE_RATE[state.noise] ?? 0) * 0.5) {
        records.push({ ...record });
      }
    }

    if (machine.kind === 'motor') {
      const torqueRows = records.filter((r) => r.sensor_name === 'Torque');
      const rpmRows = records.filter((r) => r.sensor_name === 'RPM');
      const torqueRow = torqueRows[torqueRows.length - 1];
      const rpmRow = rpmRows[rpmRows.length - 1];
      const inputs = [torqueRow, rpmRow].filter((x): x is TelemetryRecord => Boolean(x));

      const inputOk =
        inputs.length === 2 &&
        inputs.every(
          (row) =>
            row.data_quality === 'GOOD' &&
            typeof row.sensor_value === 'number' &&
            Number.isFinite(row.sensor_value)
        );

      const torqueSpec = sensorSpecs.Torque;
      const rpmSpec = sensorSpecs.RPM;
      const powerMin = (torqueSpec.min * rpmSpec.min) / 9549;
      const powerMax = (torqueSpec.max * rpmSpec.max) / 9549;
      const power = inputOk
        ? Math.round((((inputs[0].sensor_value as number) * (inputs[1].sensor_value as number)) / 9549) * 100) /
          100
        : null;

      records.push({
        reading_id: makeReadingId(),
        timestamp: new Date().toISOString(),
        machine_id: machineId,
        machine_type: machine.machine_type,
        department: machine.department,
        production_line: machine.production_line,
        sensor_name: 'Motor Power',
        sensor_unit: 'kW',
        sensor_value: power,
        expected_min: Math.round(powerMin * 100) / 100,
        expected_max: Math.round(powerMax * 100) / 100,
        machine_status: status,
        data_quality: inputOk ? 'GOOD' : 'NOISY',
        fault_mode: fault,
      });

      const torqueOk =
        Boolean(torqueRow) &&
        torqueRow.data_quality === 'GOOD' &&
        typeof torqueRow.sensor_value === 'number' &&
        Number.isFinite(torqueRow.sensor_value);
      const torqueSpan = torqueSpec.max - torqueSpec.min;
      const load = torqueOk
        ? Math.round((((torqueRow.sensor_value as number) - torqueSpec.min) / torqueSpan) * 10000) / 100
        : null;

      records.push({
        reading_id: makeReadingId(),
        timestamp: new Date().toISOString(),
        machine_id: machineId,
        machine_type: machine.machine_type,
        department: machine.department,
        production_line: machine.production_line,
        sensor_name: 'Motor Load',
        sensor_unit: '%',
        sensor_value: load,
        expected_min: 0,
        expected_max: 100,
        machine_status: status,
        data_quality: torqueOk ? 'GOOD' : 'NOISY',
        fault_mode: fault,
      });
    }

    advance(state, [], 0, status, machine, this.operations_assumptions);
    let cycleCompleted = false;
    if (forceStatus === null && fault !== 'Machine Shutdown' && !state.maintenance) {
      state.production_elapsed += elapsedSeconds;
      state.cycle_remaining -= elapsedSeconds;
      const [cycleMin, cycleMax] =
        state.production_mode === 'reduced_performance'
          ? [VIRTUAL_TARGET_CYCLE_SECONDS * 1.2, VIRTUAL_TARGET_CYCLE_SECONDS * 1.4]
          : [VIRTUAL_CYCLE_MIN_SECONDS, VIRTUAL_CYCLE_MAX_SECONDS];
      const scrapProbability =
        state.production_mode === 'production_defects' ? 0.3 : VIRTUAL_SCRAP_PROBABILITY;

      while (state.cycle_remaining <= 0) {
        const cycleTime = Math.round(rng.uniform(cycleMin, cycleMax) * 100) / 100;
        state.last_cycle_time = cycleTime;
        state.cycle_remaining += cycleTime;
        if (rng.random() < scrapProbability) {
          state.scrap_parts += 1;
        } else {
          state.good_parts += 1;
        }
        cycleCompleted = true;
      }
    }

    const stoppedByFault = fault === 'Machine Shutdown' && (forceStatus === null || forceStatus === 'IDLE');
    let terminalStatus: MachineStatus | null;
    if (forceStatus === 'IDLE') {
      terminalStatus = stoppedByFault ? 'STOPPED' : status !== 'NORMAL' ? status : 'IDLE';
    } else {
      terminalStatus = forceStatus || (stoppedByFault ? 'STOPPED' : null);
    }

    if (terminalStatus) {
      for (const r of records) {
        r.machine_status = terminalStatus;
      }
      status = terminalStatus;
    } else {
      for (const r of records) {
        r.machine_status = status;
      }
    }

    if (records.length > 0 || terminalStatus || !state.production_published || cycleCompleted) {
      records.push(...this.productionReadings(machineId, machine, state, status));
      state.production_published = true;
    }

    records.push(...advance(state, records, elapsedSeconds, status, machine, this.operations_assumptions));

    if (stoppedByFault) {
      state.running = false;
      addEvent(machineId, 'SHUTDOWN', 'Machine stopped by simulated shutdown fault');
    }

    if (persist) {
      saveRecords(records);
    }
    return records;
  }

  setProductionMode(machineId: string, mode: ProductionMode): void {
    const state = this.states[machineId];
    state.production_mode = mode;
    state.cycle_remaining =
      mode === 'reduced_performance'
        ? VIRTUAL_TARGET_CYCLE_SECONDS * 1.3
        : VIRTUAL_TARGET_CYCLE_SECONDS;
    addEvent(machineId, 'PRODUCTION_MODE', mode, true);
  }

  setMaintenance(machineId: string, enabled: boolean): void {
    const state = this.states[machineId];
    state.maintenance = Boolean(enabled);
    state.running = false;
    state.paused = false;
    addEvent(
      machineId,
      enabled ? 'MAINTENANCE' : 'MAINTENANCE_COMPLETE',
      'Simulator training maintenance state; this does not create or close a FactoryPulse work order',
      true
    );
  }

  setFault(machineId: string, fault: string): void {
    if (!(FAULTS as readonly string[]).includes(fault)) {
      throw new Error('Unknown fault type');
    }
    this.states[machineId].fault = fault;
    this.states[machineId].tick = 0;
    addEvent(machineId, fault, 'Fault scenario started', true);
    addEvent(machineId, 'FAULT', fault);
  }
}
