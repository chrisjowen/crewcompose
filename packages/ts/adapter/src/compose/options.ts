import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DirectoryRegistry, parseHandlerCatalog, parseYaml, registryChainFrom, type HandlerCatalog, type RegistryResolver } from 'crewcompose';

/** The registry and handler flags `up`, `run` and the processes they start share, as given on the command line. */
export interface ResolveFlags {
  registry?: string | undefined;
  'default-registry'?: string | undefined;
  registries?: string | undefined;
  handlers?: string | undefined;
}

export class ComposeUsageError extends Error {}

/** The registry the flags name, if any. */
export function registryFrom(flags: ResolveFlags): RegistryResolver | undefined {
  if (flags.registries !== undefined) {
    if (flags.registry !== undefined || flags['default-registry'] !== undefined) throw new ComposeUsageError('--registries replaces --registry and --default-registry');
    const parsed = parseYaml(readFileSync(flags.registries, 'utf8'));
    if (parsed.diagnostics.length > 0) throw new ComposeUsageError(`${flags.registries}: ${parsed.diagnostics[0]!.message}`);
    return registryChainFrom(parsed.value, { baseDir: dirname(resolve(flags.registries)) });
  }
  if (flags.registry === undefined) {
    if (flags['default-registry'] !== undefined) throw new ComposeUsageError('--default-registry needs --registry');
    return undefined;
  }
  if (!existsSync(flags.registry)) throw new ComposeUsageError(`registry directory ${flags.registry} does not exist`);
  const defaultRegistry = flags['default-registry'];
  return new DirectoryRegistry(resolve(flags.registry), defaultRegistry !== undefined ? { defaultRegistry } : {});
}

/** The handler catalogue `--handlers` names, for validation, if any. */
export function handlersFrom(flags: ResolveFlags): HandlerCatalog | undefined {
  if (flags.handlers === undefined) return undefined;
  const parsed = parseYaml(readFileSync(flags.handlers, 'utf8'));
  if (parsed.diagnostics.length > 0) throw new ComposeUsageError(`${flags.handlers}: ${parsed.diagnostics[0]!.message}`);
  const { catalog, issues } = parseHandlerCatalog(parsed.value);
  if (!catalog) throw new ComposeUsageError(`${flags.handlers}: ${issues.map((i) => `${i.pointer || '/'} ${i.message}`).join('; ')}`);
  return catalog;
}

/** The flags as absolute paths, so a process started elsewhere reads the same files. */
export function absoluteFlags(flags: ResolveFlags): ResolveFlags {
  const abs = (path: string | undefined) => (path === undefined ? undefined : resolve(path));
  return { registry: abs(flags.registry), 'default-registry': flags['default-registry'], registries: abs(flags.registries), handlers: abs(flags.handlers) };
}
