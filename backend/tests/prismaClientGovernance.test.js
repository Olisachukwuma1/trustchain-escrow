import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

const originalReplicaUrls = process.env.READ_REPLICA_URLS;
let primary;
let replicas;
let prisma;

beforeAll(async () => {
  process.env.READ_REPLICA_URLS = 'postgresql://replica';
  ({ primary, replicas, default: prisma } = await import('../config/prismaClient.js'));
});

afterAll(() => {
  if (originalReplicaUrls === undefined) {
    delete process.env.READ_REPLICA_URLS;
  } else {
    process.env.READ_REPLICA_URLS = originalReplicaUrls;
  }
});

beforeEach(() => {
  for (const client of [primary, ...replicas]) {
    client.user.findMany.mockReset();
    client.user.create.mockReset();
  }
});

describe('Prisma governance routing', () => {
  it('authorizes allowlisted reads for replica routing and writes for primary routing', async () => {
    replicas[0].user.findMany.mockResolvedValue([{ id: 'replica-result' }]);
    primary.user.create.mockResolvedValue({ id: 'primary-result' });
    const readArgs = { where: { disputeId: 'dispute-1' } };

    await expect(prisma.user.findMany(readArgs)).resolves.toEqual([
      { id: 'replica-result' },
    ]);
    await expect(prisma.user.create({ data: { approvalId: 'approval-1' } })).resolves.toEqual({
      id: 'primary-result',
    });

    expect(replicas[0].user.findMany).toHaveBeenCalledTimes(1);
    expect(replicas[0].user.findMany).toHaveBeenCalledWith(readArgs);
    expect(primary.user.findMany).not.toHaveBeenCalled();
    expect(primary.user.create).toHaveBeenCalledTimes(1);
    expect(replicas[0].user.create).not.toHaveBeenCalled();
  });

  it('recovers a failed replica read on primary without hiding primary failures', async () => {
    const replicaError = new Error('replica unavailable');
    replicas[0].user.findMany.mockRejectedValue(replicaError);
    primary.user.findMany.mockResolvedValue([{ id: 'recovered' }]);

    await expect(prisma.user.findMany({ where: { policyId: 'policy-1' } })).resolves.toEqual([
      { id: 'recovered' },
    ]);
    expect(primary.user.findMany).toHaveBeenCalledTimes(1);

    const primaryError = new Error('primary unavailable');
    primary.user.findMany.mockRejectedValue(primaryError);
    await expect(prisma.user.findMany({ where: { auditId: 'audit-1' } })).rejects.toBe(primaryError);
  });

  it('rejects unsupported operations instead of forwarding them as authorized queries', async () => {
    await expect(prisma.user.unsupportedOperation({})).rejects.toThrow(
      'Prisma client does not support user.unsupportedOperation',
    );
    expect(primary.user.findMany).not.toHaveBeenCalled();
    expect(replicas[0].user.findMany).not.toHaveBeenCalled();
  });
});
