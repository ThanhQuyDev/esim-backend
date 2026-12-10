import { TopBarRelationalRepository } from './infrastructure/persistence/relational/repositories/top-bar.repository';
import { TopBarsController } from './top-bars.controller';
import { RoleEnum } from '../roles/roles.enum';

/**
 * Top bars switch on and off instead of being deleted (vande-0612 #024): the
 * site lists only bars switched on, the CMS lists them all, and switching one
 * leaves the rest of it as it was.
 */
describe('Top bar on/off (vande-0612 #024)', () => {
  function controller() {
    const service = {
      findAllWithPagination: jest.fn().mockResolvedValue([[], 0]),
    };
    return { ctrl: new TopBarsController(service as never), service };
  }

  it('should list only bars switched on for the site', async () => {
    const { ctrl, service } = controller();

    await ctrl.findAll({}, 'vi', {});

    expect(service.findAllWithPagination).toHaveBeenCalledWith(
      expect.objectContaining({ lang: 'vi', activeOnly: true }),
    );
  });

  it('should list every bar for an admin in the CMS', async () => {
    const { ctrl, service } = controller();

    await ctrl.findAll({}, undefined, {
      user: { role: { id: RoleEnum.admin } },
    });

    expect(service.findAllWithPagination).toHaveBeenCalledWith(
      expect.objectContaining({ activeOnly: false }),
    );
  });

  it('should keep a bar as it was when only its status changes', async () => {
    const stored = {
      id: 'a',
      url: 'https://esim.vn/sale',
      buttonContent: 'Mua ngay',
      title: 'Sale 12/12',
      language: 'vi',
      icon: null,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const typeorm = {
      findOne: jest.fn().mockResolvedValue(stored),
      create: jest.fn((x: unknown) => x),
      save: jest.fn((x: unknown) => Promise.resolve(x)),
    };
    const repo = new TopBarRelationalRepository(typeorm as never);

    const updated = await repo.update('a', {
      isActive: false,
      title: undefined,
      url: undefined,
    });

    expect(updated).toMatchObject({
      isActive: false,
      title: 'Sale 12/12',
      url: 'https://esim.vn/sale',
      buttonContent: 'Mua ngay',
    });
  });

  it('should filter on isActive only when asked', async () => {
    const typeorm = { findAndCount: jest.fn().mockResolvedValue([[], 0]) };
    const repo = new TopBarRelationalRepository(typeorm as never);

    await repo.findAllWithPagination({
      paginationOptions: { page: 1, limit: 10 },
      activeOnly: true,
    });
    await repo.findAllWithPagination({
      paginationOptions: { page: 1, limit: 10 },
    });

    expect(typeorm.findAndCount.mock.calls[0][0].where).toEqual({
      isActive: true,
    });
    expect(typeorm.findAndCount.mock.calls[1][0].where).toEqual({});
  });
});
