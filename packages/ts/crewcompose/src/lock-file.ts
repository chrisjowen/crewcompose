import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import type { Diagnostic } from './diagnostics.ts';
import type { HandlerCatalog } from './handlers.ts';
import { createLock, parseLock, serializeLock, type Lock } from './lock.ts';
import type { RegistryResolver } from './resolver.ts';
import { validateDocument } from './validate.ts';
import { parseYaml } from './yaml.ts';

/**
 * The lock file sits next to its file and shares its name: config.yaml locks into config.lock, crew.yaml into crew.lock.
 * The eval lock of its `evals` suites is config.evals.lock.
 */
export function lockPathFor(configPath: string, evals = false): string {
  const absolute = resolve(configPath);
  return join(dirname(absolute), `${basename(absolute, extname(absolute))}${evals ? '.evals' : ''}.lock`);
}

/** The lock file next to a config, when there is one. Throws when it exists and does not parse. */
export function readLockFile(configPath: string, evals = false): Lock | undefined {
  const path = lockPathFor(configPath, evals);
  if (!existsSync(path)) return undefined;
  try {
    return parseLock(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`${path}: ${(error as Error).message}`);
  }
}

export interface LockFileOptions {
  registry?: RegistryResolver | undefined;
  handlers?: HandlerCatalog | undefined;
  /** Compare with the lock on disk instead of writing it. */
  check?: boolean | undefined;
  /** Re-resolve registry references to the newest matching versions. */
  update?: boolean | undefined;
  /** Lock the file's eval suites into `<base>.evals.lock` instead of its parts. */
  evals?: boolean | undefined;
}

/** What locking one file did: `invalid` carries the problems (with positions), the rest the lock file's path. */
export type LockFileResult =
  | { status: 'invalid'; diagnostics: Diagnostic[] }
  | { status: 'ok'; path: string; references: number }
  | { status: 'wrote'; path: string; references: number }
  | { status: 'unchanged'; path: string; references: number }
  | { status: 'missing'; path: string }
  | { status: 'stale'; path: string };

/**
 * Validate one agent or crew file and resolve its references into the lock file next to it
 * (`crewcompose lock`). Locked registry versions are kept unless `update` is set.
 * With `check`, nothing is written: `ok` when the lock on disk is current, `missing` or `stale` when not.
 */
export async function lockFile(file: string, options: LockFileOptions = {}): Promise<LockFileResult> {
  const evals = options.evals ?? false;
  const previous = readLockFile(file, evals);
  const parsed = parseYaml(readFileSync(file, 'utf8'));
  if (parsed.diagnostics.length > 0) return { status: 'invalid', diagnostics: parsed.diagnostics };
  const baseDir = dirname(resolve(file));
  const validation = await validateDocument(parsed.value, { baseDir, registry: options.registry, handlers: options.handlers });
  const { lock, diagnostics } = await createLock(parsed.value, { baseDir, registry: options.registry, previous, update: options.update ?? false, evals });
  const problems = [...validation.diagnostics, ...diagnostics].map((d) => {
    const pos = parsed.locate(d.pointer);
    return pos ? { ...d, line: pos.line, column: pos.column } : d;
  });
  if (problems.length > 0) return { status: 'invalid', diagnostics: problems };

  const text = serializeLock(lock);
  const path = lockPathFor(file, evals);
  const current = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  const references = Object.keys(lock.references).length;
  if (options.check) {
    if (current === undefined) return { status: 'missing', path };
    return current === text ? { status: 'ok', path, references } : { status: 'stale', path };
  }
  if (current === text) return { status: 'unchanged', path, references };
  writeFileSync(path, text);
  return { status: 'wrote', path, references };
}
