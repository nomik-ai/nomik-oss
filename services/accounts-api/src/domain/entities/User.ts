// 🔵 DOMAIN LAYER - User Entity with Business Rules
// NO external dependencies allowed (no DB, HTTP, etc.)

import { v4 as uuidv4 } from 'uuid';

export type UserId = string & { readonly __brand: 'UserId' };
export type Email = string & { readonly __brand: 'Email' };

export type UserRole = 'user' | 'admin' | 'moderator';

export interface UserData {
  readonly id?: UserId;
  readonly email: Email;
  readonly passwordHash?: string;
  readonly displayName?: string;
  readonly fullName?: string;
  readonly role?: UserRole;
  readonly avatarUrl?: string;
  readonly emailVerified?: boolean;
  readonly isActive?: boolean;
  readonly lastLoginAt?: Date;
  readonly loginAttempts?: number;
  readonly lockedUntil?: Date;
  readonly createdAt?: Date;
  readonly updatedAt?: Date;
}

export interface UpdateProfileData {
  readonly displayName?: string;
  readonly fullName?: string;
  readonly avatarUrl?: string;
}

export interface PublicUserData {
  readonly id: UserId;
  readonly email: Email;
  readonly display_name: string;
  readonly role: UserRole;
  readonly email_verified: boolean;
  readonly created_at: string;
}

export interface SafeUserData {
  readonly id: UserId;
  readonly display_name: string;
  readonly avatarUrl: string | null;
}

export class User {
  public readonly id: UserId;
  public readonly email: Email;
  public readonly passwordHash: string;
  public displayName: string;
  public fullName: string | null;
  public readonly role: UserRole;
  public avatarUrl: string | null;
  public emailVerified: boolean;
  public isActive: boolean;
  public lastLoginAt: Date | null;
  public loginAttempts: number;
  public lockedUntil: Date | null;
  public readonly createdAt: Date;
  public updatedAt: Date;

  constructor(data: UserData) {
    // Validate required fields during creation
    this.validateRequiredFields(data);

    this.id = data.id || (uuidv4() as UserId);
    this.email = this.normalizeEmail(data.email);
    this.passwordHash = data.passwordHash || '';
    this.displayName = data.displayName || '';
    this.fullName = data.fullName || null;
    this.role = data.role || 'user';
    this.avatarUrl = data.avatarUrl || null;
    this.emailVerified = data.emailVerified || false;
    this.isActive = data.isActive !== undefined ? data.isActive : true;
    this.lastLoginAt = data.lastLoginAt || null;
    this.loginAttempts = data.loginAttempts || 0;
    this.lockedUntil = data.lockedUntil || null;
    this.createdAt = data.createdAt || new Date();
    this.updatedAt = data.updatedAt || new Date();
  }

  private validateRequiredFields(data: UserData): void {
    if (!data.email) {
      throw new Error('Email is required');
    }

    // Normalize email before validation
    const normalizedEmail = data.email ? data.email.toLowerCase().trim() : null;
    if (!User.isValidEmail(normalizedEmail)) {
      throw new Error('Invalid email format');
    }

    const displayName = (data.displayName || '').trim();
    if (!displayName) {
      throw new Error('Display name is required');
    }

    if (!User.isValidDisplayName(displayName)) {
      throw new Error('Display name must be 2-50 characters');
    }
  }

  private normalizeEmail(email: Email): Email {
    return (email ? email.toLowerCase().trim() : '') as Email;
  }

  // Business Rules: Email validation
  public static isValidEmail(email: string | null | undefined): email is Email {
    if (!email || typeof email !== 'string') return false;

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email) && email.length <= 254;
  }

  // Business Rules: Password strength (per workflow spec)
  public static isValidPassword(password: string | null | undefined): boolean {
    if (!password || typeof password !== 'string') return false;

    // Minimum 8 characters, at least 1 uppercase, 1 lowercase, 1 number, 1 special char
    return password.length >= 8 &&
           /[A-Z]/.test(password) &&
           /[a-z]/.test(password) &&
           /\d/.test(password) &&
           /[!@#$%^&*]/.test(password);
  }

  // Business Rules: Display name validation (per workflow spec)
  public static isValidDisplayName(displayName: string | null | undefined): boolean {
    if (!displayName || typeof displayName !== 'string') return false;

    const trimmed = displayName.trim();
    return trimmed.length >= 2 && trimmed.length <= 50;
  }

  // Business Methods: Update profile (Pure State-of-the-Art 2026)
  public updateProfile({ displayName, fullName, avatarUrl }: UpdateProfileData): void {
    if (displayName !== undefined) {
      if (!User.isValidDisplayName(displayName)) {
        throw new Error('Invalid display name');
      }
      this.displayName = displayName.trim();
    }

    if (fullName !== undefined) {
      this.fullName = fullName ? fullName.trim() : null;
    }

    if (avatarUrl !== undefined) {
      this.avatarUrl = avatarUrl;
    }

    this.updatedAt = new Date();
  }

  // Business Methods: Login tracking
  public recordLogin(): void {
    this.lastLoginAt = new Date();
    this.updatedAt = new Date();
  }

  // Business Methods: Email verification
  public verifyEmail(): void {
    this.emailVerified = true;
    this.updatedAt = new Date();
  }

  // Business Methods: Account status
  public activate(): void {
    this.isActive = true;
    this.updatedAt = new Date();
  }

  public deactivate(): void {
    this.isActive = false;
    this.updatedAt = new Date();
  }

  // Business Query: Check capabilities
  public canLogin(): boolean {
    return this.isActive && this.emailVerified;
  }

  // Business Data: Public representation (per workflow spec)
  public toPublicData(): PublicUserData {
    return {
      id: this.id,
      email: this.email,
      display_name: this.displayName,
      role: this.role,
      email_verified: this.emailVerified,
      created_at: this.createdAt.toISOString()
    };
  }

  // Business Data: Safe data (no sensitive info)
  public toSafeData(): SafeUserData {
    return {
      id: this.id,
      display_name: this.displayName,
      avatarUrl: this.avatarUrl
    };
  }
}