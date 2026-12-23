/**
 * Prisma client factory with read-replica routing.
 * Exports a proxy Prisma instance that routes read operations to replicas.
 */
import { PrismaClient } from '@prisma/client';
import { attachConnectionMonitoring } from '../lib/connectionMonitor.js';
import { attachRetryMiddleware, isRetryableError } from '../lib/retryUtils.js';
import { createModuleLogger } from './logger.js';

const log = createModuleLogger('config.prismaClient');

const replicaUrls = (process.env.READ_REPLICA_URLS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const primaryUrl = process.env.DATABASE_URL;

function createClientFor(url) {
  const client = new PrismaClient({ datasources: url ? { db: { url } } : undefined });
  attachConnectionMonitoring(client);
  attachRetryMiddleware(client);
  return client;
}

const primary = createClientFor(primaryUrl);
const replicas = replicaUrls.length ? replicaUrls.map(createClientFor) : [];

const READ_OPS = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'findUnique',
  'findUniqueOrThrow',
  'count',
  'aggregate',
  'groupBy',
]);

/**
 * Build a router that sends reads to replicas and writes to the primary.
 *
 * Governance/recovery behaviour:
 * - Writes (dispute, approval, policy, audit records) always go to the primary
 *   and are never retried against another client, so no write is duplicated or lost.
 * - If a replica fails with a transient/connection error, the read is retried once
 *   on the primary (recovery) and the degradation is logged with model/operation.
 * - Any other failure is rethrown unchanged (original error object, code and
 *   message) after being tagged with `prismaModel`/`prismaOperation` for audit.
 * - Unknown models/operations are rejected with an explicit error before any query.
 * - `args` (where/data containing policy, approval, dispute, audit ids) is passed
 *   through untouched.
 */
export function createRoutedPrisma(primaryClient, replicaClients = []) {
  let rrIndex = 0;
  const pickReplica = () => {
    if (replicaClients.length === 0) return primaryClient;
    const client = replicaClients[rrIndex % replicaClients.length];
    rrIndex += 1;
    return client;
  };

  const tag = (err, model, op) => {
    if (err && typeof err === 'object') {
      err.prismaModel = err.prismaModel || model;
      err.prismaOperation = err.prismaOperation || op;
    }
    return err;
  };

  return new Proxy(
    {},
    {
      get(_, modelName) {
        if (typeof modelName === 'symbol' || modelName === 'then') return undefined;
        return new Proxy(
          {},
          {
            get(_, opName) {
              if (typeof opName === 'symbol' || opName === 'then') return undefined;
              return async (args) => {
                const op = String(opName);
                const model = String(modelName);
                const isRead = READ_OPS.has(op);
                const client = isRead ? pickReplica() : primaryClient;

                if (!client[model] || typeof client[model][op] !== 'function') {
                  throw new Error(`Prisma client does not support ${model}.${op}`);
                }
                try {
                  return await client[model][op](args);
                } catch (err) {
                  if (isRead && client !== primaryClient && isRetryableError(err)) {
                    log.warn({
                      message: 'read_replica_failed_falling_back_to_primary',
                      model,
                      operation: op,
                      code: err.code,
                    });
                    try {
                      return await primaryClient[model][op](args);
                    } catch (primaryErr) {
                      throw tag(primaryErr, model, op);
                    }
                  }
                  throw tag(err, model, op);
                }
              };
            },
          },
        );
      },
    },
  );
}

const routedPrisma = createRoutedPrisma(primary, replicas);

export { primary, replicas };
export default routedPrisma;
