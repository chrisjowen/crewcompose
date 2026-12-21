import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { composeProject, composeServiceFiles, lockFile, parseYaml, validateFile, type ComposeProject, type Diagnostic } from 'crewcompose';
import { ComposeUsageError, handlersFrom, registryFrom, type ResolveFlags } from './options.ts';

/** The names `up` looks for in the current directory, in order. */
export const COMPOSE_FILES = ['crew-compose.yaml', 'crew-compose.yml'];

/** The compose file: the one `--file` names, or crew-compose.yaml in the directory. */
export function findComposeFile(file: string | undefined, cwd = process.cwd()): string {
  if (file !== undefined) {
    if (!existsSync(file)) throw new ComposeUsageError(`${file} does not exist`);
    return resolve(file);
  }
  const found = COMPOSE_FILES.map((name) => resolve(cwd, name)).find((path) => existsSync(path));
  if (!found) throw new ComposeUsageError(`no ${COMPOSE_FILES[0]} in ${cwd} (pass --file to name one)`);
  return found;
}

function formatDiagnostic(file: string, d: Diagnostic): string {
  const at = d.line !== undefined ? `${file}:${d.line}:${d.column ?? 1}` : file;
  return `${at}: error [${d.code}] ${d.pointer || '/'}: ${d.message}`;
}

/** The project, without checking it again: for a process `up` started after it did. */
export function readProject(file: string): ComposeProject {
  return composeProject(parseYaml(readFileSync(file, 'utf8')).value as Record<string, unknown>, file);
}

/**
 * Validate a compose file and every service's file, then lock each service's file (writing its
 * lock when it changed, keeping locked registry versions). Returns the project, or undefined after
 * printing the problems to `report`.
 */
export async function prepareProject(file: string, flags: ResolveFlags, report: (line: string) => void): Promise<ComposeProject | undefined> {
  const registry = registryFrom(flags);
  const handlers = handlersFrom(flags);
  const shown = relative(process.cwd(), file) || file;
  // The services' files are checked without their old locks: they are locked again just below.
  const result = await validateFile(file, { registry, handlers, ignoreServiceLocks: true });
  if (!result.valid) {
    for (const d of result.diagnostics) report(formatDiagnostic(shown, d));
    return undefined;
  }
  const doc = parseYaml(readFileSync(file, 'utf8')).value as Record<string, unknown>;
  if (doc.spec !== 'compose/v1') {
    report(`${shown}: error [schema] /spec: a compose file is spec: compose/v1`);
    return undefined;
  }
  let ok = true;
  for (const target of composeServiceFiles(doc, resolve(file, '..'))) {
    const locked = await lockFile(target, { registry, handlers });
    const name = relative(process.cwd(), target) || target;
    if (locked.status === 'invalid') {
      for (const d of locked.diagnostics) report(formatDiagnostic(name, d));
      ok = false;
    } else if (locked.status === 'wrote') {
      report(`locked ${relative(process.cwd(), locked.path)} (${locked.references} references)`);
    }
  }
  return ok ? composeProject(doc, file) : undefined;
}
