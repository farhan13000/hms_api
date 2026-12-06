import { uuidv7 } from 'uuidv7';

/** New primary key: UUIDv7 (time-ordered, so new rows land at the end of the index). Prisma models also
 *  default to uuid(7); use this when an id is needed before the insert (raw SQL, files, idempotency). */
export const newId = (): string => uuidv7();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isUuid = (value: string): boolean => UUID.test(value);
