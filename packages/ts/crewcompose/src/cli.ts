#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Diagnostic } from './diagnostics.ts';
import { parseHandlerCatalog, type HandlerCatalog } from './handlers.ts';
import { composeServiceFiles } from './compose.ts';
import { isObject } from './locations.ts';
import { lockFile, readLockFile } from './lock-file.ts';
import type { Lock } from './lock.ts';
import { registryChainFrom } from './registry-chain.ts';
import { DirectoryRegistry, type RegistryResolver } from './resolver.ts';
import { effectiveSet, type EffectiveEntry } from './secret-set.ts';
import { validateFile, type ValidationResult } from './validate.ts';
import { parseYaml } from './yaml.ts';

const USAGE = `crew-compose - run agents and crews together from crew-compose.yaml, and validate, lock and evaluate
agent/v1, crew/v1, crew/v2, evals/v1 and compose/v1 files

Usage:
  crew-compose up [-d] [service...]           validate, lock and start crew-compose.yaml's services
  crew-compose down                           stop everything up started
  crew-compose ps                             what is running, and its spend
  crew-compose logs [service] [--no-follow]   follow the combined logs, or one service's
  crew-compose run <service> "message"        send one message and print the answer
  crew-compose validate <config.yaml | crew.yaml | evals.yaml | crew-compose.yaml>... [options]
  crew-compose lock <config.yaml | crew.yaml | crew-compose.yaml> [options] [--check | --update] [--evals]
  crew-compose eval <config.yaml | crew.yaml> [eval options]   (needs @crewcompose/adapter; see crew-compose eval --help)
  crew-compose secrets <config.yaml | crew.yaml> [options]   the secrets and environment to provision

up, down, ps, logs and run need @crewcompose/adapter; see crew-compose up --help.
The CLI also answers to crewcompose and, for one release, agentspec.

Options:
  --registry <dir>          stub registry directory (<kind>/<registry>/<name>/<version>/)
  --default-registry <name> registry for bare references such as persona@1 or committee@1
  --registries <file>       registries file mapping registry names to directories and remote
                            registries (tokens named as secrets, read from the environment)
  --handlers <file>         handlers/v1 catalogue of the runtime's hook/guard handlers
  --json                    print results as JSON (validate, secrets)
  --check                   fail if the lock file is missing or out of date (lock)
  --update                  re-resolve registry references to the newest matching versions (lock)
  --evals                   lock the file's eval suites into <base>.evals.lock instead of its parts (lock)
  -h, --help                show this help

Exit status: 0 valid, 1 invalid, 2 usage or input error.
`;

class UsageError extends Error {}

const COMPOSE_COMMANDS: ReadonlySet<string> = new Set(['up', 'down', 'ps', 'logs', 'run']);

interface Options {
  registry?: string | undefined;
  'default-registry'?: string | undefined;
  registries?: string | undefined;
  handlers?: string | undefined;
  json?: boolean | undefined;
  check?: boolean | undefined;
  update?: boolean | undefined;
  evals?: boolean | undefined;
  help?: boolean | undefined;
}

function registryFrom(options: Options): RegistryResolver | undefined {
  if (options.registries !== undefined) {
    if (options.registry !== undefined || options['default-registry'] !== undefined) {
      throw new UsageError('--registries replaces --registry and --default-registry (set `default:` in the registries file)');
    }
    const parsed = parseYaml(readText(options.registries));
    if (parsed.diagnostics.length > 0) throw new UsageError(`${options.registries}: ${parsed.diagnostics[0]!.message}`);
    try {
      return registryChainFrom(parsed.value, { baseDir: dirname(resolve(options.registries)) });
    } catch (error) {
      throw new UsageError(`${options.registries}: ${(error as Error).message}`);
    }
  }
  if (options.registry === undefined) {
    if (options['default-registry'] !== undefined) throw new UsageError('--default-registry needs --registry');
    return undefined;
  }
  const root = resolve(options.registry);
  if (!existsSync(root)) throw new UsageError(`registry directory ${options.registry} does not exist`);
  const defaultRegistry = options['default-registry'];
  return new DirectoryRegistry(root, defaultRegistry !== undefined ? { defaultRegistry } : {});
}

function handlersFrom(options: Options): HandlerCatalog | undefined {
  if (options.handlers === undefined) return undefined;
  const parsed = parseYaml(readText(options.handlers));
  if (parsed.diagnostics.length > 0) throw new UsageError(`${options.handlers}: ${parsed.diagnostics[0]!.message}`);
  const { catalog, issues } = parseHandlerCatalog(parsed.value);
  if (!catalog) throw new UsageError(`${options.handlers}: ${issues.map((i) => `${i.pointer || '/'} ${i.message}`).join('; ')}`);
  return catalog;
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw new UsageError(`cannot read ${path}: ${(error as Error).message}`);
  }
}

function readLock(configPath: string, evals = false): Lock | undefined {
  try {
    return readLockFile(configPath, evals);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

function formatDiagnostic(file: string, d: Diagnostic): string {
  const at = d.line !== undefined ? `${file}:${d.line}:${d.column ?? 1}` : file;
  return `${at}: error [${d.code}] ${d.pointer || '/'}: ${d.message}`;
}

async function runValidate(files: string[], options: Options): Promise<number> {
  if (files.length === 0) throw new UsageError('validate needs at least one config file');
  const registry = registryFrom(options);
  const handlers = handlersFrom(options);
  const results: { file: string; result: ValidationResult }[] = [];
  for (const file of files) {
    readText(file);
    results.push({ file, result: await validateFile(file, { registry, handlers, lock: readLock(file), evalsLock: readLock(file, true) }) });
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(results.map(({ file, result }) => ({ file, ...result })), null, 2)}\n`);
  } else {
    for (const { file, result } of results) {
      if (result.valid) process.stdout.write(`ok ${file}\n`);
      for (const d of result.diagnostics) process.stdout.write(`${formatDiagnostic(file, d)}\n`);
      const derived = Object.keys(result.declarations?.secrets ?? {});
      if (result.declarations && !result.declarations.declared && derived.length > 0) {
        process.stdout.write(`note: ${file} does not declare its secrets; derived from its placeholders: ${derived.sort().join(', ')}\n`);
      }
    }
    if (!handlers) process.stdout.write('note: handler names were not checked; pass --handlers to check them\n');
  }
  return results.every(({ result }) => result.valid) ? 0 : 1;
}

async function runLock(files: string[], options: Options): Promise<number> {
  if (files.length !== 1) throw new UsageError('lock takes exactly one config file');
  if (options.check && options.update) throw new UsageError('--check and --update cannot be combined');
  const file = files[0]!;
  const parsed = parseYaml(readText(file));
  // A compose file locks every agent and crew file its services run.
  const targets = isObject(parsed.value) && parsed.value.spec === 'compose/v1' ? composeServiceFiles(parsed.value, dirname(resolve(file))) : [file];
  const registry = registryFrom(options);
  const handlers = handlersFrom(options);
  let status = 0;
  for (const target of targets) {
    readText(target);
    readLock(target, options.evals);
    const result = await lockFile(target, { registry, handlers, check: options.check, update: options.update, evals: options.evals });
    if (result.status === 'invalid') {
      for (const d of result.diagnostics) process.stderr.write(`${formatDiagnostic(target, d)}\n`);
      status = 1;
    } else if (result.status === 'missing' || result.status === 'stale') {
      process.stderr.write(`${result.path} is ${result.status === 'missing' ? 'missing' : 'out of date'}; run crew-compose lock ${target}\n`);
      status = 1;
    } else if (result.status === 'ok') {
      process.stdout.write(`ok ${result.path}\n`);
    } else {
      process.stdout.write(`wrote ${result.path} (${result.references} references)\n`);
    }
  }
  return status;
}

/**
 * `crew-compose up`, `down`, `ps`, `logs` and `run` start and drive agents on their harnesses, so,
 * like `eval`, they need the adapter core, which the validator only loads when asked.
 */
async function runCompose(argv: string[]): Promise<number> {
  const module = '@crewcompose/adapter/compose';
  let compose: { composeMain(argv: string[]): Promise<number> };
  try {
    compose = (await import(module)) as typeof compose;
  } catch (error) {
    process.stderr.write(`crew-compose: ${argv[0]} needs the @crewcompose/adapter package (${(error as Error).message})\n`);
    return 2;
  }
  return compose.composeMain(argv);
}

/**
 * `crew-compose eval` runs a file's eval suites (EVALS_SPEC.md §8). Running agents needs the harness
 * adapter core, so the validator only loads it when asked, keeping its own dependencies light.
 */
async function runEval(argv: string[]): Promise<number> {
  const module = '@crewcompose/adapter/evals';
  let evals: { evalMain(argv: string[]): Promise<number> };
  try {
    evals = (await import(module)) as typeof evals;
  } catch (error) {
    process.stderr.write(`crew-compose: eval needs the @crewcompose/adapter package (${(error as Error).message})\n`);
    return 2;
  }
  return evals.evalMain(argv);
}

function formatEntries(title: string, entries: Record<string, EffectiveEntry>, secret: boolean): string[] {
  const names = Object.keys(entries).sort();
  if (names.length === 0) return [`${title}: none`];
  return [
    `${title}:`,
    ...names.map((name) => {
      const e = entries[name]!;
      const need = secret ? (e.optional ? 'optional' : 'required') : e.default !== undefined ? `default ${JSON.stringify(e.default)}` : e.optional ? 'optional' : 'required';
      return `  ${name}  ${need}${e.users.length > 0 ? `  used by ${e.users.join(', ')}` : ''}`;
    }),
  ];
}

async function runSecrets(files: string[], options: Options): Promise<number> {
  if (files.length !== 1) throw new UsageError('secrets takes exactly one config file');
  const file = files[0]!;
  readText(file);
  const set = await effectiveSet(file, { registry: registryFrom(options), handlers: handlersFrom(options), lock: readLock(file) });
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ file, ...set }, null, 2)}\n`);
  } else {
    const lines = [...formatEntries('secrets', set.secrets, true), ...formatEntries('environment', set.environment, false)];
    if (!set.declared) lines.push('note: secrets are undeclared in at least one file; the set above is derived from its placeholders');
    for (const d of set.diagnostics) lines.push(formatDiagnostic(file, d));
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return set.diagnostics.length === 0 ? 0 : 1;
}

async function main(argv: string[]): Promise<number> {
  if (argv[0] === 'eval') return runEval(argv.slice(1));
  if (argv[0] !== undefined && COMPOSE_COMMANDS.has(argv[0])) return runCompose(argv);
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        registry: { type: 'string' },
        'default-registry': { type: 'string' },
        registries: { type: 'string' },
        handlers: { type: 'string' },
        json: { type: 'boolean' },
        check: { type: 'boolean' },
        update: { type: 'boolean' },
        evals: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...files] = positionals;
  if (values.help || command === undefined) {
    (values.help ? process.stdout : process.stderr).write(USAGE);
    return values.help ? 0 : 2;
  }
  try {
    if (command === 'validate') return await runValidate(files, values);
    if (command === 'lock') return await runLock(files, values);
    if (command === 'secrets') return await runSecrets(files, values);
    throw new UsageError(`unknown command "${command}"`);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`crew-compose: ${error.message}\n`);
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
