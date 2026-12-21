import { readFile } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { sortDiagnostics, type Diagnostic, type DiagnosticCode } from './diagnostics.ts';
import { isObject, pointer } from './locations.ts';
import { readLockFile } from './lock-file.ts';
import { parseReference } from './reference.ts';
import { FileResolver, ResolveError } from './resolver.ts';
import { schemaIssues, validateComposeSchema } from './schemas.ts';
import { validateFile, type ValidateOptions, type ValidationResult } from './validate.ts';
import { parseYaml } from './yaml.ts';

/** The default port of the local chat page and API. */
export const DEFAULT_COMPOSE_PORT = 7400;
/** The harnesses a compose file can name without a `file:` module. */
export const BUILTIN_HARNESSES = ['echo', 'claude-agent-sdk', 'pi', 'deepagents'] as const;
export type RestartPolicy = 'no' | 'on-failure' | 'always';

/** Where one environment variable a service sees comes from. */
export interface EnvSource {
  /** The variable read from the environment `up` runs in. */
  from: string;
  /** A `${secret:...}`: its value is masked in logs. */
  secret: boolean;
}

/** One service of a compose file, its references resolved to absolute paths. */
export interface ComposeService {
  name: string;
  kind: 'agent' | 'crew';
  /** The agent or crew file, absolute. */
  file: string;
  /** A built-in harness name, or the absolute path of a harness module. */
  harness: string;
  params: Record<string, unknown>;
  /** The variables the service sees, by the name it sees; undefined when it inherits the whole environment. */
  env: Record<string, EnvSource> | undefined;
  restart: RestartPolicy;
}

/** A compose file read into the services `crew-compose up` runs. */
export interface ComposeProject {
  /** The compose file, absolute. */
  file: string;
  dir: string;
  name: string;
  port: number;
  services: ComposeService[];
}

const PLACEHOLDER = /^\$\{(secret|env):([A-Za-z_][A-Za-z0-9_]*)\}$/;

/** The file a `file:` reference names, absolute, from the compose file's directory. */
function fileOf(dir: string, ref: string): string {
  return resolve(dir, ref.slice('file:'.length));
}

/** Read the services of a valid compose document (validate it first: this trusts its shape). */
export function composeProject(doc: Record<string, unknown>, file: string): ComposeProject {
  const dir = resolve(file, '..');
  const services = Object.entries(doc.services as Record<string, Record<string, unknown>>).map(([name, s]): ComposeService => {
    const harness = String(s.harness ?? doc.harness);
    let env: Record<string, EnvSource> | undefined;
    if (Array.isArray(s.env)) env = Object.fromEntries((s.env as string[]).map((n) => [n, { from: n, secret: false }]));
    else if (isObject(s.env)) {
      env = Object.fromEntries(
        Object.entries(s.env).map(([n, v]) => {
          const m = PLACEHOLDER.exec(String(v))!;
          return [n, { from: m[2]!, secret: m[1] === 'secret' }];
        }),
      );
    }
    return {
      name,
      kind: s.agent !== undefined ? 'agent' : 'crew',
      file: fileOf(dir, String(s.agent ?? s.crew)),
      harness: harness.startsWith('file:') ? fileOf(dir, harness) : harness,
      params: isObject(s.params) ? s.params : {},
      env,
      restart: (s.restart as RestartPolicy | undefined) ?? 'no',
    };
  });
  return { file: resolve(file), dir, name: typeof doc.name === 'string' ? doc.name : basename(dir).toLowerCase(), port: typeof doc.port === 'number' ? doc.port : DEFAULT_COMPOSE_PORT, services };
}

/** Check a `file:` reference exists and stays inside the compose file's directory. */
async function checkFile(dir: string, ref: string, ptr: string, add: (code: DiagnosticCode, ptr: string, message: string) => void): Promise<boolean> {
  const parsed = parseReference(ref);
  if (!parsed.ok) {
    add(parsed.code, ptr, parsed.message);
    return false;
  }
  if (parsed.ref.scheme !== 'file') return false;
  try {
    await new FileResolver(dir).resolve(parsed.ref);
    return true;
  } catch (error) {
    if (!(error instanceof ResolveError)) throw error;
    add(error.code === 'file-escape' ? 'file-escape' : 'file-not-found', ptr, error.message);
    return false;
  }
}

/** Validate one service's agent or crew file, its diagnostics reported at the service's reference. */
async function checkServiceFile(dir: string, kind: 'agent' | 'crew', ref: string, ptr: string, options: ValidateOptions, diagnostics: Diagnostic[]): Promise<void> {
  const path = fileOf(dir, ref);
  const parsed = parseYaml(await readFile(path, 'utf8'));
  const spec = isObject(parsed.value) ? parsed.value.spec : undefined;
  const allowed = kind === 'agent' ? ['agent/v1'] : ['crew/v1', 'crew/v2'];
  if (parsed.diagnostics.length === 0 && !allowed.includes(String(spec))) {
    diagnostics.push({ code: 'reference-kind', pointer: ptr, message: `${ref} is ${spec === undefined ? 'not a spec file' : `a ${String(spec)} file`}; ${kind} needs ${allowed.join(' or ')}` });
    return;
  }
  const lock = options.ignoreServiceLocks ? undefined : readLockFile(path);
  const result = await validateFile(path, { registry: options.registry, handlers: options.handlers, lock });
  const shown = relative(dir, path) || path;
  for (const d of result.diagnostics) {
    const at = d.line !== undefined ? `${shown}:${d.line}:${d.column ?? 1}` : shown;
    diagnostics.push({ code: d.code, pointer: ptr, message: `${at} ${d.pointer || '/'}: ${d.message}` });
  }
}

/**
 * Validate a parsed compose/v1 document: its shape, that every service has a harness, that `env`
 * holds placeholders and never a value, and that every service's file exists, stays inside the
 * project, has the right spec and is itself valid (with its lock, when it has one).
 */
export async function validateCompose(doc: unknown, options: ValidateOptions = {}): Promise<ValidationResult> {
  const diagnostics: Diagnostic[] = [];
  const add = (code: DiagnosticCode, ptr: string, message: string) => diagnostics.push({ code, pointer: ptr, message });
  const result = (): ValidationResult => {
    const sorted = sortDiagnostics(diagnostics);
    return { valid: sorted.length === 0, diagnostics: sorted, extensions: [], handlersChecked: options.handlers !== undefined };
  };
  if (!validateComposeSchema(doc)) {
    for (const issue of schemaIssues(validateComposeSchema.errors)) {
      if (issue.keyword === 'oneOf' || issue.keyword === 'anyOf') continue;
      add(issue.keyword === 'additionalProperties' ? 'unknown-key' : 'schema', issue.pointer, issue.message);
    }
  }
  if (!isObject(doc) || !isObject(doc.services)) return result();
  const dir = resolve(options.baseDir ?? '.');
  if (typeof doc.harness === 'string' && doc.harness.startsWith('file:')) await checkFile(dir, doc.harness, '/harness', add);
  for (const [name, service] of Object.entries(doc.services)) {
    if (!isObject(service)) continue;
    const at = (...keys: string[]) => pointer(['services', name, ...keys]);
    if (service.harness === undefined && doc.harness === undefined) add('schema', at(), `service "${name}" needs a harness (set harness: on it, or a default at the top level)`);
    if (typeof service.harness === 'string' && service.harness.startsWith('file:')) await checkFile(dir, service.harness, at('harness'), add);
    if (isObject(service.env)) {
      for (const [variable, value] of Object.entries(service.env)) {
        if (typeof value === 'string' && !PLACEHOLDER.test(value)) {
          add('literal-secret', at('env', variable), `env values are \${secret:NAME} or \${env:NAME} placeholders, never literal values; set ${variable} in the environment (or a vault) instead`);
        }
      }
    }
    for (const kind of ['agent', 'crew'] as const) {
      const ref = service[kind];
      if (typeof ref !== 'string' || !ref.startsWith('file:')) continue;
      if (await checkFile(dir, ref, at(kind), add)) await checkServiceFile(dir, kind, ref, at(kind), options, diagnostics);
    }
  }
  return result();
}

/** The agent and crew files a compose file's services run, absolute and without repeats, for `lock`. */
export function composeServiceFiles(doc: unknown, baseDir: string): string[] {
  if (!isObject(doc) || !isObject(doc.services)) return [];
  const files = Object.values(doc.services).flatMap((s) => (isObject(s) ? [s.agent, s.crew].filter((r): r is string => typeof r === 'string' && r.startsWith('file:')) : []));
  return [...new Set(files.map((ref) => join(resolve(baseDir), ref.slice('file:'.length))))];
}
