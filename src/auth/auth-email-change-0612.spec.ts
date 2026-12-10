import { UnprocessableEntityException } from '@nestjs/common';
import { AuthService } from './auth.service';

/**
 * vande-0612 #047: the sign-in address changes only after a code mailed to the
 * CURRENT address (POST /auth/me/email/change …). PATCH /auth/me used to take
 * an email and mail a link to the new address alone.
 */
function makeService() {
  const service = Object.create(AuthService.prototype) as AuthService;
  const internals = service as unknown as Record<string, unknown>;
  const user = { id: 7, email: 'owner@esim.vn', password: null };
  const updates: Record<string, unknown>[] = [];
  const mails: unknown[] = [];
  internals.usersService = {
    findById: jest.fn().mockResolvedValue(user),
    findByEmail: jest.fn().mockResolvedValue(null),
    update: jest.fn((_id: unknown, payload: Record<string, unknown>) => {
      updates.push(payload);
      return Promise.resolve({ ...user, ...payload });
    }),
  };
  internals.mailService = {
    confirmNewEmail: jest.fn((m: unknown) => {
      mails.push(m);
      return Promise.resolve();
    }),
  };
  internals.jwtService = { signAsync: jest.fn().mockResolvedValue('hash') };
  internals.configService = { getOrThrow: jest.fn().mockReturnValue('x') };
  const update = (dto: Record<string, unknown>) =>
    service.update({ id: 7, sessionId: 1 } as never, dto as never);
  return { update, updates, mails };
}

describe('Changing the sign-in email through PATCH /auth/me', () => {
  it('should refuse a new address and mail nothing', async () => {
    const { update, updates, mails } = makeService();
    const err = await update({ email: 'thief@example.com' }).catch((e) => e);
    expect(err).toBeInstanceOf(UnprocessableEntityException);
    expect((err as UnprocessableEntityException).getResponse()).toMatchObject({
      errors: { email: 'useEmailChangeWithOtp' },
    });
    expect(mails).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it('should still save other fields when the email is the same one', async () => {
    const { update, updates } = makeService();
    await update({ email: ' Owner@esim.vn ', firstName: 'An' });
    expect(updates).toHaveLength(1);
    expect(updates[0].firstName).toBe('An');
    expect(updates[0].email).toBeUndefined();
  });
});
