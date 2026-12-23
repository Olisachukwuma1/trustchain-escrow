import { jest } from '@jest/globals';

jest.unstable_mockModule('../lib/connectionMonitor.js', () => ({ attachConnectionMonitoring: jest.fn() }));
jest.unstable_mockModule('../lib/retryUtils.js', () => ({
  attachRetryMiddleware: jest.fn(),
  isRetryableError: (e) => e.code === 'P1001',
}));
jest.unstable_mockModule('../config/logger.js', () => ({
  createModuleLogger: () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() }),
}));

const { createRoutedPrisma } = await import('../config/prismaClient.js');

const mk = () => ({
  dispute: { findMany: jest.fn(), create: jest.fn() },
});

describe('prismaClient routing', () => {
  it('routes reads to replica and writes to primary, args untouched', async () => {
    const p = mk(), r = mk();
    r.dispute.findMany.mockResolvedValue([1]);
    p.dispute.create.mockResolvedValue({ id: 'd1' });
    const db = createRoutedPrisma(p, [r]);
    const where = { where: { disputeId: 'd1', policyId: 'p1' } };
    expect(await db.dispute.findMany(where)).toEqual([1]);
    expect(r.dispute.findMany).toHaveBeenCalledWith(where);
    await db.dispute.create({ data: { approvalId: 'a1' } });
    expect(p.dispute.create).toHaveBeenCalledWith({ data: { approvalId: 'a1' } });
  });

  it('recovers: falls back to primary when replica is unreachable', async () => {
    const p = mk(), r = mk();
    r.dispute.findMany.mockRejectedValue(Object.assign(new Error('down'), { code: 'P1001' }));
    p.dispute.findMany.mockResolvedValue(['ok']);
    expect(await createRoutedPrisma(p, [r]).dispute.findMany({})).toEqual(['ok']);
  });

  it('never retries writes on failure and tags the error', async () => {
    const p = mk();
    p.dispute.create.mockRejectedValue(Object.assign(new Error('boom'), { code: 'P1001' }));
    const err = await createRoutedPrisma(p, []).dispute.create({}).catch((e) => e);
    expect(p.dispute.create).toHaveBeenCalledTimes(1);
    expect(err.message).toBe('boom');
    expect(err.prismaModel).toBe('dispute');
    expect(err.prismaOperation).toBe('create');
  });

  it('rejects unknown model/operation explicitly', async () => {
    const db = createRoutedPrisma(mk(), []);
    await expect(db.nope.findMany({})).rejects.toThrow('does not support nope.findMany');
    await expect(db.dispute.drop({})).rejects.toThrow('does not support dispute.drop');
  });
});
