import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The state directory `up` keeps next to the compose file. */
export const STATE_DIR = '.crew-compose';

export type ServiceStatus = 'starting' | 'running' | 'restarting' | 'exited' | 'stopped';

export interface ServiceState {
  kind: string;
  harness: string;
  status: ServiceStatus;
  pid?: number | undefined;
  restarts: number;
  spentUsd: number;
  startedAt?: string | undefined;
  exitCode?: number | null | undefined;
  /** Why it last failed, when it did. */
  error?: string | undefined;
}

/** What `ps`, `down`, `logs` and `run` read: the running supervisor and its services. */
export interface ComposeState {
  project: string;
  file: string;
  pid: number;
  port: number;
  startedAt: string;
  /** False while the services are still starting. */
  ready: boolean;
  services: Record<string, ServiceState>;
}

export interface StatePaths {
  dir: string;
  state: string;
  logs: string;
  /** The combined log, `name | line` per line. */
  combined: string;
  log(service: string): string;
}

export function statePaths(projectDir: string): StatePaths {
  const dir = join(projectDir, STATE_DIR);
  const logs = join(dir, 'logs');
  return { dir, state: join(dir, 'state.json'), logs, combined: join(logs, 'all.log'), log: (service) => join(logs, `${service}.log`) };
}

export function writeState(paths: StatePaths, state: ComposeState): void {
  mkdirSync(paths.dir, { recursive: true });
  const temp = `${paths.state}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temp, paths.state);
}

/** The state file, when there is one. */
export function readState(paths: StatePaths): ComposeState | undefined {
  try {
    return JSON.parse(readFileSync(paths.state, 'utf8')) as ComposeState;
  } catch {
    return undefined;
  }
}

/** Whether a process is alive (signal 0 checks without signalling). */
export function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The state of a supervisor that is still running, or undefined. */
export function runningState(paths: StatePaths): ComposeState | undefined {
  const state = readState(paths);
  return state && alive(state.pid) ? state : undefined;
}

const COLOURS = [36, 33, 32, 35, 34, 91, 92, 93, 94, 95, 96];

/** A service's log prefix, padded to the longest name and coloured by its position (when colour is on). */
export function prefixer(names: readonly string[], colour: boolean): (name: string) => string {
  const width = Math.max(...names.map((n) => n.length), 0);
  return (name) => {
    const index = names.indexOf(name);
    const label = `${name.padEnd(width)} |`;
    return colour && index >= 0 ? `\x1b[${COLOURS[index % COLOURS.length]}m${label}\x1b[0m` : label;
  };
}
