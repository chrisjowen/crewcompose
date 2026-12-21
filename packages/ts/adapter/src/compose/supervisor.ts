import { fork, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { ComposeProject, ComposeService } from 'crewcompose';
import type { ResolveFlags } from './options.ts';
import type { Incoming, Reply } from './service.ts';
import type { FromService, ServiceLaunch, ToService } from './service-main.ts';
import { prefixer, writeState, type ComposeState, type ServiceState, type StatePaths } from './state.ts';

/** What a service process sees of the environment when its `env` lists what it may read: these, and its own. */
const BASE_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TERM', 'TZ', 'NODE_OPTIONS', 'NODE_PATH', 'SYSTEMROOT', 'SystemRoot'];
/** The supervisor's own lines in the combined log. */
export const SUPERVISOR = 'compose';
const MAX_BACKOFF_MS = 30_000;

/**
 * The environment one service's process gets: everything, when its `env` is absent; otherwise the
 * base variables plus exactly what `env` lists, read from this process's environment. Unset ones
 * are reported, and left for the service's own pre-flight to judge.
 */
export function serviceEnvironment(service: ComposeService, env: NodeJS.ProcessEnv, warn: (line: string) => void): NodeJS.ProcessEnv {
  if (service.env === undefined) return { ...env };
  const out: NodeJS.ProcessEnv = {};
  for (const name of BASE_ENV) if (env[name] !== undefined) out[name] = env[name];
  for (const [name, source] of Object.entries(service.env)) {
    const value = env[source.from];
    if (value === undefined) warn(`${source.from} is not set in the environment${source.from === name ? '' : `, so ${name} is not passed`} (export it, or run under your vault)`);
    else out[name] = value;
  }
  return out;
}

interface Child {
  service: ComposeService;
  state: ServiceState;
  process?: ChildProcess | undefined;
  pending: Map<number, { resolve(reply: Reply): void; reject(error: Error): void }>;
  timer?: NodeJS.Timeout | undefined;
}

export interface SupervisorOptions {
  paths: StatePaths;
  flags: ResolveFlags;
  /** Where combined lines go besides the log files (the terminal, for `up` in the foreground). */
  echo?: ((line: string) => void) | undefined;
  colour: boolean;
  /** The port the API actually listens on, once it does. */
  port?: number | undefined;
}

/** Runs every service of a project in its own process, restarts them by their policy, and keeps the logs and the state file. */
export class Supervisor {
  readonly project: ComposeProject;
  readonly #options: SupervisorOptions;
  readonly #children = new Map<string, Child>();
  readonly #prefix: (name: string) => string;
  readonly #secrets: string[];
  readonly #startedAt = new Date().toISOString();
  #ids = 0;
  #ready = false;
  #stopping = false;
  port: number;

  constructor(project: ComposeProject, options: SupervisorOptions) {
    this.project = project;
    this.#options = options;
    this.port = options.port ?? project.port;
    this.#prefix = prefixer([SUPERVISOR, ...project.services.map((s) => s.name)], options.colour);
    // Values read through ${secret:...} are masked wherever a line would show them.
    this.#secrets = project.services
      .flatMap((s) => Object.values(s.env ?? {}).filter((e) => e.secret).map((e) => process.env[e.from]))
      .filter((v): v is string => typeof v === 'string' && v.length >= 4);
    for (const service of project.services) {
      this.#children.set(service.name, { service, pending: new Map(), state: { kind: service.kind, harness: isAbsolute(service.harness) ? 'file' : service.harness, status: 'starting', restarts: 0, spentUsd: 0 } });
    }
    mkdirSync(options.paths.logs, { recursive: true });
  }

  /** One line of a service's log (or the supervisor's own): to its file, the combined file and the terminal. */
  line(name: string, text: string): void {
    const masked = this.#secrets.reduce((t, secret) => t.replaceAll(secret, '***'), text);
    const { paths } = this.#options;
    try {
      if (name !== SUPERVISOR) appendFileSync(paths.log(name), `${masked}\n`);
      appendFileSync(paths.combined, `${name} | ${masked}\n`);
    } catch {
      // The log files are a convenience; the service keeps running without them.
    }
    this.#options.echo?.(`${this.#prefix(name)} ${masked}`);
  }

  snapshot(): ComposeState {
    return {
      project: this.project.name,
      file: this.project.file,
      pid: process.pid,
      port: this.port,
      startedAt: this.#startedAt,
      ready: this.#ready,
      services: Object.fromEntries([...this.#children].map(([name, child]) => [name, { ...child.state }])),
    };
  }

  #save(): void {
    writeState(this.#options.paths, this.snapshot());
  }

  /** Start every service. */
  start(): void {
    for (const child of this.#children.values()) this.#launch(child);
    this.#ready = true;
    this.#save();
  }

  #launch(child: Child): void {
    const { service } = child;
    const launch: ServiceLaunch = { service, dir: this.project.dir, stateDir: this.#options.paths.dir, flags: this.#options.flags };
    const entry = fileURLToPath(new URL(`./service-main${extname(fileURLToPath(import.meta.url))}`, import.meta.url));
    const env = serviceEnvironment(service, process.env, (line) => this.line(service.name, line));
    const proc = fork(entry, [JSON.stringify(launch)], { cwd: this.project.dir, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    child.process = proc;
    Object.assign(child.state, { status: 'starting', pid: proc.pid, startedAt: new Date().toISOString(), exitCode: undefined });
    for (const stream of [proc.stdout, proc.stderr]) {
      if (stream) createInterface({ input: stream }).on('line', (text) => this.line(service.name, text));
    }
    proc.on('message', (message: FromService) => this.#onMessage(child, message));
    proc.on('exit', (code, signal) => this.#onExit(child, proc, code, signal));
    this.#save();
  }

  #onMessage(child: Child, message: FromService): void {
    if (message.type === 'ready') {
      child.state.status = 'running';
      child.state.error = undefined;
    } else if (message.type === 'spend') {
      child.state.spentUsd = message.usd;
    } else if (message.type === 'reply') {
      const waiting = child.pending.get(message.id);
      child.pending.delete(message.id);
      if (message.reply) waiting?.resolve(message.reply);
      else waiting?.reject(new Error(message.error ?? 'the service failed'));
    }
    this.#save();
  }

  #onExit(child: Child, proc: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (child.process !== proc) return;
    child.process = undefined;
    for (const waiting of child.pending.values()) waiting.reject(new Error(`service ${child.service.name} exited`));
    child.pending.clear();
    const failed = code !== 0;
    Object.assign(child.state, { pid: undefined, exitCode: code, ...(failed ? { error: signal ? `killed by ${signal}` : `exited with ${code}` } : {}) });
    const policy = child.service.restart;
    if (!this.#stopping && (policy === 'always' || (policy === 'on-failure' && failed))) {
      const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** child.state.restarts);
      child.state.restarts += 1;
      child.state.status = 'restarting';
      this.line(SUPERVISOR, `${child.service.name} ${child.state.error ?? 'exited'}; restarting in ${delay / 1000}s (restart: ${policy})`);
      child.timer = setTimeout(() => this.#launch(child), delay);
    } else {
      child.state.status = this.#stopping ? 'stopped' : 'exited';
      if (!this.#stopping) this.line(SUPERVISOR, `${child.service.name} ${child.state.error ?? 'exited'}`);
    }
    this.#save();
  }

  /** Send one message to a running service and wait for its answer. */
  send(name: string, incoming: Incoming): Promise<Reply> {
    const child = this.#children.get(name);
    if (!child) return Promise.reject(new Error(`no service "${name}"`));
    if (!child.process || child.state.status !== 'running') return Promise.reject(new Error(`service "${name}" is ${child.state.status}`));
    const id = ++this.#ids;
    const proc = child.process;
    return new Promise((resolve, reject) => {
      child.pending.set(id, { resolve, reject });
      proc.send({ type: 'message', id, incoming } satisfies ToService);
    });
  }

  /** Stop every service (SIGTERM, then SIGKILL after `graceMs`) and wait for them to exit. */
  async stop(graceMs = 10_000): Promise<void> {
    this.#stopping = true;
    const exits: Promise<void>[] = [];
    for (const child of this.#children.values()) {
      clearTimeout(child.timer);
      const proc = child.process;
      if (!proc) {
        child.state.status = 'stopped';
        continue;
      }
      exits.push(
        new Promise<void>((resolve) => {
          proc.once('exit', () => resolve());
          const kill = setTimeout(() => proc.kill('SIGKILL'), graceMs);
          proc.once('exit', () => clearTimeout(kill));
          proc.kill('SIGTERM');
        }),
      );
    }
    await Promise.all(exits);
    this.#save();
  }
}
