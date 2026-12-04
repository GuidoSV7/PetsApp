import { Test } from '@nestjs/testing';
import {
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { USER_REPOSITORY } from '../users/ports/user-repository.port.js';
import type {
  UserData,
  UserListFilter,
  UserPublicRow,
  UserRepository,
  UserRow,
} from '../users/ports/user-repository.port.js';
import { InMemoryUserRepository } from '../users/testing/in-memory-user.repository.js';
import { UserRole } from '../users/enums/user-role.enum.js';
import { userData } from '../users/testing/user-repository.fixtures.js';
import {
  AuthService,
  INVALID_CREDENTIALS,
  GOOGLE_INVALID,
  GOOGLE_UNVERIFIED,
} from './auth.service.js';
import {
  GOOGLE_TOKEN_VERIFIER,
  type GoogleIdProfile,
} from './google-token.verifier.js';
import bcrypt from 'bcrypt';

describe('AuthService loginWithGoogle', () => {
  let service: AuthService;
  let users: InMemoryUserRepository;
  const jwt = { sign: vi.fn(() => 'jwt-google') };
  const verify = vi.fn<(token: string) => Promise<GoogleIdProfile>>();

  const profile = (
    overrides: Partial<GoogleIdProfile> = {},
  ): GoogleIdProfile => ({
    sub: 'google-sub-1',
    email: 'Michi@Gmail.com',
    emailVerified: true,
    name: 'Michi Google',
    ...overrides,
  });

  beforeEach(async () => {
    users = new InMemoryUserRepository();
    verify.mockReset();
    jwt.sign.mockClear();
    const module = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: USER_REPOSITORY, useValue: users },
        { provide: JwtService, useValue: jwt },
        { provide: GOOGLE_TOKEN_VERIFIER, useValue: { verify } },
      ],
    }).compile();
    service = module.get(AuthService);
  });

  it('creates a verified member and issues a session for a new Google email', async () => {
    verify.mockResolvedValue(profile());
    const result = await service.loginWithGoogle('id-token-abc');

    const stored = await users.findByEmail('michi@gmail.com');
    expect(stored).not.toBeNull();
    expect(stored!.isVerified).toBe(true);
    expect(stored!.role).toBe(UserRole.MEMBER);
    expect(result.token).toBe('jwt-google');
    expect(result.user.email).toBe('michi@gmail.com');
    expect(result.user.name).toBe('Michi Google');
  });

  it('signs in an existing email without creating a duplicate', async () => {
    await users.create(
      userData({
        email: 'michi@gmail.com',
        name: 'Existing',
        password: bcrypt.hashSync('secret1', 4),
        isVerified: false,
      }),
    );
    verify.mockResolvedValue(profile({ name: 'From Google' }));

    const result = await service.loginWithGoogle('id-token-abc');
    const all = await users.findMany();
    expect(all).toHaveLength(1);
    expect(result.user.name).toBe('Existing');
    expect(result.user.email).toBe('michi@gmail.com');
    const stored = await users.findByEmail('michi@gmail.com');
    expect(stored!.isVerified).toBe(true);
  });

  it('rejects unverified Google emails', async () => {
    verify.mockResolvedValue(profile({ emailVerified: false }));
    await expect(service.loginWithGoogle('tok')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(service.loginWithGoogle('tok')).rejects.toThrow(
      GOOGLE_UNVERIFIED,
    );
  });

  it('rejects invalid Google tokens', async () => {
    verify.mockRejectedValue(new Error('bad token'));
    await expect(service.loginWithGoogle('tok')).rejects.toThrow(GOOGLE_INVALID);
  });

  it('fails closed when Google client id is not configured', async () => {
    verify.mockRejectedValue(new Error('GOOGLE_CLIENT_ID is not configured'));
    await expect(service.loginWithGoogle('tok')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('replaces the pre-registered password of an unverified account with an unusable hash and revokes its sessions (S1)', async () => {
    await users.create(
      userData({
        email: 'michi@gmail.com',
        password: bcrypt.hashSync('secret1', 4),
        isVerified: false,
      }),
    );
    const before = (await users.findByEmail('michi@gmail.com'))!;
    verify.mockResolvedValue(profile());

    await service.loginWithGoogle('id-token-abc');

    const storedUser = (await users.findByEmail('michi@gmail.com'))!;
    expect(storedUser.isVerified).toBe(true);
    // The pre-registered password no longer matches anything.
    expect(await bcrypt.compare('secret1', storedUser.password)).toBe(false);
    expect(storedUser.password).toMatch(/^\$2[aby]\$/);
    expect(storedUser.password).not.toBe(before.password);
    expect(storedUser.tokenVersion).toBe(before.tokenVersion + 1);
  });

  it('keeps the pre-registered password and token version of a verified account (S1)', async () => {
    await users.create(
      userData({
        email: 'michi@gmail.com',
        password: bcrypt.hashSync('secret1', 4),
        isVerified: true,
      }),
    );
    const before = (await users.findByEmail('michi@gmail.com'))!;
    verify.mockResolvedValue(profile());

    await service.loginWithGoogle('id-token-abc');

    const storedUser = (await users.findByEmail('michi@gmail.com'))!;
    expect(await bcrypt.compare('secret1', storedUser.password)).toBe(true);
    expect(storedUser.tokenVersion).toBe(before.tokenVersion);
  });

  it('rejects a blocked account before any takeover and leaves the credentials untouched (S1)', async () => {
    await users.create(
      userData({
        email: 'bloqueada@gmail.com',
        password: bcrypt.hashSync('secret1', 4),
        isBlocked: true,
      }),
    );
    const before = (await users.findByEmail('bloqueada@gmail.com'))!;
    verify.mockResolvedValue(profile({ email: 'bloqueada@gmail.com' }));

    await expect(service.loginWithGoogle('tok')).rejects.toMatchObject({
      message: 'Invalid credentials',
    });

    const storedUser = (await users.findByEmail('bloqueada@gmail.com'))!;
    expect(storedUser.password).toBe(before.password);
    expect(storedUser.isVerified).toBe(before.isVerified);
    expect(storedUser.tokenVersion).toBe(before.tokenVersion);
  });
});

/**
 * Deterministic service-level race (S2): POST /auth/register wins the
 * insert between Google's initial `findByEmail` (answers null) and
 * Google's `create`, so `create` rejects with a unique violation and the
 * flow must re-find the register-inserted row.
 */
class RegisterWinsRaceRepository implements UserRepository {
  private readonly users = new InMemoryUserRepository();
  private googleFindDone = false;

  constructor(
    private readonly registerEmail: string,
    private readonly registerPasswordHash: string,
  ) {}

  findByEmail(email: string): Promise<UserRow | null> {
    if (!this.googleFindDone) {
      // Google is the first caller and runs before register's insert lands.
      this.googleFindDone = true;
      return Promise.resolve(null);
    }
    return this.users.findByEmail(email);
  }

  create(data: UserData): Promise<UserRow> {
    if (this.googleFindDone) {
      // The concurrent register insert completes before google's create.
      void this.users.create(
        userData({
          email: this.registerEmail,
          password: this.registerPasswordHash,
          name: 'Register Account',
          role: UserRole.MEMBER,
        }),
      );
    }
    return this.users.create(data);
  }

  findById(id: string): Promise<UserRow | null> {
    return this.users.findById(id);
  }

  findPublicById(id: string): Promise<UserPublicRow | null> {
    return this.users.findPublicById(id);
  }

  findMany(filter?: UserListFilter): Promise<UserPublicRow[]> {
    return this.users.findMany(filter);
  }

  update(id: string, patch: Partial<UserData>): Promise<UserRow | null> {
    return this.users.update(id, patch);
  }

  toggleBlock(id: string): Promise<UserRow | null> {
    return this.users.toggleBlock(id);
  }
}

describe('AuthService loginWithGoogle — register∥google race (S2)', () => {
  const jwt = { sign: vi.fn(() => 'jwt-google') };
  const verify = vi.fn<(token: string) => Promise<GoogleIdProfile>>();

  const profile = (): GoogleIdProfile => ({
    sub: 'google-sub-1',
    email: 'michi@gmail.com',
    emailVerified: true,
    name: 'Michi Google',
  });

  const setup = async (users: RegisterWinsRaceRepository) => {
    const module = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: USER_REPOSITORY, useValue: users },
        { provide: JwtService, useValue: jwt },
        { provide: GOOGLE_TOKEN_VERIFIER, useValue: { verify } },
      ],
    }).compile();
    return module.get(AuthService);
  };

  beforeEach(() => {
    verify.mockReset();
    jwt.sign.mockClear();
  });

  it('recomputes freshlyCreated on the 23505 re-find: the S1 revoke strip runs on the collided register row', async () => {
    const registerHash = bcrypt.hashSync('register-pass-1', 4);
    const users = new RegisterWinsRaceRepository('michi@gmail.com', registerHash);
    verify.mockResolvedValue(profile());
    const service = await setup(users);

    const result = await service.loginWithGoogle('id-token-abc');

    // The collided row is the one register inserted and it must be taken
    // over exactly as a pre-existing unverified row (S1 semantics).
    const stored = (await users.findByEmail('michi@gmail.com'))!;
    expect(stored.isVerified).toBe(true);
    expect(await bcrypt.compare('register-pass-1', stored.password)).toBe(false);
    expect(stored.password).toMatch(/^\$2[aby]\$/);
    expect(stored.password).not.toBe(registerHash);
    expect(stored.tokenVersion).toBe(1);

    // The register password can no longer authenticate.
    await expect(
      service.login({ email: 'michi@gmail.com', password: 'register-pass-1' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      service.login({ email: 'michi@gmail.com', password: 'register-pass-1' }),
    ).rejects.toThrow(INVALID_CREDENTIALS);

    // Google still issues a session for the collided row (current
    // isVerified-block semantics).
    expect(result.token).toBe('jwt-google');
    expect(result.user.email).toBe('michi@gmail.com');
    expect(result.user.name).toBe('Register Account');
    expect(jwt.sign).toHaveBeenCalledWith({
      sub: stored.id,
      email: 'michi@gmail.com',
      tv: 1,
    });
  });
});
