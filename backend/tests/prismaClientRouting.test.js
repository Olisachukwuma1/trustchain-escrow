import { afterEach, describe, expect, it, jest } from '@jest/globals';

const originalReplicaUrls = process.env.READ_REPLICA_URLS;
process.env.READ_REPLICA_URLS = 'postgresql://replica';
const { default: prisma, primary, replicas } = await import('../config/prismaClient.js');
if (originalReplicaUrls === undefined) {
  delete process.env.READ_REPLICA_URLS;
} else {
  process.env.READ_REPLICA_URLS = originalReplicaUrls;
}

describe('read-replica routing', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['featureFlag', { where: { key: 'dispute-resolution-policy' } }],
    ['milestone', { where: { id: 27, escrowId: 9001n, milestoneIndex: 2 } }],
    ['dispute', { where: { id: 41, escrowId: 9001n } }],
    ['auditLog', { where: { resourceId: 'dispute-41' } }],
    ['user', { where: { id: 8 } }],
  ])('reads governance model %s from primary without changing identifiers', async (model, args) => {
    const authoritative = { source: 'primary' };
    const stale = { source: 'replica' };
    const primaryRead = jest.spyOn(primary[model], 'findFirst').mockResolvedValue(authoritative);
    const replicaRead = jest.spyOn(replicas[0][model], 'findFirst').mockResolvedValue(stale);

    await expect(prisma[model].findFirst(args)).resolves.toBe(authoritative);
    expect(primaryRead).toHaveBeenCalledWith(args);
    expect(primaryRead.mock.calls[0][0]).toBe(args);
    expect(replicaRead).not.toHaveBeenCalled();
  });

  it('rejects a failed primary governance read and succeeds after the dependency recovers', async () => {
    const dependencyError = Object.assign(new Error('database unavailable'), { code: 'P1001' });
    const primaryRead = jest.spyOn(primary.dispute, 'findUnique');
    const replicaRead = jest.spyOn(replicas[0].dispute, 'findUnique');
    primaryRead.mockRejectedValueOnce(dependencyError).mockResolvedValueOnce({ id: 41 });

    await expect(prisma.dispute.findUnique({ where: { id: 41 } })).rejects.toBe(dependencyError);
    expect(replicaRead).not.toHaveBeenCalled();
    await expect(prisma.dispute.findUnique({ where: { id: 41 } })).resolves.toEqual({ id: 41 });
  });

  it('does not turn a governance authorization denial into a replica read', async () => {
    const authorizationError = new Error('authorization denied');
    const primaryRead = jest
      .spyOn(primary.user, 'findUnique')
      .mockRejectedValueOnce(authorizationError);
    const replicaRead = jest.spyOn(replicas[0].user, 'findUnique');

    await expect(prisma.user.findUnique({ where: { id: 8 } })).rejects.toBe(authorizationError);
    expect(primaryRead).toHaveBeenCalledTimes(1);
    expect(replicaRead).not.toHaveBeenCalled();
  });

  it('continues load-balancing non-governance reads across replicas', async () => {
    const replicaRead = jest
      .spyOn(replicas[0].reputationRecord, 'findMany')
      .mockResolvedValue([{ address: 'G...' }]);
    const primaryRead = jest.spyOn(primary.reputationRecord, 'findMany');

    await expect(prisma.reputationRecord.findMany({ where: { address: 'G...' } })).resolves.toEqual(
      [{ address: 'G...' }],
    );
    expect(replicaRead).toHaveBeenCalledWith({ where: { address: 'G...' } });
    expect(primaryRead).not.toHaveBeenCalled();
  });

  it('rejects unsupported operations instead of silently returning a result', async () => {
    await expect(prisma.dispute.notAQuery({})).rejects.toThrow(
      'Prisma client does not support dispute.notAQuery',
    );
  });
});
