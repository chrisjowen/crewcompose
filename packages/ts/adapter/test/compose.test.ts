import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { composeProject, parseYaml, type ComposeProject, type ComposeService } from 'crewcompose';
import { createApi } from '../src/compose/api.ts';
import { ServiceRunner } from '../src/compose/service.ts';
import { readState, statePaths } from '../src/compose/state.ts';
import { serviceEnvironment, type Supervisor } from '../src/compose/supervisor.ts';
import { FileStateStore } from '../src/workflow/state.ts';
import { supervise } from '../src/compose/up.ts';
import { registry, tempDir } from './helpers.ts';

const HARNESS = pathToFileURL(fileURLToPath(new URL('./fixtures/compose-harness.ts', import.meta.url))).href;
const MAIN = fileURLToPath(new URL('../src/compose/main.ts', import.meta.url));
const AGENT = 'spec: agent/v1\nname: helper\nprompt: Be helpful.\n';
const RELEASE = `spec: crew/v2
name: release
pattern: supervisor@1
members:
  writer: { agent: file:./helper.yaml }
triggers:
  - { id: ask, on: message, from: [chat, webhook], start: workflow:ship, input: { name: "{{trigger.text}}" } }
commands:
  none: { run: cat, args: [items.json], output: json }
supervisor:
  intake: { do: command:none }
  dispatch: { start: workflow:ship, key: "{{item}}", input: { name: "{{item}}" } }
workflows:
  ship:
    key: "{{input.name}}"
    stages:
      - { id: notes, do: agent:writer, prompt: "Notes for {{input.name}}", as: notes }
    output: "{{notes.text}}"
`;

/** A compose project in a fresh directory, with the fake harness module beside it. */
function projectOf(compose: string, files: Record<string, string> = {}): ComposeProject {
  const dir = tempDir({ 'helper.yaml': AGENT, 'harness.mjs': `export { default } from ${JSON.stringify(HARNESS)};\n`, ...files, 'crew-compose.yaml': `spec: compose/v1\n${compose}` });
  const file = join(dir, 'crew-compose.yaml');
  return composeProject(parseYaml(readFileSync(file, 'utf8')).value as Record<string, unknown>, file);
}

const quiet = () => {};
const until = async (check: () => boolean, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

describe('serviceEnvironment', () => {
  const service = (env: ComposeService['env']): ComposeService => ({ name: 's', kind: 'agent', file: '/x', harness: 'echo', params: {}, env, restart: 'no' });

  it('passes the whole environment when env is absent', () => {
    assert.deepEqual(serviceEnvironment(service(undefined), { A: '1', PATH: '/bin' }, quiet), { A: '1', PATH: '/bin' });
  });

  it('passes only the base variables and what env lists, renamed from where it reads them', () => {
    const warnings: string[] = [];
    const env = serviceEnvironment(
      service({ TOKEN: { from: 'VAULT_TOKEN', secret: true }, URL: { from: 'URL', secret: false }, GONE: { from: 'NOT_SET', secret: false } }),
      { PATH: '/bin', HOME: '/home/me', VAULT_TOKEN: 't0ken', URL: 'https://x', OTHER: 'leak' },
      (line) => warnings.push(line),
    );
    assert.deepEqual(env, { PATH: '/bin', HOME: '/home/me', TOKEN: 't0ken', URL: 'https://x' });
    assert.deepEqual(warnings, ['NOT_SET is not set in the environment, so GONE is not passed (export it, or run under your vault)']);
  });
});

describe('ServiceRunner', () => {
  it('keeps one agent session per conversation, and adds up what the turns cost', async () => {
    const project = projectOf('services:\n  helper: { agent: file:./helper.yaml, harness: file:./harness.mjs }\n');
    const lines: string[] = [];
    const runner = await ServiceRunner.start(project.services[0]!, { dir: project.dir, stateDir: join(project.dir, '.crew-compose'), log: (l) => lines.push(l) });
    assert.equal((await runner.message({ text: 'hi', session: 'a' })).text, 'helper#1: hi');
    assert.equal((await runner.message({ text: 'again', session: 'a' })).text, 'helper#2: again');
    assert.deepEqual(await runner.message({ text: 'hello', session: 'b' }), { status: 'ok', text: 'helper#1: hello', costUsd: 0.01 });
    assert.equal(Math.round(runner.spentUsd * 100), 3);
    await runner.stop();
    assert.ok(lines.includes('chat > hi') && lines.includes('chat < [ok] helper#1: hi'), lines.join('\n'));
  });

  it("delivers a message to a crew/v2 crew's message triggers and runs the workflow it starts", async () => {
    const project = projectOf('services:\n  release: { crew: file:./crew.yaml, harness: file:./harness.mjs }\n', { 'crew.yaml': RELEASE, 'items.json': '[]' });
    const lines: string[] = [];
    const runner = await ServiceRunner.start(project.services[0]!, { dir: project.dir, stateDir: join(project.dir, '.crew-compose'), registry, log: (l) => lines.push(l) });
    const reply = await runner.message({ text: 'v1.2.0', from: 'webhook' });
    assert.equal(reply.status, 'delivered');
    await runner.idle();
    await runner.stop();
    assert.ok(lines.some((l) => l.startsWith('workflow_end ship v1.2.0')), lines.join('\n'));
    const record = await new FileStateStore(join(project.dir, '.crew-compose/workflows/release')).load('ship', 'v1.2.0');
    assert.deepEqual([record?.status, record?.output], ['done', 'helper#1: Notes for v1.2.0']);
  });
});

describe('the compose API', () => {
  const target = {
    snapshot: () => ({ project: 'p', file: '/f', pid: 1, port: 0, startedAt: '', ready: true, services: { helper: { kind: 'agent', harness: 'echo', status: 'running' as const, restarts: 0, spentUsd: 0 } } }),
    send: async (name: string, incoming: { text: string; from?: string | undefined; data?: unknown }) => ({ status: 'ok', text: `${name} got ${incoming.from}:${incoming.text}${incoming.data ? ` ${JSON.stringify(incoming.data)}` : ''}`, costUsd: 0 }),
  };

  it('serves the chat page, the state, messages and webhooks', async (t) => {
    const server = createApi(target).listen(0, '127.0.0.1');
    t.after(() => server.close());
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    assert.match(await (await fetch(`${base}/`)).text(), /<title>p · crew-compose<\/title>/);
    assert.equal(((await (await fetch(`${base}/api/services`)).json()) as { project: string }).project, 'p');
    const post = (path: string, body: string) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.deepEqual(await (await post('/api/services/helper/messages', '{"text":"hi"}')).json(), { status: 'ok', text: 'helper got chat:hi', costUsd: 0 });
    assert.equal(((await (await post('/api/services/helper/webhook', '{"ref":"main"}')).json()) as { text: string }).text, 'helper got webhook:{"ref":"main"} {"ref":"main"}');
    assert.equal((await post('/api/services/helper/messages', '{}')).status, 400);
    assert.equal((await post('/api/services/nobody/messages', '{"text":"hi"}')).status, 404);
    assert.equal((await fetch(`${base}/api/services/helper/messages`)).status, 405);
  });

  it('refuses a request addressed to another host name, as DNS rebinding would send', async (t) => {
    const server = createApi(target).listen(0, '127.0.0.1');
    t.after(() => server.close());
    await new Promise((resolve) => server.once('listening', resolve));
    const port = (server.address() as { port: number }).port;
    const status = await new Promise<number>((resolve, reject) => {
      request({ host: '127.0.0.1', port, path: '/api/services', headers: { host: `attacker.example:${port}` } }, (res) => resolve(res.statusCode ?? 0)).on('error', reject).end();
    });
    assert.equal(status, 403);
  });
});

describe('supervise', () => {
  it('runs each service in its own process, restarts a failing one, keeps logs and masks secrets', async () => {
    process.env.COMPOSE_TEST_TOKEN = 'tok-1234567890';
    process.env.COMPOSE_TEST_FAIL = '1';
    const project = projectOf(
      [
        'port: 7400',
        'harness: file:./harness.mjs',
        'services:',
        '  helper: { agent: file:./helper.yaml, env: { FAKE_HARNESS_TOKEN: "${secret:COMPOSE_TEST_TOKEN}" } }',
        '  flaky: { agent: file:./helper.yaml, env: { FAKE_HARNESS_FAIL: "${env:COMPOSE_TEST_FAIL}" }, restart: on-failure }',
        '',
      ].join('\n'),
    );
    project.port = 0;
    let done!: () => void;
    const stop = new Promise<void>((resolve) => (done = resolve));
    let supervisor!: Supervisor;
    const echoed: string[] = [];
    const running = supervise(project, { flags: {}, colour: false, echo: (l) => echoed.push(l), until: stop, onReady: (s) => (supervisor = s) });
    const paths = statePaths(project.dir);
    try {
      await until(() => readState(paths)?.services.helper?.status === 'running');
      assert.equal((await supervisor.send('helper', { text: 'hello' })).text, 'helper#1: hello');
      await until(() => (readState(paths)?.services.helper?.spentUsd ?? 0) > 0);
      await until(() => (readState(paths)?.services.flaky?.restarts ?? 0) >= 1, 15_000);
      await assert.rejects(supervisor.send('flaky', { text: 'hi' }), /service "flaky" is (restarting|starting|exited)/);
    } finally {
      done();
      assert.equal(await running, 0);
      delete process.env.COMPOSE_TEST_TOKEN;
      delete process.env.COMPOSE_TEST_FAIL;
    }
    const helperLog = readFileSync(paths.log('helper'), 'utf8');
    assert.match(helperLog, /using token \*\*\*/);
    assert.doesNotMatch(helperLog + readFileSync(paths.combined, 'utf8') + echoed.join('\n'), /tok-1234567890/);
    assert.match(readFileSync(paths.log('flaky'), 'utf8'), /failed to start: harness for flaky is down/);
    assert.match(echoed.join('\n'), /^compose \| flaky exited with 1; restarting in 1s \(restart: on-failure\)$/m);
    const final = readState(paths)!;
    assert.deepEqual([final.services.helper!.status, final.services.flaky!.status], ['stopped', 'stopped']);
  });
});

describe('crew-compose up -d, ps, run, logs and down', () => {
  it('runs a project in the background and drives it from the command line', () => {
    const project = projectOf('name: desk\nharness: echo\nservices:\n  helper: { agent: file:./helper.yaml }\n');
    const cli = (...args: string[]) => spawnSync(process.execPath, ['--conditions=crewcompose-source', MAIN, ...args], { cwd: project.dir, encoding: 'utf8', timeout: 60_000 });
    const up = cli('up', '-d', '--port', '0');
    try {
      assert.equal(up.status, 0, up.stderr);
      assert.match(up.stdout, /^desk is up in the background: http:\/\/127\.0\.0\.1:\d+\/ \(1 service, pid \d+\)$/m);
      assert.match(up.stderr, /locked helper\.lock/);
      assert.equal(cli('up', '-d').status, 2);
      const run = cli('run', 'helper', 'where is my order?');
      assert.equal(run.stdout, 'helper: where is my order?\n');
      const ps = cli('ps');
      assert.match(ps.stdout, /^helper +agent +echo +running +\d+ +0 +\$0\.0000$/m);
      const logs = cli('logs', '--no-follow');
      assert.match(logs.stdout, /^helper \| run < \[ok\] helper: where is my order\?$/m);
      assert.match(cli('logs', 'helper', '--no-follow').stdout, /^started agent\/v1 helper\.yaml on echo$/m);
    } finally {
      assert.match(cli('down').stdout, /^stopped desk$/m);
    }
    assert.equal(cli('ps').stdout, 'nothing is running\n');
    // Nothing is up: run starts the service on its own.
    const alone = cli('run', 'helper', 'hi there', '--json');
    assert.deepEqual(JSON.parse(alone.stdout), { status: 'ok', text: 'helper: hi there', costUsd: 0 });
    assert.equal(cli('run', 'nobody', 'hi').status, 2);
    assert.match(cli('nonsense').stderr, /unknown command "nonsense"/);
  });
});
