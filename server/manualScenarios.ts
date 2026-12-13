import crypto from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { MACHINES, SENSORS } from './catalog.ts';
import { Simulator } from './engine.ts';
import {
  deliverSelectedOnce,
  deliveryStates,
  setTransmissionPaused,
  transmissionPaused,
  waitForDeliveryIdle,
} from './integration.ts';
import type { MachineRecord, MachineStatus, TelemetryRecord } from './types.ts';

export interface ScenarioDef {
  id: string;
  title: string;
  level: 'Normal' | 'Suspect' | 'Critical';
  signals: Record<string, 'watch_high' | 'high' | 'low' | 'missing'>;
}

export const SCENARIOS: ScenarioDef[] = [
  { id: 'normal', title: 'Normal baseline', level: 'Normal', signals: {} },
  { id: 'temperature_watch', title: 'Temperature watch', level: 'Suspect', signals: { Temperature: 'watch_high' } },
  { id: 'temperature_high', title: 'Machine overheating', level: 'Critical', signals: { Temperature: 'high' } },
  {
    id: 'motor_heat',
    title: 'Motor overheating',
    level: 'Critical',
    signals: { 'Motor Temperature': 'high', Current: 'high' },
  },
  { id: 'vibration_watch', title: 'Vibration watch', level: 'Suspect', signals: { Vibration: 'watch_high' } },
  { id: 'vibration_high', title: 'Severe vibration', level: 'Critical', signals: { Vibration: 'high' } },
  { id: 'rpm_high', title: 'Spindle overspeed', level: 'Critical', signals: { RPM: 'high' } },
  { id: 'rpm_low', title: 'Spindle underspeed', level: 'Critical', signals: { RPM: 'low' } },
  { id: 'pressure_low', title: 'Low hydraulic pressure', level: 'Critical', signals: { Pressure: 'low' } },
  { id: 'pressure_high', title: 'Excess hydraulic pressure', level: 'Critical', signals: { Pressure: 'high' } },
  {
    id: 'coolant_low',
    title: 'Coolant flow loss',
    level: 'Critical',
    signals: { 'Coolant Flow': 'low', 'Coolant Temperature': 'high' },
  },
  { id: 'coolant_hot', title: 'Coolant overheating', level: 'Critical', signals: { 'Coolant Temperature': 'high' } },
  { id: 'current_high', title: 'Motor overcurrent', level: 'Critical', signals: { Current: 'high' } },
  { id: 'voltage_low', title: 'Supply undervoltage', level: 'Critical', signals: { Voltage: 'low' } },
  { id: 'voltage_high', title: 'Supply overvoltage', level: 'Critical', signals: { Voltage: 'high' } },
  { id: 'torque_high', title: 'Excess torque / load', level: 'Critical', signals: { Torque: 'high' } },
  {
    id: 'thermal_vibration',
    title: 'Combined heat and vibration',
    level: 'Critical',
    signals: { Temperature: 'high', Vibration: 'high' },
  },
  {
    id: 'sensor_missing',
    title: 'Temperature sensor missing value',
    level: 'Suspect',
    signals: { Temperature: 'missing' },
  },
];

export const SCENARIO_LOOKUP = new Map<string, ScenarioDef>(SCENARIOS.map((s) => [s.id, s]));

export function frame(
  engine: Simulator,
  machineId: string,
  scenario: ScenarioDef,
  progress = 1.0
): TelemetryRecord[] {
  const clamped = Math.max(0, Math.min(1, Number(progress)));
  const specs = SENSORS[MACHINES[machineId].kind];
  const overrides: Record<string, number | null> = {};

  for (const [name, mode] of Object.entries(scenario.signals)) {
    const spec = specs[name];
    if (!spec) throw new Error('Scenario requires a sensor not supported by this machine');
    const low = spec.min;
    const high = spec.max;
    const span = high - low;
    const ripple = 0.004 * Math.sin(clamped * Math.PI * 8);

    let value: number | null;
    if (mode === 'missing') value = null;
    else if (mode === 'watch_high') value = low + (0.92 + 0.045 * clamped + ripple) * span;
    else if (mode === 'high') value = high + (0.03 + 0.12 * clamped + ripple) * span;
    else value = Math.max(0, low * (0.72 - 0.32 * clamped + ripple));

    overrides[name] = value;
  }

  if (['torque_high', 'vibration_high', 'thermal_vibration'].includes(scenario.id) && 'Current' in specs) {
    const spec = specs.Current;
    overrides.Current = spec.min + (0.72 + 0.12 * clamped) * (spec.max - spec.min);
  }

  const rows = engine.generate(machineId, null, 0, { persist: false, overrides });
  const statusMap: Record<ScenarioDef['level'], MachineStatus> = {
    Normal: 'NORMAL',
    Suspect: 'WARNING',
    Critical: 'CRITICAL',
  };
  const status = statusMap[scenario.level];
  for (const row of rows) {
    row.fault_mode = `Scenario: ${scenario.title}`;
    row.machine_status = status;
  }
  return rows;
}

export class ScenarioControl {
  revision = 0;
  active = false;
  state: Record<string, unknown> = {
    active: false,
    message: 'Manual mode: no scenario running.',
  };

  stop(): void {
    this.revision += 1;
  }
}

export function registerManualScenarios(
  app: Express,
  sim: Simulator,
  persistFleetRound: (records: TelemetryRecord[]) => void,
  requireMachine: (machineId: string) => MachineRecord
): ScenarioControl {
  const control = new ScenarioControl();

  app.get('/api/v1/simulation/scenarios', (req: Request, res: Response) => {
    const machineId = typeof req.query.machine_id === 'string' ? req.query.machine_id : '';
    if (!machineId || machineId.length > 32) {
      res.status(422).json({ detail: 'Invalid machine_id' });
      return;
    }
    const machine = requireMachine(machineId);
    const sensors = SENSORS[machine.kind];
    res.json({
      machine_id: machineId,
      scenarios: SCENARIOS.filter((s) => Object.keys(s.signals).every((name) => name in sensors)),
      note: 'Simulated scenarios, not fault diagnoses. Single-sample mode updates readings; automatic incidents still require the receiver sustained-fault rule.',
    });
  });

  app.get('/api/v1/simulation/scenarios/status', (_req: Request, res: Response) => {
    res.json(control.state);
  });

  app.post('/api/v1/simulation/scenarios/send', async (req: Request, res: Response) => {
    const body = (req.body || {}) as {
      machine_id?: string;
      scenario_id?: string;
      duration_seconds?: number;
    };
    const machineId = typeof body.machine_id === 'string' ? body.machine_id : '';
    const scenarioId = typeof body.scenario_id === 'string' ? body.scenario_id : '';
    const durationSeconds = body.duration_seconds === undefined ? 0 : Number(body.duration_seconds);

    if (!machineId || machineId.length > 32 || !scenarioId || scenarioId.length > 64) {
      res.status(422).json({ detail: 'Invalid scenario request' });
      return;
    }
    requireMachine(machineId);
    const scenario = SCENARIO_LOOKUP.get(scenarioId);
    if (!scenario) {
      res.status(422).json({ detail: 'Unknown scenario' });
      return;
    }
    if (durationSeconds !== 0 && durationSeconds !== 60) {
      res.status(422).json({ detail: 'Choose a single sample (0) or a bounded 60-second test' });
      return;
    }
    if (control.active) {
      res.status(409).json({ detail: 'A scenario is already running. Stop it or wait for completion.' });
      return;
    }
    if (Object.values(sim.states).some((s) => s.running || s.paused)) {
      res.status(409).json({ detail: 'Stop all continuous streams before sending a finite scenario' });
      return;
    }
    if (sim.states[machineId].maintenance) {
      res.status(409).json({ detail: 'Complete this machine maintenance mode first' });
      return;
    }
    if (!transmissionPaused()) {
      res.status(409).json({ detail: 'Use STOP ALL first so old queued readings remain paused' });
      return;
    }

    const specs = SENSORS[MACHINES[machineId].kind];
    if (Object.keys(scenario.signals).some((name) => !(name in specs))) {
      res.status(422).json({ detail: 'This machine does not support the scenario sensors' });
      return;
    }

    const revision = control.revision;
    control.active = true;
    const local = new Simulator();
    const baseline = local.states[machineId].values;
    local.states[machineId] = structuredClone(sim.states[machineId]);
    Object.assign(local.states[machineId], {
      running: true,
      paused: false,
      maintenance: false,
      noise: 'OFF',
      fault: null,
      values: baseline,
    });

    const jobState: Record<string, unknown> = {
      active: true,
      job_id: crypto.randomUUID().replace(/-/g, ''),
      machine_id: machineId,
      scenario_id: scenarioId,
      title: scenario.title,
      level: scenario.level,
      duration_seconds: durationSeconds,
      profile_note:
        'Time-compressed demonstration using configured machine ranges; not a physical diagnosis or OEM safety limit.',
      stored: 0,
      delivered: 0,
      pending: 0,
      failed: 0,
      frames: 0,
      started_at: new Date().toISOString(),
      last_readings: [],
    };
    control.state = jobState;

    const startMs = Date.now();
    const rounds = durationSeconds ? 13 : 1;
    let completedNormally = true;

    try {
      for (let index = 0; index < rounds; index++) {
        while (index > 0 && Date.now() - startMs < index * 5000) {
          if (control.revision !== revision) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (control.revision !== revision) {
          completedNormally = false;
          break;
        }
        const rows = frame(local, machineId, scenario, rounds > 1 ? index / (rounds - 1) : 1.0);
        persistFleetRound(rows);
        if (control.revision === revision) {
          await deliverSelectedOnce(
            rows.map((r) => r.reading_id),
            true
          );
        }
        const states = deliveryStates(rows.map((r) => r.reading_id));
        const stateValues = Object.values(states);
        jobState.stored = Number(jobState.stored) + rows.length;
        jobState.frames = Number(jobState.frames) + 1;
        jobState.delivered = Number(jobState.delivered) + stateValues.filter((s) => s === 'DELIVERED').length;
        jobState.pending = Number(jobState.pending) + stateValues.filter((s) => s === 'PENDING').length;
        jobState.failed = Number(jobState.failed) + stateValues.filter((s) => s === 'FAILED').length;
        jobState.last_readings = rows
          .filter(
            (r) =>
              r.sensor_name in scenario.signals ||
              (Object.keys(scenario.signals).length === 0 &&
                (r.sensor_name === 'RPM' || r.sensor_name === 'Temperature'))
          )
          .map((r) => ({
            reading_id: r.reading_id,
            machine_id: r.machine_id,
            sensor_name: r.sensor_name,
            sensor_value: r.sensor_value,
            sensor_unit: r.sensor_unit,
            data_quality: r.data_quality,
            machine_status: r.machine_status,
            fault_mode: r.fault_mode,
            timestamp: r.timestamp,
          }));

        if (stateValues.some((s) => s !== 'DELIVERED')) {
          jobState.message =
            'Delivery incomplete; stopped generating. These new readings remain in the outbox; old backlog was not resumed.';
          completedNormally = false;
          break;
        }
      }

      if (control.revision !== revision) {
        jobState.message = 'Scenario stopped by user; unsent readings retained.';
      } else if (completedNormally) {
        jobState.message =
          'Finite scenario completed. No continuous stream was started; background delivery stays paused.';
      }
      control.active = false;
      jobState.active = false;
      jobState.finished_at = new Date().toISOString();
      res.json(jobState);
    } catch {
      control.active = false;
      jobState.active = false;
      jobState.finished_at = new Date().toISOString();
      jobState.message =
        'Scenario stopped after a storage or delivery error. Check backend logs; no further samples will be generated.';
      res.status(503).json({ detail: 'Scenario could not finish; no continuous stream was started' });
    }
  });

  app.post('/api/v1/simulation/scenarios/stop', async (_req: Request, res: Response) => {
    control.stop();
    setTransmissionPaused(true);
    await waitForDeliveryIdle();
    res.json({
      stopped: true,
      message: 'Finite scenario cancelled; any request already accepted by the receiver may have completed.',
    });
  });

  return control;
}
