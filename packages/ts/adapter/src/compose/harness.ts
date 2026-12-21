import { pathToFileURL } from 'node:url';
import type { ComposeService } from 'crewcompose';
import type { HarnessAdapter, ToolImplementation } from '../adapter.ts';
import { referenceCapabilities, referenceCrew } from '../conformance/reference.ts';
import type { HandlerRegistry } from '../handlers.ts';

/** What a service runs on: its harness, and the handlers and tool implementations its files name. */
export interface ComposeHost {
  adapter: HarnessAdapter;
  handlers?: HandlerRegistry | undefined;
  tools?: Record<string, ToolImplementation> | undefined;
}

/** What a harness module's exported function is called with. */
export interface HarnessContext {
  service: string;
  /** The compose file's directory. */
  dir: string;
}

/**
 * The offline harness: every turn answers with the agent's name and the message, at no cost.
 * For trying a compose file, and the chat page, without a model or a key.
 */
export function echoAdapter(): HarnessAdapter {
  return {
    id: 'echo',
    capabilities: referenceCapabilities,
    crew: { ...referenceCrew, native_subagents: false },
    prepare() {},
    async createSession(plan) {
      return {
        async send(input) {
          return { text: `${plan.agent.name}: ${input}`, costUsd: 0 };
        },
        async close() {},
      };
    },
  };
}

/** The package and class of each built-in harness that runs a real model. */
const PACKAGES: Record<string, { module: string; className: string }> = {
  'claude-agent-sdk': { module: '@crewcompose/adapter-claude-agent-sdk', className: 'ClaudeAgentSdkAdapter' },
  pi: { module: '@crewcompose/adapter-pi', className: 'PiAdapter' },
  deepagents: { module: '@crewcompose/adapter-deepagents', className: 'DeepAgentsAdapter' },
};

function isAdapter(value: unknown): value is HarnessAdapter {
  return typeof value === 'object' && value !== null && typeof (value as HarnessAdapter).createSession === 'function' && typeof (value as HarnessAdapter).id === 'string';
}

async function importModule(specifier: string, what: string): Promise<Record<string, unknown>> {
  try {
    return (await import(specifier)) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`cannot load ${what}: ${(error as Error).message}`);
  }
}

/** A harness module's export as a host: an adapter, a host, or a function returning either. */
async function hostOf(exported: unknown, context: HarnessContext, path: string): Promise<ComposeHost> {
  const value = typeof exported === 'function' ? await (exported as (c: HarnessContext) => unknown)(context) : exported;
  if (isAdapter(value)) return { adapter: value };
  if (typeof value === 'object' && value !== null && isAdapter((value as ComposeHost).adapter)) return value as ComposeHost;
  throw new Error(`${path} does not export a harness adapter or a host { adapter, handlers, tools }`);
}

/**
 * The host a service runs on. Built-in harnesses read their keys from the environment the service
 * sees (ANTHROPIC_API_KEY, OPENROUTER_API_KEY, ...), as their own SDKs do; a `file:` module's
 * default (or `host`) export builds the harness, and may bring handlers and tools.
 */
export async function hostFor(service: Pick<ComposeService, 'name' | 'harness'>, dir: string): Promise<ComposeHost> {
  if (service.harness === 'echo') return { adapter: echoAdapter() };
  const builtin = PACKAGES[service.harness];
  if (builtin) {
    const module = await importModule(builtin.module, `the ${service.harness} harness (install ${builtin.module})`);
    const Adapter = module[builtin.className] as new (options: Record<string, unknown>) => HarnessAdapter;
    return { adapter: new Adapter({ cwd: dir }) };
  }
  const module = await importModule(pathToFileURL(service.harness).href, `the harness module ${service.harness}`);
  return hostOf(module.host ?? module.default, { service: service.name, dir }, service.harness);
}
