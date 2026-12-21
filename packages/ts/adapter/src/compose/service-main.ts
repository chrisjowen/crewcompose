/**
 * The process one compose service runs in, forked by the supervisor: it starts the service and
 * answers the supervisor's messages over IPC. Its stdout is the service's log.
 */
import type { ComposeService } from 'crewcompose';
import { registryFrom, type ResolveFlags } from './options.ts';
import { ServiceRunner, type Incoming, type Reply } from './service.ts';

/** What the supervisor passes a service process (as its one argument, JSON). */
export interface ServiceLaunch {
  service: ComposeService;
  dir: string;
  stateDir: string;
  flags: ResolveFlags;
}

/** Supervisor to service. */
export type ToService = { type: 'message'; id: number; incoming: Incoming };
/** Service to supervisor. */
export type FromService =
  | { type: 'ready'; spec: string }
  | { type: 'reply'; id: number; reply?: Reply; error?: string }
  | { type: 'spend'; usd: number };

const send = (message: FromService) => process.send?.(message);
const log = (line: string) => process.stdout.write(`${line}\n`);

const launch = JSON.parse(process.argv[2] ?? '{}') as ServiceLaunch;
let runner: ServiceRunner;
try {
  runner = await ServiceRunner.start(launch.service, { dir: launch.dir, stateDir: launch.stateDir, registry: registryFrom(launch.flags), log });
} catch (error) {
  log(`failed to start: ${(error as Error).message}`);
  process.exit(1);
}

let reported = 0;
const reportSpend = () => {
  if (runner.spentUsd === reported) return;
  reported = runner.spentUsd;
  send({ type: 'spend', usd: reported });
};
// A crew/v2 crew spends on its own, as its triggers fire.
const spendTimer = setInterval(reportSpend, 2000);

process.on('message', (message: ToService) => {
  if (message.type !== 'message') return;
  runner.message(message.incoming).then(
    (reply) => send({ type: 'reply', id: message.id, reply }),
    (error: unknown) => {
      log(`error: ${(error as Error).message}`);
      send({ type: 'reply', id: message.id, error: (error as Error).message });
    },
  ).finally(reportSpend);
});

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  clearInterval(spendTimer);
  try {
    await runner.stop();
  } finally {
    process.exit(0);
  }
};
process.on('SIGTERM', () => void stop());
// Ctrl-C reaches the whole process group: the supervisor decides, and stops this process with SIGTERM.
process.on('SIGINT', () => {});
process.on('disconnect', () => void stop());
send({ type: 'ready', spec: runner.spec });
