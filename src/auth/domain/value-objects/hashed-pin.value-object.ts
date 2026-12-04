/**
 * VALUE OBJECT: HashedPin — pos-manager-approval / T1 (S3).
 *
 * The personal manager approval PIN (4–6 digits), hashed with bcrypt exactly
 * like `HashedPassword`: the plain PIN is never kept on the instance, and
 * `compare` delegates to `bcrypt.compare` (constant-time hash comparison).
 *
 * @example
 *   const hashed = await HashedPin.fromPlain('1234')
 *   const isValid = await hashed.compare('1234') // true
 */

import * as bcrypt from 'bcrypt';
import { InvalidArgumentError } from '../../../shared/domain/domain-error';

/** 4 to 6 ASCII digits, nothing else. */
export const APPROVAL_PIN_PATTERN = /^[0-9]{4,6}$/;

const BCRYPT_COST = 10;

export class HashedPin {
  private readonly hash: string;

  private constructor(hash: string) {
    this.hash = hash;
  }

  static async fromPlain(pin: string): Promise<HashedPin> {
    if (typeof pin !== 'string' || !APPROVAL_PIN_PATTERN.test(pin)) {
      throw new InvalidArgumentError(
        'APPROVAL_PIN_FORMAT_INVALID',
        'APPROVAL_PIN_FORMAT_INVALID',
      );
    }
    return new HashedPin(await bcrypt.hash(pin, BCRYPT_COST));
  }

  static fromPersistence(hash: string): HashedPin {
    return new HashedPin(hash);
  }

  async compare(plain: string): Promise<boolean> {
    if (typeof plain !== 'string') return false;
    return bcrypt.compare(plain, this.hash);
  }

  get value(): string {
    return this.hash;
  }

  /** Never serialize the hash by accident (logs, JSON responses). */
  toJSON(): string {
    return '[HashedPin]';
  }

  toString(): string {
    return '[HashedPin]';
  }
}
