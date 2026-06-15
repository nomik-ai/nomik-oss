// 🟢 APPLICATION LAYER - Register User Use Case (Business Workflow)
// Orchestrates domain objects and services

import { User } from '@domain/entities/User';
import { UserRepository } from '@domain/repositories/UserRepository';
import { JwtTokenService } from '@infrastructure/services/JwtTokenService';
import { WEB_BFF_CLIENT_ID } from '@infrastructure/oauth/oauthClients';
import type { Logger } from 'winston';

export interface RegisterUserRequest {
  readonly email: string;
  readonly password: string;
  readonly display_name: string;
}

export interface TokensResult {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresIn: number;
}

export interface RegisterUserResult {
  readonly user: ReturnType<User['toPublicData']>;
  readonly tokens: TokensResult;
}

export class RegisterUserUseCase {
  constructor(
    private readonly userRepository: UserRepository,
    private readonly tokenService: JwtTokenService,
    private readonly logger: Logger
  ) {}

  /**
   * Execute user registration workflow (per workflow spec)
   * @param userData - Registration data: {email, password, display_name}
   * @returns Promise with user and tokens
   */
  async execute({ email, password, display_name }: RegisterUserRequest): Promise<RegisterUserResult> {
    try {
      this.logger.info('Starting user registration', { email });

      // Validate input data
      this.validateInput({ email, password, display_name });

      // Check if user already exists
      const existingUser = await this.userRepository.findByEmail(email);
      if (existingUser) {
        const error = Object.assign(new Error('User with this email already exists'), {
          code: 'EMAIL_EXISTS',
          field: 'email'
        });
        throw error;
      }

      // Create user with repository (handles password hashing)
      const user = await this.userRepository.create({
        email: email.toLowerCase().trim(),
        password,
        displayName: display_name.trim()
      });

      // Generate JWT tokens for auto-login after registration (first-party
      // web/BFF flow → stamp WEB_BFF_CLIENT_ID for refresh client-binding).
      const tokenPair = await this.tokenService.generateTokenPair(user, WEB_BFF_CLIENT_ID);
      const tokens: TokensResult = {
        accessToken: tokenPair.accessToken,
        refreshToken: tokenPair.refreshToken,
        expiresIn: tokenPair.expiresIn
      };

      this.logger.info('User registered successfully', {
        userId: user.id,
        email: user.email
      });

      return {
        user: user.toPublicData(),
        tokens
      };
    } catch (error: any) {
      this.logger.error('User registration failed', {
        email,
        error: error.message,
        code: error.code
      });
      throw error;
    }
  }

  private validateInput({ email, password, display_name }: RegisterUserRequest): void {
    if (!email) {
      throw Object.assign(new Error('Email is required'), {
        code: 'VALIDATION_ERROR',
        field: 'email'
      });
    }

    if (!User.isValidEmail(email)) {
      throw Object.assign(new Error('Invalid email format'), {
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

    if (!User.isValidPassword(password)) {
      throw Object.assign(new Error('Password does not meet security requirements'), {
        code: 'VALIDATION_ERROR',
        field: 'password',
        details: [
          'Must be at least 8 characters',
          'Must contain at least one uppercase letter',
          'Must contain at least one lowercase letter',
          'Must contain at least one number',
          'Must contain at least one special character (!@#$%^&*)'
        ]
      });
    }

    if (!display_name) {
      throw Object.assign(new Error('Display name is required'), {
        code: 'VALIDATION_ERROR',
        field: 'display_name'
      });
    }

    if (!User.isValidDisplayName(display_name)) {
      throw Object.assign(new Error('Display name must be 2-50 characters'), {
        code: 'VALIDATION_ERROR',
        field: 'display_name'
      });
    }
  }
}