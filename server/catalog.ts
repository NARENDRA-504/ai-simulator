import fs from 'node:fs';
import path from 'node:path';
import type { MachineRecord, SensorSpec } from './types.ts';

export const ROOT_DIR = process.cwd();
const MASTER_PATH = path.resolve(ROOT_DIR, 'machine-name.json');
const ROSTER_PATH = path.resolve(ROOT_DIR, 'available-machine-ids.json');
export const CUSTOM_PROFILE_PATH = path.resolve(ROOT_DIR, 'data', 'custom-machine-profiles.json');

const REQUIRED_FIELDS = [
  'machineId',
  'machineCode',
  'displayName',
  'machineType',
  'plant',
  'shopFloor',
  'productionLine',
  'telemetryKey',
] as const;

export function loadMachineMaster(filePath: string = MASTER_PATH): MachineRecord[] {
  const raw = fs.readFileSync(filePath, 'utf-8');
  const records = JSON.parse(raw) as unknown;
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('Canonical machine master must be a non-empty JSON array');
  }

  const indexes: Record<'machineId' | 'machineCode' | 'telemetryKey', Set<string>> = {
    machineId: new Set(),
    machineCode: new Set(),
    telemetryKey: new Set(),
  };

  const machines: MachineRecord[] = [];
  records.forEach((rec, idx) => {
    const position = idx + 1;
    if (!rec || typeof rec !== 'object') {
      throw new Error(`Machine record ${position} must be an object`);
    }
    const record = rec as Record<string, unknown>;
    const missing = REQUIRED_FIELDS.filter(
      (field) => typeof record[field] !== 'string' || !(record[field] as string).trim()
    );
    if (missing.length > 0) {
      throw new Error(`Machine record ${position} is missing valid fields: ${missing.join(', ')}`);
    }
    for (const field of ['machineId', 'machineCode', 'telemetryKey'] as const) {
      const value = record[field] as string;
      if (indexes[field].has(value)) {
        throw new Error(`Duplicate ${field} '${value}' in canonical machine master`);
      }
      indexes[field].add(value);
    }

    machines.push({
      machine_id: record.machineId as string,
      machine_code: record.machineCode as string,
      display_name: record.displayName as string,
      telemetry_key: record.telemetryKey as string,
      machine_type: record.machineType as string,
      department: record.shopFloor as string,
      production_line: record.productionLine as string,
      location: record.shopFloor as string,
      plant: record.plant as string,
      shop_floor: record.shopFloor as string,
      canonical_status: typeof record.status === 'string' ? record.status : null,
      status: 'STOPPED',
      kind: 'motor',
    });
  });

  return machines;
}

export const ALL_MACHINE_RECORDS = loadMachineMaster();
const rosterData = JSON.parse(fs.readFileSync(ROSTER_PATH, 'utf-8')) as { machine_ids: string[] };
const availableIds = rosterData.machine_ids;
if (!Array.isArray(availableIds) || availableIds.length === 0 || availableIds.length !== new Set(availableIds).size) {
  throw new Error('Available machine roster is invalid');
}
const knownIds = new Set(ALL_MACHINE_RECORDS.map((m) => m.machine_id));
for (const id of availableIds) {
  if (!knownIds.has(id)) {
    throw new Error('Available roster contains unknown machine IDs');
  }
}

const availableSet = new Set(availableIds);
export const MACHINE_RECORDS: MachineRecord[] = ALL_MACHINE_RECORDS.filter((m) => availableSet.has(m.machine_id));
export const MACHINES: Record<string, MachineRecord> = Object.fromEntries(
  MACHINE_RECORDS.map((m) => [m.machine_id, m])
);
export const MACHINES_BY_CODE: Record<string, MachineRecord> = Object.fromEntries(
  MACHINE_RECORDS.map((m) => [m.machine_code, m])
);
export const MACHINES_BY_TELEMETRY_KEY: Record<string, MachineRecord> = Object.fromEntries(
  MACHINE_RECORDS.map((m) => [m.telemetry_key, m])
);

export const SENSORS: Record<string, Record<string, SensorSpec>> = {
  battery: {
    Temperature: { min: 25, max: 70, unit: '°C', step: 0.7 },
    Voltage: { min: 350, max: 420, unit: 'V', step: 2 },
    Current: { min: 20, max: 120, unit: 'A', step: 4 },
    'Battery SOC': { min: 0, max: 100, unit: '%', step: 1 },
    'Battery SOH': { min: 70, max: 100, unit: '%', step: 0.15 },
    'Coolant Flow': { min: 10, max: 40, unit: 'L/min', step: 0.8 },
    Pressure: { min: 2, max: 5, unit: 'bar', step: 0.08 },
  },
  motor: {
    'Motor Temperature': { min: 25, max: 90, unit: '°C', step: 0.8 },
    Temperature: { min: 25, max: 70, unit: '°C', step: 0.7 },
    Vibration: { min: 0.5, max: 5, unit: 'mm/s', step: 0.15 },
    RPM: { min: 1000, max: 5000, unit: 'RPM', step: 45 },
    Torque: { min: 20, max: 150, unit: 'Nm', step: 2 },
    Current: { min: 20, max: 120, unit: 'A', step: 3 },
    Voltage: { min: 350, max: 420, unit: 'V', step: 2 },
    Pressure: { min: 2, max: 8, unit: 'bar', step: 0.08 },
    'Coolant Flow': { min: 10, max: 40, unit: 'L/min', step: 0.8 },
  },
  weld: {
    Temperature: { min: 25, max: 70, unit: '°C', step: 0.7 },
    Current: { min: 20, max: 120, unit: 'A', step: 3 },
    Voltage: { min: 350, max: 420, unit: 'V', step: 2 },
    Pressure: { min: 2, max: 5, unit: 'bar', step: 0.08 },
  },
  conveyor: {
    Temperature: { min: 25, max: 70, unit: '°C', step: 0.5 },
    Vibration: { min: 0.5, max: 5, unit: 'mm/s', step: 0.12 },
    RPM: { min: 1000, max: 5000, unit: 'RPM', step: 35 },
    Current: { min: 20, max: 120, unit: 'A', step: 2 },
  },
  utility: {
    Temperature: { min: 25, max: 70, unit: '°C', step: 0.6 },
    Pressure: { min: 2, max: 5, unit: 'bar', step: 0.06 },
    'Coolant Flow': { min: 10, max: 40, unit: 'L/min', step: 0.5 },
    Current: { min: 20, max: 120, unit: 'A', step: 2 },
  },
  quality: {
    Temperature: { min: 25, max: 70, unit: '°C', step: 0.5 },
    Voltage: { min: 350, max: 420, unit: 'V', step: 2 },
    Pressure: { min: 2, max: 5, unit: 'bar', step: 0.06 },
    Vibration: { min: 0.5, max: 5, unit: 'mm/s', step: 0.12 },
  },
};

for (const group of Object.values(SENSORS)) {
  if ('Coolant Flow' in group && !('Coolant Temperature' in group)) {
    group['Coolant Temperature'] = { min: 18, max: 35, unit: '°C', step: 0.15 };
  }
}

export function customProfiles(): Record<string, MachineRecord> {
  if (!fs.existsSync(CUSTOM_PROFILE_PATH)) return {};
  try {
    const data = JSON.parse(fs.readFileSync(CUSTOM_PROFILE_PATH, 'utf-8')) as unknown;
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length > 100) {
      throw new Error('Invalid custom-machine registry');
    }
    return data as Record<string, MachineRecord>;
  } catch {
    return {};
  }
}

export function loadCustomProfiles(): void {
  for (const [mid, profile] of Object.entries(customProfiles())) {
    if (mid in MACHINES || !/^MCH-[0-9A-Za-z_-]{3,16}$/.test(mid)) {
      throw new Error('Conflicting custom machine identity');
    }
    if (profile.kind !== 'motor' || profile.machine_id !== mid) {
      throw new Error('Invalid custom sensor profile');
    }
    MACHINES[mid] = profile;
  }
}

loadCustomProfiles();
