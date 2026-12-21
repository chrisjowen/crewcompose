import { spawn } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import { once } from 'node:events';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ComposeProject } from 'crewcompose';
import { createApi } from './api.ts';
import type { ResolveFlags } from './options.ts';
import { alive, readState, statePaths, type ComposeState } from './state.ts';
import { SUPERVISOR, Supervisor } from './supervisor.ts';

export interface SuperviseOptions {
  flags: ResolveFlags;
  /** The terminal, for `up` in the foreground; a detached supervisor only writes its log files. */
  echo?: ((line: string) => void) | undefined;
  colour: boolean;
  /** Stop when this resolves (tests); by default on SIGINT or SIGTERM. */
  until?: Promise<unknown> | undefined;
  /** Called once the API listens and every service has been started. */
  onReady?: ((supervisor: Supervisor) => void) | undefined;
}

/** Run a project until stopped: the API on 127.0.0.1, every service in its own process. Returns the exit status. */
export async function supervise(project: ComposeProject, options: SuperviseOptions): Promise<number> {
  const paths = statePaths(project.dir);
  const supervisor = new Supervisor(project, { paths, flags: options.flags, echo: options.echo, colour: options.colour });
  const server = createApi(supervisor);
  server.listen(project.port, '127.0.0.1');
  try {
    await once(server, 'listening');
  } catch (error) {
    supervisor.line(SUPERVISOR, `cannot serve the API on 127.0.0.1:${project.port}: ${(error as Error).message}`);
    return 1;
  }
  const address = server.address();
  supervisor.port = typeof address === 'object' && address ? address.port : project.port;
  supervisor.start();
  supervisor.line(SUPERVISOR, `${project.name} is up: chat and API on http://127.0.0.1:${supervisor.port}/`);
  options.onReady?.(supervisor);

  const stop =
    options.until ??
    new Promise<void>((resolve) => {
      process.once('SIGINT', () => resolve());
      process.once('SIGTERM', () => resolve());
    });
  await stop;
  supervisor.line(SUPERVISOR, `stopping ${project.name}`);
  await supervisor.stop();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  supervisor.line(SUPERVISOR, `${project.name} stopped`);
  return 0;
}

/** This module's CLI entry, for starting a detached supervisor. */
function mainEntry(): string {
  return fileURLToPath(new URL(`./main${extname(fileURLToPath(import.meta.url))}`, import.meta.url));
}

/**
 * Start the supervisor in the background (`up -d`) and wait until its services have started.
 * Its own output goes to .crew-compose/logs/supervisor.log.
 */
export async function detach(project: ComposeProject, args: string[], timeoutMs = 30_000): Promise<ComposeState | undefined> {
  const paths = statePaths(project.dir);
  mkdirSync(paths.logs, { recursive: true });
  const out = openSync(join(paths.logs, 'supervisor.log'), 'a');
  const child = spawn(process.execPath, [...process.execArgv, mainEntry(), '__supervise', ...args], { cwd: project.dir, detached: true, stdio: ['ignore', out, out] });
  child.unref();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = readState(paths);
    if (state && state.pid === child.pid && state.ready) return state;
    if (!alive(child.pid)) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return undefined;
}
