/**
 * Prisma client factory with read-replica routing.
 * Exports a proxy Prisma instance that routes read operations to replicas.
 */
import { PrismaClient } from '@prisma/client';
import { attachConnectionMonitoring } from '../lib/connectionMonitor.js';
import { attachRetryMiddleware } from '../lib/retryUtils.js';
import { createModuleLogger, requestContext } from './logger.js';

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

let rrIndex = 0;
function pickReplica() {
  if (replicas.length === 0) return primary;
  const client = replicas[rrIndex % replicas.length];
  rrIndex += 1;
  return client;
}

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

const GOVERNANCE_IDS = ['policyId', 'approvalId', 'disputeId', 'auditId'];

function getGovernanceContext(args) {
  const request = requestContext.getStore() ?? {};
  const locations = [request, args, args?.where, args?.data];
  const identifiers = {};

  for (const id of GOVERNANCE_IDS) {
    const value = locations.map((location) => location?.[id]).find((item) => item != null);
    if (value != null) identifiers[id] = value;
  }

  return identifiers;
}

/**
 * Create a proxy that routes model operations to the primary or a replica.
 * Usage: import prisma from '../config/prismaClient.js'; await prisma.user.findMany(...)
 */
const routedPrisma = new Proxy(
  {},
  {
    get(_, modelName) {
      // return a proxy for the model
      return new Proxy(
        {},
        {
          get(_, opName) {
            return async (args) => {
              const op = String(opName);
              const context = getGovernanceContext(args);
              const primaryDelegate = primary[modelName];
              const primaryOperation = primaryDelegate?.[op];
              if (typeof primaryOperation !== 'function') {
                log.warn({
                  message: 'governance_query_rejected',
                  ...context,
                  model: String(modelName),
                  operation: op,
                  decision: 'deny',
                  reason: 'unsupported_operation',
                });
                throw new Error(`Prisma client does not support ${String(modelName)}.${op}`);
              }

              const isRead = READ_OPS.has(op);
              const client = isRead ? pickReplica() : primary;
              const operationContext = {
                ...context,
                model: String(modelName),
                operation: op,
                route: client === primary ? 'primary' : 'replica',
              };

              if (Object.keys(context).length > 0) {
                log.info({
                  message: 'governance_query_routing_decision',
                  ...operationContext,
                  decision: 'allow',
                  rule: isRead ? 'read_replica_allowlist' : 'primary_only',
                });
              }

              if (client === primary) {
                return primaryOperation.call(primaryDelegate, args);
              }

              const recoverOnPrimary = async (error) => {
                log.warn({
                  message: 'db_read_replica_failed',
                  ...operationContext,
                  error: error.message,
                  code: error.code,
                  recovery: 'primary',
                });
                try {
                  return await primaryOperation.call(primaryDelegate, args);
                } catch (primaryError) {
                  log.error({
                    message: 'db_read_primary_recovery_failed',
                    ...operationContext,
                    recoveryRoute: 'primary',
                    error: primaryError.message,
                    code: primaryError.code,
                  });
                  throw primaryError;
                }
              };

              const replicaDelegate = client[modelName];
              const replicaOperation = replicaDelegate?.[op];
              if (typeof replicaOperation !== 'function') {
                return recoverOnPrimary(
                  new Error(`Read replica does not support ${String(modelName)}.${op}`),
                );
              }

              try {
                return await replicaOperation.call(replicaDelegate, args);
              } catch (error) {
                return recoverOnPrimary(error);
              }
            };
          },
        },
      );
    },
  },
);

export { primary, replicas };
export default routedPrisma;
