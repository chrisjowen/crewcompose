/**
 * crew-compose: run the agents and crews a crew-compose.yaml (compose/v1) lists, each on its harness,
 * behind one supervisor with a local chat page and API. The CLI's up, down, ps, logs and run.
 */
export { createApi, type ApiTarget } from './api.ts';
export { composeMain } from './cli.ts';
export { echoAdapter, hostFor, type ComposeHost, type HarnessContext } from './harness.ts';
export { ComposeUsageError, registryFrom, type ResolveFlags } from './options.ts';
export { COMPOSE_FILES, findComposeFile, prepareProject, readProject } from './project.ts';
export { ServiceRunner, type Incoming, type Reply, type ServiceRunnerOptions } from './service.ts';
export { alive, readState, STATE_DIR, statePaths, type ComposeState, type ServiceState, type ServiceStatus, type StatePaths } from './state.ts';
export { serviceEnvironment, Supervisor, type SupervisorOptions } from './supervisor.ts';
export { detach, supervise, type SuperviseOptions } from './up.ts';
