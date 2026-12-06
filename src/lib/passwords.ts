import { randomInt } from 'node:crypto';
import argon2 from 'argon2';
import { z } from 'zod';

// Passwords are hashed with argon2id (memory-hard, the current OWASP recommendation). The hash string
// carries its own salt and settings, so verify() needs nothing else.
const OPTIONS = { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export const hashPassword = (password: string): Promise<string> => argon2.hash(password, OPTIONS);

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false; // malformed hash
  }
}

/** A real argon2id hash of a random value: login checks unknown usernames against it, so the response time
 *  does not reveal which usernames exist. */
let dummy: Promise<string> | undefined;
export const dummyHash = (): Promise<string> => (dummy ??= hashPassword(`dummy-${randomInt(1e9)}`));

/** Password rule for staff: 8-128 characters with at least one letter and one digit. */
export const PasswordSchema = z
  .string()
  .min(8, 'At least 8 characters')
  .max(128, 'At most 128 characters')
  .regex(/[A-Za-z]/, 'Needs at least one letter')
  .regex(/\d/, 'Needs at least one digit');

// No look-alike characters (0/O, 1/l/I) so it can be read out at a counter.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

/** Temporary password for new users and resets, e.g. "Hq7mT4xkP2aW"; always has a letter and a digit. */
export function generateTemporaryPassword(length = 12): string {
  for (;;) {
    const pw = Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    if (/[A-Za-z]/.test(pw) && /\d/.test(pw)) return pw;
  }
}
