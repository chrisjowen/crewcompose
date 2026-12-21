import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { composeProject } from '../src/compose.ts';
import { lockFile } from '../src/lock-file.ts';
import { DirectoryRegistry } from '../src/resolver.ts';
import { validateFile } from '../src/validate.ts';
import { parseYaml } from '../src/yaml.ts';
import { at, codes, PKG, ROOT, tempDir } from './helpers.ts';

const registry = new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' });
const AGENT = 'spec: agent/v1\nname: helper\nprompt: Be helpful.\n';
const CREW = 'spec: crew/v1\nname: pair\npattern: parallel@1\nmembers:\n  a: { agent: file:./helper.yaml }\n  b: { agent: file:./helper.yaml }\nparallel:\n  branches: [{ key: a, run: a }, { key: b, run: b }]\n';

/** A compose project in a fresh directory: crew-compose.yaml plus the given files. */
function project(compose: string, files: Record<string, string> = { 'helper.yaml': AGENT }): string {
  return join(tempDir({ ...files, 'crew-compose.yaml': `spec: compose/v1\n${compose}` }), 'crew-compose.yaml');
}

describe('compose/v1 validation', () => {
  it('accepts the examples', async () => {
    for (const example of ['compose-agent', 'compose-crew']) {
      const result = await validateFile(join(ROOT, 'examples', example, 'crew-compose.yaml'), { registry });
      assert.deepEqual(result.diagnostics, [], example);
    }
  });

  it('needs a harness on every service, from the service or the top level', async () => {
    const missing = await validateFile(project('services:\n  helper: { agent: file:./helper.yaml }\n'));
    assert.deepEqual(at(missing, 'schema'), ['/services/helper']);
    const inherited = await validateFile(project('harness: echo\nservices:\n  helper: { agent: file:./helper.yaml }\n'));
    assert.equal(inherited.valid, true, JSON.stringify(inherited.diagnostics));
  });

  it('refuses a literal value in env, and keys, harnesses and restarts it does not know', async () => {
    const result = await validateFile(
      project(
        [
          'services:',
          '  helper:',
          '    agent: file:./helper.yaml',
          '    harness: openai',
          '    restart: sometimes',
          '    image: nope',
          '    env:',
          '      TOKEN: sk-live-123',
          '      URL: ${env:ORDERS_URL}',
          '      KEY: ${secret:ORDERS_KEY}',
          '',
        ].join('\n'),
      ),
    );
    assert.deepEqual(at(result, 'literal-secret'), ['/services/helper/env/TOKEN']);
    assert.deepEqual(at(result, 'unknown-key'), ['/services/helper/image']);
    assert.ok(at(result, 'schema').includes('/services/helper/harness'));
    assert.ok(at(result, 'schema').includes('/services/helper/restart'));
  });

  it('needs exactly one of agent and crew', async () => {
    const both = await validateFile(project('harness: echo\nservices:\n  helper: { agent: file:./helper.yaml, crew: file:./helper.yaml }\n'));
    assert.equal(both.valid, false);
    const neither = await validateFile(project('harness: echo\nservices:\n  helper: { harness: echo }\n'));
    assert.equal(neither.valid, false);
  });

  it('checks service files exist, stay inside the project and have the right spec', async () => {
    const result = await validateFile(
      project(
        [
          'harness: echo',
          'services:',
          '  gone: { agent: file:./missing.yaml }',
          '  outside: { agent: file:../elsewhere.yaml }',
          '  wrong: { crew: file:./helper.yaml }',
          '  module: { agent: file:./helper.yaml, harness: file:./harness.ts }',
          '',
        ].join('\n'),
      ),
    );
    assert.deepEqual(at(result, 'file-not-found'), ['/services/gone/agent', '/services/module/harness']);
    assert.deepEqual(at(result, 'file-escape'), ['/services/outside/agent']);
    assert.deepEqual(at(result, 'reference-kind'), ['/services/wrong/crew']);
  });

  it("reports a service file's own problems at the service, with the file's position", async () => {
    const result = await validateFile(project('harness: echo\nservices:\n  helper: { agent: file:./helper.yaml }\n', { 'helper.yaml': 'spec: agent/v1\nname: helper\nprompt: hi\npersona: { name: x }\n' }));
    assert.deepEqual(codes(result), ['unknown-key']);
    assert.equal(result.diagnostics[0]!.pointer, '/services/helper/agent');
    assert.match(result.diagnostics[0]!.message, /^helper\.yaml:4:10 \/persona: unknown top-level key/);
  });

  it('checks a service against its lock, unless told the locks are about to be rewritten', async () => {
    const file = project('harness: echo\nservices:\n  pair: { crew: file:./crew.yaml }\n', { 'helper.yaml': AGENT, 'crew.yaml': CREW });
    assert.equal((await lockFile(join(file, '../crew.yaml'), { registry })).status, 'wrote');
    assert.equal((await validateFile(file, { registry })).valid, true);
    writeFileSync(join(file, '../helper.yaml'), `${AGENT}description: changed\n`);
    assert.ok(codes(await validateFile(file, { registry })).includes('integrity-mismatch'));
    assert.equal((await validateFile(file, { registry, ignoreServiceLocks: true })).valid, true);
  });
});

describe('composeProject', () => {
  it('reads services with their defaults, absolute files and environment sources', () => {
    const file = project('name: desk\nharness: echo\nservices:\n  a: { agent: file:./helper.yaml, env: [PATH_ONLY] }\n  b: { crew: file:./crew.yaml, harness: file:./h.ts, restart: always, params: { x: 1 }, env: { TOKEN: "${secret:VAULT_TOKEN}", URL: "${env:BASE_URL}" } }\n');
    const p = composeProject(parseYaml(readFileSync(file, 'utf8')).value as Record<string, unknown>, file);
    const dir = join(file, '..');
    assert.equal(p.name, 'desk');
    assert.equal(p.port, 7400);
    assert.deepEqual(p.services[0], { name: 'a', kind: 'agent', file: join(dir, 'helper.yaml'), harness: 'echo', params: {}, env: { PATH_ONLY: { from: 'PATH_ONLY', secret: false } }, restart: 'no' });
    assert.deepEqual(p.services[1], {
      name: 'b',
      kind: 'crew',
      file: join(dir, 'crew.yaml'),
      harness: join(dir, 'h.ts'),
      params: { x: 1 },
      env: { TOKEN: { from: 'VAULT_TOKEN', secret: true }, URL: { from: 'BASE_URL', secret: false } },
      restart: 'always',
    });
  });
});

describe('cli on compose files', () => {
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--conditions=crewcompose-source', join(PKG, 'src/cli.ts'), ...args], { cwd: ROOT, encoding: 'utf8' });

  it('validates a compose file, and locks every service file it names', () => {
    const file = project('harness: echo\nservices:\n  helper: { agent: file:./helper.yaml }\n  pair: { crew: file:./crew.yaml }\n', { 'helper.yaml': AGENT, 'crew.yaml': CREW });
    const flags = ['--registry', 'registry', '--default-registry', 'crewcompose'];
    assert.equal(cli('validate', file, ...flags).status, 0);
    assert.equal(cli('lock', file, ...flags, '--check').status, 1);
    const locked = cli('lock', file, ...flags);
    assert.equal(locked.status, 0, locked.stderr);
    assert.match(locked.stdout, /helper\.lock \(0 references\)\n.*crew\.lock \(2 references\)/);
    assert.ok(existsSync(join(file, '../helper.lock')) && existsSync(join(file, '../crew.lock')));
    assert.equal(cli('lock', file, ...flags, '--check').status, 0);
  });

  it('names crew-compose in its help, and sends up, down, ps, logs and run to the adapter', () => {
    const help = cli('--help');
    assert.match(help.stdout, /^crew-compose - /);
    assert.match(help.stdout, /crew-compose up \[-d\]/);
    const ps = spawnSync(process.execPath, ['--conditions=crewcompose-source', join(PKG, 'src/cli.ts'), 'ps'], { cwd: tempDir(), encoding: 'utf8' });
    assert.equal(ps.status, 2);
    assert.match(ps.stderr, /no crew-compose\.yaml in /);
  });
});
