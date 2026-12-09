#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { loadConfig } from './config.js';
import { applySoloNetworkDefaults } from './solo-network.js';
import { AENodeRunner } from './runner.js';
import { logger } from './logger.js';

// Last-resort handlers. Consensus, sync and gossip all catch their own errors,
// but anything that escapes those unwinds into a raw `ws.on('message')`
// listener with no catch of its own, and the default Node behaviour is to print
// a stack to stderr and exit — which in practice looked like the node
// "just stopping" with nothing useful in the log stream. These make the last
// moment diagnosable. They deliberately do NOT swallow: an unhandled throw
// means state is unknown, and a node with unknown state must not keep voting.
process.on('uncaughtException', (err) => {
  logger.error('cli', 'FATAL: uncaught exception, shutting down', err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  logger.error('cli', 'FATAL: unhandled promise rejection, shutting down', reason);
  process.exit(1);
});

const args = process.argv.slice(2);
const configPath = args.find((a) => a.startsWith('--config='))?.split('=')[1];

try {
  // A config file the operator named (--config= or AE_CONFIG_FILE) must
  // exist. loadConfig treats a missing file as "no file", which is right for
  // its callers, but here a typo in the path quietly started a private solo
  // chain instead of the network the operator meant.
  const namedConfig = configPath ?? process.env.AE_CONFIG_FILE;
  if (namedConfig && !existsSync(namedConfig)) {
    throw new Error(`Config file not found: ${resolvePath(namedConfig)}`);
  }
  const config = loadConfig(configPath);

  // No genesis file: run a private one-validator chain of our own, made on
  // first start and kept next to the database.
  const solo = applySoloNetworkDefaults(config);
  if (solo) {
    logger.info(
      'cli',
      `No network configured, so this node runs its own private one-validator chain ` +
        `(${solo.networkId}${solo.created ? ', created just now' : ''}). ` +
        `Network files: ${solo.dir}. Database: ${config.dbPath}. ` +
        'To join a real network, set AE_GENESIS_CONFIG_PATH (see docs/running-a-node.md).',
    );
  }

  // A node with no account of its own still needs a P2P name.
  if (!config.nodeId) {
    config.nodeId = config.bftLocalAccountId ?? randomBytes(16).toString('hex');
  }

  new AENodeRunner(config).start();
} catch (err) {
  logger.error('cli', 'Failed to start node', err);
  process.exit(1);
}
