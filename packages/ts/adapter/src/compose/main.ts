#!/usr/bin/env node
// The compose CLI on its own; a detached supervisor (`up -d`) is started through it.
import { composeMain } from './cli.ts';

process.exitCode = await composeMain(process.argv.slice(2));
