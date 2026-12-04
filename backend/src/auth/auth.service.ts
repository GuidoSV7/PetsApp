import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
  ConflictException,
  Inject,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import bcrypt from 'bcrypt';
import { randomBytes } from 'node:crypto';
import { canSignIn } from './role-rank.js';
import {
  USER_REPOSITORY,
  type UserRepository,
  type UserRow,
} from '../users/ports/user-repository.port.js';
import { UserRole } from '../users/enums/user-role.enum.js';
import { pgErrorCode } from '../database/pg-error.util.js';
import { logInfo, logWarn } from '../logging/service-log.js';
import { LoginDto } from './dto/login.dto.js';
import { RegisterDto } from './dto/register.dto.js';
import { MIN_PASSWORD_LENGTH } from './dto/change-password.dto.js';
import type { JwtPayload } from './strategies/jwt.strategy.js';
import {
  GOOGLE_TOKEN_VERIFIER,
  type GoogleTokenVerifier,
} from './google-token.verifier.js';

export const INVALID_CREDENTIALS = 'Invalid credentials';
export const EMAIL_TAKEN = 'Email already registered';
export const GOOGLE_UNVERIFIED = 'Google email is not verified';
export const GOOGLE_INVALID = 'Invalid Google credential';
const BCRYPT_ROUNDS = 10;
/** Postgres unique_violation: another request registered the email first. */
const UNIQUE_VIOLATION = '23505';

/** S8: unknown emails still run one real bcrypt comparison against this. */
const DUMMY_HASH = bcrypt.hashSync('not-a-used-password', BCRYPT_ROUNDS);

/** Lower-case, trimmed: the stored form of every email. */
export const normalizeEmail = (email: string): string =>
  email.toLowerCase().trim();

/** The user as the session endpoints expose it. */
export const sessionUser = (user: UserRow) => ({
  id: user.id,
  name: user.name,
  email: user.email,
  role: user.role,
  roles: user.roles?.length ? user.roles : [user.role],
  country: user.country,
});

export type SessionUser = ReturnType<typeof sessionUser>;

export interface SessionResult {
  user: SessionUser;
  token: string;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @Inject(USER_REPOSITORY) private readonly userRepository: UserRepository,
    private readonly jwtService: JwtService,
    @Inject(GOOGLE_TOKEN_VERIFIER)
    private readonly googleTokens: GoogleTokenVerifier,
  ) {}

  async login(loginDto: LoginDto): Promise<SessionResult> {
    const { email, password } = loginDto;
    const rejected = (reason: string, userId?: string): never => {
      logWarn(this.logger, 'auth_login_rejected', 'auth login rejected', {
        userId,
        reason,
      });
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    };

    const user = await this.userRepository.findByEmail(normalizeEmail(email));
    if (!user) {
      // S8: burn the same bcrypt time as the found-user branch, so the error
      // timing does not reveal whether the email exists.
      await bcrypt.compare(password, DUMMY_HASH);
      return rejected('invalid_credentials');
    }
    if (!user.isActive) return rejected('inactive', user.id);
    if (user.isBlocked) return rejected('blocked', user.id);

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) return rejected('invalid_credentials', user.id);

    if (!canSignIn(user.roles?.length ? user.roles : user.role)) {
      return rejected('role_denied', user.id);
    }

    logInfo(this.logger, 'auth_login', 'auth login', { userId: user.id });
    return this.issueSession(user);
  }

  /**
   * Public sign-up: creates a `member` and signs it in, answering exactly
   * what `login` answers. A taken email is a 409 (the pre-check covers the
   * common case; the unique index covers the race).
   */
  async register(dto: RegisterDto): Promise<SessionResult> {
    const email = normalizeEmail(dto.email);
    if (dto.password.length < MIN_PASSWORD_LENGTH) {
      throw new BadRequestException(
        `The password must be at least ${MIN_PASSWORD_LENGTH} characters long`,
      );
    }
    if (await this.userRepository.findByEmail(email)) {
      this.rejectRegistration('email_taken');
    }

    const password = await bcrypt.hash(dto.password, BCRYPT_ROUNDS);
    let user: UserRow;
    try {
      user = await this.userRepository.create({
        email,
        password,
        name: dto.name.trim(),
        role: UserRole.MEMBER,
        country: dto.country?.trim().toUpperCase() || null,
      });
    } catch (error) {
      if (pgErrorCode(error) === UNIQUE_VIOLATION) {
        this.rejectRegistration('email_taken');
      }
      throw error;
    }

    logInfo(this.logger, 'auth_registered', 'auth registered', {
      userId: user.id,
    });
    return this.issueSession(user);
  }

  private rejectRegistration(reason: string): never {
    logWarn(this.logger, 'auth_register_rejected', 'auth register rejected', {
      reason,
    });
    throw new ConflictException(EMAIL_TAKEN);
  }

  /**
   * GIS ID token → session. Finds by email or creates a verified member with
   * a random unusable password (Google is the credential).
   */
  async loginWithGoogle(idToken: string): Promise<SessionResult> {
    let profile;
    try {
      profile = await this.googleTokens.verify(idToken);
    } catch (error) {
      const message = (error as Error).message ?? '';
      if (/GOOGLE_CLIENT_ID is not configured/i.test(message)) {
        throw new ServiceUnavailableException(
          'Google sign-in is not configured',
        );
      }
      logWarn(this.logger, 'auth_google_rejected', 'auth google rejected', {
        reason: 'invalid_token',
      });
      throw new UnauthorizedException(GOOGLE_INVALID);
    }

    if (!profile.emailVerified) {
      logWarn(this.logger, 'auth_google_rejected', 'auth google rejected', {
        reason: 'email_unverified',
      });
      throw new UnauthorizedException(GOOGLE_UNVERIFIED);
    }

    const email = normalizeEmail(profile.email);
    let user = await this.userRepository.findByEmail(email);
    let freshlyCreated = !user;
    if (!user) {
      const password = await bcrypt.hash(
        randomBytes(32).toString('hex'),
        BCRYPT_ROUNDS,
      );
      try {
        user = await this.userRepository.create({
          email,
          password,
          name: profile.name.slice(0, 120) || email.split('@')[0]!,
          role: UserRole.MEMBER,
          country: null,
          isVerified: true,
          profileImage: profile.picture?.slice(0, 500) ?? null,
        });
      } catch (error) {
        if (pgErrorCode(error) === UNIQUE_VIOLATION) {
          user = await this.userRepository.findByEmail(email);
          // S2: the unique violation proves the row pre-existed (the
          // register∥google race): recompute so the S1 block below runs
          // even though our create lost the insert.
          freshlyCreated = false;
        } else {
          throw error;
        }
      }
      if (!user) {
        throw new UnauthorizedException(GOOGLE_INVALID);
      }
      logInfo(this.logger, 'auth_google_registered', 'auth google registered', {
        userId: user.id,
      });
    }

    if (!user.isActive) {
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }
    if (user.isBlocked) {
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }
    if (!canSignIn(user.roles?.length ? user.roles : user.role)) {
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }

    if (!user.isVerified) {
      if (!freshlyCreated) {
        // S1: this email pre-registered a local account that never confirmed
        // its address. Google ownership is proof enough: replace the
        // pre-registered password with an unusable random hash and revoke
        // every outstanding session before marking the account verified.
        const unusable = await bcrypt.hash(
          randomBytes(32).toString('hex'),
          BCRYPT_ROUNDS,
        );
        await this.userRepository.update(user.id, {
          password: unusable,
          tokenVersion: (user.tokenVersion ?? 0) + 1,
          isVerified: true,
        });
        user = (await this.userRepository.findById(user.id)) ?? user;
      }
    }

    logInfo(this.logger, 'auth_google_login', 'auth google login', {
      userId: user.id,
    });
    return this.issueSession(user);
  }

  /** Signs the JWT for a user that passed every sign-in check. The `tv`
   * claim pins the token to the stored `tokenVersion` (S6). */
  private issueSession(user: UserRow): SessionResult {
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      tv: user.tokenVersion ?? 0,
    };
    return { user: sessionUser(user), token: this.jwtService.sign(payload) };
  }

  getProfile(user: UserRow): SessionUser {
    return sessionUser(user);
  }

  async changePassword(
    user: UserRow,
    currentPassword: string,
    newPassword: string,
  ): Promise<SessionResult & { message: string }> {
    const isPasswordValid = await bcrypt.compare(
      currentPassword,
      user.password,
    );
    if (!isPasswordValid) {
      logWarn(
        this.logger,
        'auth_password_change_rejected',
        'auth password change rejected',
        { userId: user.id, reason: 'invalid_current_password' },
      );
      throw new UnauthorizedException('Current password is incorrect');
    }

    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      logWarn(
        this.logger,
        'auth_password_change_rejected',
        'auth password change rejected',
        { userId: user.id, reason: 'password_too_short' },
      );
      throw new BadRequestException(
        `The new password must be at least ${MIN_PASSWORD_LENGTH} characters long`,
      );
    }

    const hashedPassword = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await this.userRepository.update(user.id, {
      password: hashedPassword,
      // S6: every outstanding session of this account is revoked.
      tokenVersion: (user.tokenVersion ?? 0) + 1,
    });
    logInfo(this.logger, 'auth_password_changed', 'auth password changed', {
      userId: user.id,
    });

    const updated = (await this.userRepository.findById(user.id)) ?? user;
    return {
      message: 'Password updated successfully',
      ...this.issueSession(updated),
    };
  }

  async verifyPassword(
    user: UserRow,
    password: string,
  ): Promise<{ verified: true }> {
    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
      throw new UnauthorizedException('Incorrect password');
    }
    return { verified: true };
  }
}
