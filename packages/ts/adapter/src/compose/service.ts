import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseYaml, type ComposeService, type RegistryResolver } from 'crewcompose';
import { createCrew, type Crew } from '../crew/runtime.ts';
import { HandlerRegistry } from '../handlers.ts';
import { createAgent, type Agent } from '../runtime.ts';
import type { AgentSession } from '../session.ts';
import { createWorkflowCrew } from '../workflow/create.ts';
import type { WorkflowCrew } from '../workflow/runtime.ts';
import { FileStateStore } from '../workflow/state.ts';
import { hostFor } from './harness.ts';

/** What a service answers to one message. */
export interface Reply {
  /** `ok`, a turn's own status (`denied`, ...), or `delivered` for a crew/v2 crew, whose workflows run on in the background. */
  status: string;
  text: string;
  costUsd: number;
}

/** A message to a service: from the chat page, `crew-compose run` or a webhook. */
export interface Incoming {
  text: string;
  /** The conversation it belongs to: an agent keeps one session per conversation. */
  session?: string | undefined;
  /** Who sent it, for a crew/v2 crew's `message` triggers (`from:` globs): `chat`, `run` or `webhook`. */
  from?: string | undefined;
  /** Structured data a webhook carried. */
  data?: unknown;
}

export interface ServiceRunnerOptions {
  /** The compose file's directory. */
  dir: string;
  /** Where a crew/v2 crew keeps its workflow state. */
  stateDir: string;
  registry?: RegistryResolver | undefined;
  /** One line of the service's log. */
  log: (line: string) => void;
}

type Running = { spec: 'agent/v1'; agent: Agent; sessions: Map<string, AgentSession> } | { spec: 'crew/v1'; crew: Crew } | { spec: 'crew/v2'; crew: WorkflowCrew };

const short = (text: string, max = 160) => (text.length > max ? `${text.slice(0, max - 1)}…` : text).replaceAll('\n', ' ');

/** One crew/v2 event as a log line: its type, where it happened, and why. */
function describeEvent(event: Record<string, unknown>): string {
  const where = ['trigger', 'workflow', 'key', 'stage', 'gate', 'command', 'verdict'].flatMap((k) => (typeof event[k] === 'string' ? [`${k === 'workflow' || k === 'key' ? '' : `${k}=`}${String(event[k])}`] : []));
  const why = typeof event.message === 'string' ? `: ${short(event.message)}` : '';
  return `${String(event.type)}${where.length > 0 ? ` ${where.join(' ')}` : ''}${why}`;
}

/** One service, started on its harness: an agent answering in sessions, a crew/v1 crew running once per message, or a crew/v2 crew running its triggers. */
export class ServiceRunner {
  readonly service: ComposeService;
  readonly #running: Running;
  readonly #log: (line: string) => void;
  #spent = 0;

  private constructor(service: ComposeService, running: Running, log: (line: string) => void) {
    this.service = service;
    this.#running = running;
    this.#log = log;
  }

  get spec(): Running['spec'] {
    return this.#running.spec;
  }

  /** What the service has spent on models since it started, in USD. */
  get spentUsd(): number {
    return this.#running.spec === 'crew/v2' ? this.#running.crew.spentUsd : this.#spent;
  }

  /**
   * Load, validate and bind the service's file on its harness, and start it: a crew/v2 crew
   * arms its schedule triggers and resumes its unfinished workflows. A guard that asks a person
   * is refused: nobody is at a compose service's terminal to answer.
   */
  static async start(service: ComposeService, options: ServiceRunnerOptions): Promise<ServiceRunner> {
    const host = await hostFor(service, options.dir);
    const handlers = host.handlers ?? new HandlerRegistry();
    const log = options.log;
    const approve = ({ event }: { event: { name: string } }) => {
      log(`refused ${event.name}: a guard asked for approval, and a compose service has nobody to ask`);
      return false;
    };
    const common = { adapter: host.adapter, handlers, tools: host.tools, registry: options.registry, approve };
    const doc = parseYaml(readFileSync(service.file, 'utf8')).value as { spec?: unknown };
    let running: Running;
    if (doc.spec === 'crew/v2') {
      const crew = await createWorkflowCrew(service.file, {
        ...common,
        params: service.params,
        store: new FileStateStore(join(options.stateDir, 'workflows', service.name)),
        onEvent: (event) => log(describeEvent(event)),
      });
      await crew.start();
      running = { spec: 'crew/v2', crew };
    } else if (doc.spec === 'crew/v1') {
      if (Object.keys(service.params).length > 0) log('note: a crew/v1 crew takes no params; they are ignored');
      running = { spec: 'crew/v1', crew: await createCrew(service.file, common) };
    } else {
      running = { spec: 'agent/v1', agent: await createAgent(service.file, common), sessions: new Map() };
    }
    log(`started ${running.spec} ${service.file.slice(options.dir.length + 1)} on ${host.adapter.id}`);
    return new ServiceRunner(service, running, log);
  }

  /** Send the service one message and wait for its answer. */
  async message(incoming: Incoming): Promise<Reply> {
    const from = incoming.from ?? 'chat';
    this.#log(`${from} > ${short(incoming.text)}`);
    const reply = await this.#answer(incoming, from);
    this.#spent += reply.costUsd;
    this.#log(`${from} < [${reply.status}] ${short(reply.text)}`);
    return reply;
  }

  async #answer(incoming: Incoming, from: string): Promise<Reply> {
    const running = this.#running;
    if (running.spec === 'crew/v2') {
      const before = running.crew.spentUsd;
      await running.crew.deliver({ from, text: incoming.text, ...(incoming.data !== undefined ? { data: incoming.data } : {}) });
      const triggers = running.crew.definition.triggers.filter((t) => t.on === 'message').length;
      return { status: 'delivered', text: `delivered to ${running.crew.definition.name}'s ${triggers} message trigger${triggers === 1 ? '' : 's'}`, costUsd: running.crew.spentUsd - before };
    }
    if (running.spec === 'crew/v1') {
      const result = await running.crew.run(incoming.text);
      return { status: result.status, text: result.text, costUsd: result.costUsd };
    }
    const key = incoming.session ?? 'default';
    let session = running.sessions.get(key);
    if (!session) {
      session = await running.agent.startSession({ params: this.service.params });
      running.sessions.set(key, session);
    }
    const turn = await session.turn(incoming.text);
    if (turn.status !== 'ok') return { status: turn.status, text: turn.reason, costUsd: 0 };
    if (turn.ended) running.sessions.delete(key);
    return { status: 'ok', text: turn.text, costUsd: turn.costUsd ?? 0 };
  }

  /** Wait until a crew/v2 crew has no workflow running in this process (other services answer before they return). */
  async idle(): Promise<void> {
    if (this.#running.spec === 'crew/v2') await this.#running.crew.idle();
  }

  /** Stop: end every session, or stop the crew where it is (a crew/v2 crew resumes on the next start). */
  async stop(): Promise<void> {
    const running = this.#running;
    if (running.spec === 'crew/v2') await running.crew.stop();
    else if (running.spec === 'crew/v1') await running.crew.close();
    else await Promise.allSettled([...running.sessions.values()].map((s) => s.close()));
  }
}
