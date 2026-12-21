import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { absoluteFlags, ComposeUsageError, registryFrom, type ResolveFlags } from './options.ts';
import { findComposeFile, prepareProject, readProject } from './project.ts';
import { ServiceRunner, type Reply } from './service.ts';
import { alive, prefixer, readState, runningState, statePaths, type ComposeState } from './state.ts';
import { serviceEnvironment, SUPERVISOR } from './supervisor.ts';
import { detach, supervise } from './up.ts';

const USAGE = `crew-compose - run the agents and crews crew-compose.yaml lists, each on its harness

Usage:
  crew-compose up [-d] [service...]           validate and lock every file, start the services, serve the
                                              chat page and API on 127.0.0.1, and show their logs
  crew-compose down                           stop everything up started
  crew-compose ps [--json]                    what is running, and what it has spent
  crew-compose logs [service] [--no-follow]   follow the combined logs, or one service's
  crew-compose run <service> "message"        send one message and print the answer (through the
                                              running services when they are up, else on its own)

Options:
  -f, --file <file>           the compose file (default: crew-compose.yaml in this directory)
  -d, --detach                run in the background (up)
  --session <id>              the conversation a message belongs to (run)
  --json                      print JSON (ps, run)
  --no-follow                 print the logs so far and stop (logs)
  --registry <dir>, --default-registry <name>, --registries <file>, --handlers <file>
                              as for crew-compose validate
  -h, --help                  show this help

Keys come from the environment, or a vault that sets it (wh-vault run --only NAME -- crew-compose up),
never from the file. State, logs and spend live in .crew-compose/ next to the compose file.
`;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const colour = () => process.stdout.isTTY === true && process.env.NO_COLOR === undefined;
const out = (line: string) => process.stdout.write(`${line}\n`);
const err = (line: string) => process.stderr.write(`${line}\n`);

async function up(file: string, names: string[], values: Record<string, unknown>, flags: ResolveFlags): Promise<number> {
  const paths = statePaths(dirname(file));
  const running = runningState(paths);
  if (running) throw new ComposeUsageError(`${running.project} is already up (pid ${running.pid}, http://127.0.0.1:${running.port}/); run crew-compose down first`);
  const project = await prepareProject(file, flags, err);
  if (!project) return 1;
  const unknown = names.filter((n) => !project.services.some((s) => s.name === n));
  if (unknown.length > 0) throw new ComposeUsageError(`no service ${unknown.map((n) => `"${n}"`).join(', ')} in ${file}`);
  if (names.length > 0) project.services = project.services.filter((s) => names.includes(s.name));
  if (typeof values.port === 'string') project.port = Number(values.port);
  if (values.detach) {
    const args = ['--file', file, ...(typeof values.port === 'string' ? ['--port', values.port] : []), ...flagArgs(flags), ...names];
    const state = await detach(project, args);
    if (!state) {
      err(`${project.name} did not start; see .crew-compose/logs/supervisor.log`);
      return 1;
    }
    out(`${project.name} is up in the background: http://127.0.0.1:${state.port}/ (${plural(Object.keys(state.services).length, 'service')}, pid ${state.pid})`);
    return 0;
  }
  return supervise(project, { flags: absoluteFlags(flags), echo: out, colour: colour() });
}

function flagArgs(flags: ResolveFlags): string[] {
  return Object.entries(absoluteFlags(flags)).flatMap(([key, value]) => (value === undefined ? [] : [`--${key}`, value]));
}

/** `__supervise`: the detached supervisor `up -d` starts, after it checked and locked the files. */
async function superviseDetached(file: string, names: string[], values: Record<string, unknown>, flags: ResolveFlags): Promise<number> {
  const project = readProject(file);
  if (names.length > 0) project.services = project.services.filter((s) => names.includes(s.name));
  if (typeof values.port === 'string') project.port = Number(values.port);
  return supervise(project, { flags, colour: false });
}

async function down(file: string): Promise<number> {
  const state = runningState(statePaths(dirname(file)));
  if (!state) {
    out('nothing is running');
    return 0;
  }
  process.kill(state.pid, 'SIGTERM');
  const deadline = Date.now() + 20_000;
  while (alive(state.pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  if (alive(state.pid)) process.kill(state.pid, 'SIGKILL');
  out(`stopped ${state.project}`);
  return 0;
}

function ps(file: string, json: boolean): number {
  const state = readState(statePaths(dirname(file)));
  const up = state !== undefined && alive(state.pid);
  if (json) {
    out(JSON.stringify(up ? state : { running: false }, null, 2));
    return 0;
  }
  if (!up) {
    out('nothing is running');
    return 0;
  }
  const rows = [['NAME', 'KIND', 'HARNESS', 'STATUS', 'PID', 'RESTARTS', 'SPEND']];
  for (const [name, s] of Object.entries(state.services)) {
    rows.push([name, s.kind, s.harness, s.status + (s.error && s.status !== 'running' ? ` (${s.error})` : ''), String(s.pid ?? '-'), String(s.restarts), `$${s.spentUsd.toFixed(4)}`]);
  }
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  out(`${state.project}  http://127.0.0.1:${state.port}/  pid ${state.pid}  since ${state.startedAt}`);
  for (const row of rows) out(row.map((cell, i) => cell.padEnd(widths[i]!)).join('  ').trimEnd());
  const total = Object.values(state.services).reduce((t, s) => t + s.spentUsd, 0);
  out(`total spend $${total.toFixed(4)}`);
  return 0;
}

/** Print a log file from `offset`, colouring the combined log's prefixes; returns the new offset. */
function printFrom(path: string, offset: number, paint: ((line: string) => string) | undefined): number {
  const size = statSync(path).size;
  if (size <= offset) return size < offset ? 0 : offset;
  const fd = openSync(path, 'r');
  const buffer = Buffer.alloc(size - offset);
  readSync(fd, buffer, 0, buffer.length, offset);
  closeSync(fd);
  const text = buffer.toString('utf8');
  const end = text.lastIndexOf('\n') + 1;
  for (const line of text.slice(0, end).split('\n').slice(0, -1)) out(paint ? paint(line) : line);
  return offset + Buffer.byteLength(text.slice(0, end));
}

async function logs(file: string, service: string | undefined, follow: boolean): Promise<number> {
  const paths = statePaths(dirname(file));
  const path = service === undefined ? paths.combined : paths.log(service);
  if (!existsSync(path)) throw new ComposeUsageError(service === undefined ? 'no logs yet; run crew-compose up first' : `no logs for "${service}"`);
  let paint: ((line: string) => string) | undefined;
  const state = service === undefined && colour() ? readState(paths) : undefined;
  if (state) {
    const names = [SUPERVISOR, ...Object.keys(state.services)];
    const prefix = prefixer(names, true);
    paint = (line) => {
      const at = line.indexOf(' | ');
      return at < 0 ? line : `${prefix(line.slice(0, at).trim())}${line.slice(at + 2)}`;
    };
  }
  let offset = printFrom(path, 0, paint);
  if (!follow) return 0;
  let stopped = false;
  process.once('SIGINT', () => (stopped = true));
  while (!stopped) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    offset = printFrom(path, offset, paint);
    if (!runningState(paths)) break;
  }
  printFrom(path, offset, paint);
  return 0;
}

async function run(file: string, name: string, text: string, values: Record<string, unknown>, flags: ResolveFlags): Promise<number> {
  const session = typeof values.session === 'string' ? values.session : undefined;
  const state: ComposeState | undefined = runningState(statePaths(dirname(file)));
  let reply: Reply;
  if (state && name in state.services) {
    const response = await fetch(`http://127.0.0.1:${state.port}/api/services/${name}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, from: 'run', ...(session ? { session } : {}) }),
    });
    const body = (await response.json()) as Reply & { error?: string };
    if (!response.ok) throw new ComposeUsageError(body.error ?? `the service answered ${response.status}`);
    reply = body;
  } else {
    // Nothing is up: run the service in this process, with the environment it would get under up.
    const project = await prepareProject(file, flags, err);
    if (!project) return 1;
    const service = project.services.find((s) => s.name === name);
    if (!service) throw new ComposeUsageError(`no service "${name}" in ${file}`);
    process.env = serviceEnvironment(service, process.env, err);
    const runner = await ServiceRunner.start(service, { dir: project.dir, stateDir: statePaths(project.dir).dir, registry: registryFrom(flags), log: err });
    try {
      reply = await runner.message({ text, from: 'run', session });
      await runner.idle();
    } finally {
      await runner.stop();
    }
  }
  if (values.json) out(JSON.stringify(reply, null, 2));
  else out(reply.text);
  return reply.status === 'ok' || reply.status === 'delivered' ? 0 : 1;
}

/** `crew-compose up`, `down`, `ps`, `logs` and `run`. Returns the exit status. */
export async function composeMain(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        file: { type: 'string', short: 'f' },
        detach: { type: 'boolean', short: 'd' },
        port: { type: 'string' },
        session: { type: 'string' },
        json: { type: 'boolean' },
        'no-follow': { type: 'boolean' },
        registry: { type: 'string' },
        'default-registry': { type: 'string' },
        registries: { type: 'string' },
        handlers: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    err(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.help || command === undefined) {
    (values.help ? process.stdout : process.stderr).write(USAGE);
    return values.help ? 0 : 2;
  }
  const flags: ResolveFlags = { registry: values.registry, 'default-registry': values['default-registry'], registries: values.registries, handlers: values.handlers };
  try {
    if (values.port !== undefined && !/^\d+$/.test(values.port)) throw new ComposeUsageError('--port must be a port number');
    const file = findComposeFile(values.file);
    if (command === 'up') return await up(file, rest, values, flags);
    if (command === '__supervise') return await superviseDetached(file, rest, values, flags);
    if (command === 'down') return await down(file);
    if (command === 'ps') return ps(file, values.json ?? false);
    if (command === 'logs') {
      if (rest.length > 1) throw new ComposeUsageError('logs takes at most one service');
      return await logs(file, rest[0], !values['no-follow']);
    }
    if (command === 'run') {
      if (rest.length !== 2) throw new ComposeUsageError('run takes a service and a message: crew-compose run <service> "message"');
      return await run(file, rest[0]!, rest[1]!, values, flags);
    }
    throw new ComposeUsageError(`unknown command "${command}"`);
  } catch (error) {
    err(`crew-compose: ${(error as Error).message}`);
    return error instanceof ComposeUsageError ? 2 : 1;
  }
}
