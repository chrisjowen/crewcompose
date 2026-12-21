// A harness module for the compose tests: a fake model that numbers each session's turns and
// reports a cost, so tests can see session continuity and spend. FAKE_HARNESS_FAIL makes it fail
// to load; FAKE_HARNESS_TOKEN is printed, so the supervisor's masking can be checked.
import type { HarnessAdapter } from '../../src/adapter.ts';
import { referenceCapabilities, referenceCrew } from '../reference-adapter.ts';

export default function host(context: { service: string }) {
  if (process.env.FAKE_HARNESS_FAIL) throw new Error(`harness for ${context.service} is down`);
  if (process.env.FAKE_HARNESS_TOKEN) console.log(`using token ${process.env.FAKE_HARNESS_TOKEN}`);
  const adapter: HarnessAdapter = {
    id: 'fake',
    capabilities: referenceCapabilities,
    crew: { ...referenceCrew, native_subagents: false },
    prepare() {},
    async createSession(plan) {
      let turn = 0;
      return {
        async send(input) {
          turn += 1;
          return { text: `${plan.agent.name}#${turn}: ${input}`, costUsd: 0.01 };
        },
        async close() {},
      };
    },
  };
  return { adapter };
}
