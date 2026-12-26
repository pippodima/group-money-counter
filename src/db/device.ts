/**
 * This install's identity.
 *
 * A device id is 16 lowercase hex characters — 64 bits — rather than a UUID.
 * It is not a UUID because it is embedded in the tail of every HLC and in
 * every event id, so it is repeated thousands of times in a log that has to
 * fit through a QR code. Dropping the hyphens and the unused version bits
 * roughly halves that overhead, and 64 random bits is far more than enough to
 * keep a handful of phones from colliding.
 *
 * It identifies the *install*, not the person. Reinstalling makes a new one,
 * which is harmless: it only ever has to be unique, never stable.
 *
 * What must never happen is one id numbering two different events, because
 * merge drops the second as something it already has. The next number is read
 * off the log, so the identity also carries the one thing the log forgets:
 * numbers spent on a group that has since been deleted from this phone.
 */

/**
 * Where the identity lives in the `meta` store.
 *
 * Installs from before `seqFloor` kept a bare id under `deviceId`. That row is
 * ignored on purpose: such an install may already have deleted a group and
 * started renumbering, and nothing on it says so. A new id is always safe.
 */
export const DEVICE_KEY = 'device';

export interface Device {
  id: string;
  /** Sequence numbers below this are spent, whatever the log says. */
  seqFloor: number;
}

const BYTES = 8;

function generate(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(BYTES));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function isDevice(value: unknown): value is Device {
  if (typeof value !== 'object' || value === null) return false;
  const { id, seqFloor } = value as Partial<Device>;
  return typeof id === 'string' && /^[0-9a-f]{16}$/.test(id) && Number.isSafeInteger(seqFloor);
}

/** The stored identity, or a new one if there is none worth keeping. */
export function deviceFrom(stored: unknown): Device {
  return isDevice(stored) ? stored : { id: generate(), seqFloor: 0 };
}
