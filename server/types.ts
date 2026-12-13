export type MachineStatus = 'NORMAL' | 'IDLE' | 'WARNING' | 'CRITICAL' | 'MAINTENANCE' | 'STOPPED';
export type DataQuality = 'GOOD' | 'NOISY';
export type NoiseLevel = 'OFF' | 'LOW' | 'MEDIUM' | 'HIGH';
export type SpeedMode = 'real_time' | '2x' | '5x' | '10x';
export type ProductionMode = 'nominal' | 'reduced_performance' | 'production_defects';
export type DeliveryState = 'PENDING' | 'DELIVERED' | 'FAILED';

export interface MachineRecord {
  machine_id: string;
  machine_code: string;
  display_name: string;
  telemetry_key: string;
  machine_type: string;
  department: string;
  production_line: string;
  location: string;
  plant: string;
  shop_floor: string;
  canonical_status?: string | null;
  status: string;
  kind: string;
}

export interface SensorSpec {
  min: number;
  max: number;
  unit: string;
  step: number;
}

export interface OperationsModelState {
  planned: number;
  run: number;
  ideal: number;
  energy: number;
  energy_seconds: number;
  scrap_cost: number;
  loss: number;
  last_good: number;
  last_scrap: number;
  good: number;
  scrap: number;
}

export interface MachineState {
  running: boolean;
  paused: boolean;
  noise: NoiseLevel;
  fault: string | null;
  speed: SpeedMode;
  elapsed: number;
  sample_elapsed: number;
  tick: number;
  values: Record<string, number>;
  good_parts: number;
  scrap_parts: number;
  production_elapsed: number;
  cycle_remaining: number;
  last_cycle_time: number | null;
  production_published: boolean;
  scenario_seed: number | null;
  production_mode: ProductionMode;
  maintenance: boolean;
  operations_model?: OperationsModelState;
}

export interface TelemetryRecord {
  id?: number;
  reading_id: string;
  timestamp: string;
  machine_id: string;
  machine_type: string;
  department: string;
  production_line: string;
  sensor_name: string;
  sensor_unit: string;
  sensor_value: number | string | null;
  expected_min: number;
  expected_max: number;
  machine_status: MachineStatus;
  data_quality: DataQuality;
  fault_mode: string | null;
  display_name?: string | null;
  delivery_status?: string;
}

export interface OperationsAssumptions {
  motor_efficiency: number;
  standby_kw: number;
  scrap_inr_per_part: number;
  downtime_inr_per_hour: number;
}

export interface DeliveryEntry {
  reading_id: string;
  payload_json: string;
  status: DeliveryState;
  attempts: number;
  next_attempt_at: string;
  created_at: string;
  last_attempt_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  duplicate_count: number;
}
