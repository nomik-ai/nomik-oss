// 🟢 APPLICATION LAYER - Login User Use Case (Business Workflow)

import { User } from '@domain/entities/User';
import { UserRepository } from '@domain/repositories/UserRepository';
import { JwtTokenService } from '@infrastructure/services/JwtTokenService';
import { WEB_BFF_CLIENT_ID } from '@infrastructure/oauth/oauthClients';
import type { Logger } from 'winston';
import bcrypt from 'bcryptjs';

// A real, well-formed bcrypt hash (cost 12) of a value no caller knows. Used to
// burn an equivalent bcrypt.compare on the unknown-email path so login latency
// doesn't leak whether an account exists (user-enumeration timing oracle). The
// compare always returns false; we only want its CPU cost.
const DUMMY_BCRYPT_HASH = '$2a$12$C6UzMDM.H6dfI/f/IKcEeO3Mz3yLLkUO0/3dGfJfH3Hh5kqQ8mUFa';

export interface LoginUserRequest {
  readonly email: string;
  readonly password: string;
}

export interface LoginUserResult {
  readonly user: ReturnType<User['toPublicData']>;
  readonly token: string;
  readonly refreshToken: string;
}

export class LoginUserUseCase {
  constructor(
    private readonly userRepository: UserRepository,
    private readonly tokenService: JwtTokenService,
    private readonly logger: Logger
  ) {}

  /**
   * Execute user login workflow
   * @param loginData - Login credentials
   * @returns Promise with user and tokens
   */
  async execute({ email, password }: LoginUserRequest): Promise<LoginUserResult> {
    try {
      this.logger.info('Login attempt', { email });

      // Validate input
      this.validateInput({ email, password });

      // Find user by email
      const user = await this.userRepository.findByEmail(email.toLowerCase().trim());
      if (!user) {
        // Anti-enumeration: equalize timing with the password-verify path by
        // burning a dummy bcrypt.compare before returning the same generic
        // error. Without this, an unknown email returns measurably faster than
        // a known one (which always runs bcrypt), leaking account existence.
        await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
        const error = Object.assign(new Error('Invalid credentials'), {
          code: 'INVALID_CREDENTIALS'
        });
        throw error;
      }

      // Check if user is active
      if (!user.isActive) {
        const error = Object.assign(new Error('Account is inactive'), {
          code: 'ACCOUNT_INACTIVE'
        });
        throw error;
      }

      // F-LOW-1 — surface ACCOUNT_LOCKED to wrong-password callers too.
      // Previously the lockout check fired AFTER verifyPassword, so a
      // locked user who kept guessing wrong saw 401 INVALID_CREDENTIALS
      // forever with no signal that the account was already locked.
      // Moving it ahead of password verification means every caller
      // (right OR wrong password) gets 423 once locked.
      if (user.lockedUntil && user.lockedUntil > new Date()) {
        const error = Object.assign(new Error('Account is temporarily locked'), {
          code: 'ACCOUNT_LOCKED'
        });
        throw error;
      }

      // Verify password
      const isPasswordValid = await this.userRepository.verifyPassword(user, password);
      if (!isPasswordValid) {
        // Update failed login attempts
        await this.userRepository.update(user.id, {
          loginAttempts: user.loginAttempts + 1,
          lockedUntil: user.loginAttempts >= 4 ? new Date(Date.now() + 15 * 60 * 1000) : undefined
        });

        const error = Object.assign(new Error('Invalid credentials'), {
          code: 'INVALID_CREDENTIALS'
        });
        throw error;
      }

      // Update successful login
      await this.userRepository.update(user.id, {
        lastLoginAt: new Date(),
        loginAttempts: 0,
        lockedUntil: null
      });

      // Generate JWT tokens (first-party web/BFF flow → stamp WEB_BFF_CLIENT_ID
      // for refresh client-binding).
      const tokenPair = await this.tokenService.generateTokenPair(user, WEB_BFF_CLIENT_ID);

      this.logger.info('Login successful', {
        userId: user.id,
        email: user.email
      });

      return {
        user: user.toPublicData(),
        token: tokenPair.accessToken,
        refreshToken: tokenPair.refreshToken
      };
    } catch (error: any) {
      this.logger.warn('Login failed', {
        email,
        error: error.message
      });
      throw error;
    }
  }

  private validateInput({ email, password }: LoginUserRequest): void {
    if (!email) {
      throw Object.assign(new Error('Email is required'), {
        code: 'VALIDATION_ERROR',
        field: 'email'
      });
    }

    if (!password) {
      throw Object.assign(new Error('Password is required'), {
        code: 'VALIDATION_ERROR',
        field: 'password'
      });
    }

    // Basic email format validation
    const emailRegex = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
    if (!emailRegex.test(email)) {
      throw Object.assign(new Error('Invalid email format'), {
        code: 'VALIDATION_ERROR',
        field: 'email'
      });
    }
  }
}