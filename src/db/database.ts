/**
 * IndexedDB access. The event log is the only durable truth; groups,
 * expenses and balances are all derived by folding it (DESIGN.md §9).
 *
 * This layer is deliberately thin and dumb. It stores and retrieves
 * envelopes; it never interprets them.
 */

import { type DBSchema, type IDBPDatabase, type IDBPTransaction, openDB } from 'idb';
import { nextSeq } from '../core/events.js';
import { DEVICE_KEY, type Device, deviceFrom } from './device.js';

const DB_NAME = 'group-money-counter';
const DB_VERSION = 1;

/** An event envelope exactly as it sits on disk. */
export interface StoredEnvelope {
  /** `${deviceId}:${seq}` — unique without any coordination between devices. */
  id: string;
  /** Encoded HLC. Sortable as a plain string. */
  hlc: string;
  groupId: string;
  /** The event itself. Opaque here; interpreted by src/core. */
  body: unknown;
}

interface Schema extends DBSchema {
  events: {
    key: string;
    value: StoredEnvelope;
    indexes: { 'by-group-hlc': [string, string] };
  };
  meta: {
    key: string;
    value: unknown;
  };
}

let handle: Promise<IDBPDatabase<Schema>> | undefined;

export function db(): Promise<IDBPDatabase<Schema>> {
  handle ??= openDB<Schema>(DB_NAME, DB_VERSION, {
    upgrade(database) {
      const events = database.createObjectStore('events', { keyPath: 'id' });
      events.createIndex('by-group-hlc', ['groupId', 'hlc']);
      database.createObjectStore('meta');
    },
    // Browsers may drop the connection under a running app. Forgetting it
    // makes the next call open a new one; otherwise every write until the
    // next launch would fail against a dead handle.
    terminated() {
      handle = undefined;
    },
  });
  return handle;
}

// ------------------------------------------------------------------ meta

export async function getMeta<T>(key: string): Promise<T | undefined> {
  return (await db()).get('meta', key) as Promise<T | undefined>;
}

export async function setMeta(key: string, value: unknown): Promise<void> {
  await (await db()).put('meta', value, key);
}

// ---------------------------------------------------------------- device

/**
 * Identity and numbering are only ever read inside the transaction that acts
 * on them. IndexedDB runs overlapping read-write transactions one at a time,
 * across tabs as well as within one, so that is what stops two writers from
 * being given the same number.
 */
type LogTransaction = IDBPTransaction<Schema, ('events' | 'meta')[], 'readwrite'>;

async function openLog(): Promise<LogTransaction> {
  return (await db()).transaction(['events', 'meta'], 'readwrite');
}

async function readDevice(tx: LogTransaction): Promise<Device> {
  const meta = tx.objectStore('meta');
  const stored = await meta.get(DEVICE_KEY);
  const device = deviceFrom(stored);
  if (device !== stored) await meta.put(device, DEVICE_KEY);
  return device;
}

/** The first sequence number this device has never used. */
async function freeSeq(tx: LogTransaction, device: Device): Promise<number> {
  const own = IDBKeyRange.bound(`${device.id}:`, `${device.id}:\uffff`);
  const ids = await tx.objectStore('events').getAllKeys(own);
  return Math.max(device.seqFloor, nextSeq(ids.map((id) => ({ id })), device.id));
}

export async function getDeviceId(): Promise<string> {
  const tx = await openLog();
  const device = await readDevice(tx);
  await tx.done;
  return device.id;
}

// ---------------------------------------------------------------- events

/** Every envelope for a group, already ordered by HLC. */
export async function readEvents(groupId: string): Promise<StoredEnvelope[]> {
  return (await db()).getAllFromIndex(
    'events',
    'by-group-hlc',
    IDBKeyRange.bound([groupId, ''], [groupId, '￿']),
  );
}

export async function readAllEvents(): Promise<StoredEnvelope[]> {
  return (await db()).getAll('events');
}

/**
 * Writes envelopes, skipping any already present.
 *
 * Events are immutable, so two envelopes sharing an id are identical and
 * there is nothing to reconcile — which is what makes merging a set union
 * (DESIGN.md §3). Existing rows are left untouched rather than overwritten so
 * that a corrupted incoming copy can never clobber a good local one.
 *
 * Returns the ids actually added, which the merge summary reports to the user.
 */
export async function appendEvents(envelopes: readonly StoredEnvelope[]): Promise<string[]> {
  if (envelopes.length === 0) return [];

  const tx = (await db()).transaction('events', 'readwrite');
  const store = tx.objectStore('events');
  const added: string[] = [];

  await Promise.all(
    envelopes.map(async (envelope) => {
      if ((await store.getKey(envelope.id)) === undefined) {
        await store.put(envelope);
        added.push(envelope.id);
      }
    }),
  );

  await tx.done;
  return added;
}

/**
 * Writes events authored here, under ids nothing else has.
 *
 * `stamp` is handed the device id and the first free sequence number, and
 * returns the finished envelopes. It must not await anything: the transaction
 * would close underneath it.
 *
 * Uses `add` where `appendEvents` skips. A clash here would be a new event
 * about to be lost, so it has to fail rather than pass for a duplicate.
 */
export async function appendOwnEvents<T extends StoredEnvelope>(
  stamp: (deviceId: string, seq: number) => T[],
): Promise<T[]> {
  const tx = await openLog();
  const device = await readDevice(tx);
  const envelopes = stamp(device.id, await freeSeq(tx, device));

  const events = tx.objectStore('events');
  await Promise.all([...envelopes.map((envelope) => events.add(envelope)), tx.done]);
  return envelopes;
}

/**
 * Permanently removes a group's events from this device.
 *
 * The only destructive operation in the app. It is deliberately *local*: the
 * log is append-only and there is no way to reach anyone else's copy, so this
 * frees the storage here and nothing more. Syncing afterwards with someone who
 * still has the group brings it straight back.
 *
 * Those other copies are also why the numbers used here are marked as spent:
 * a later event reusing one would be taken for the event they already hold.
 */
export async function deleteGroupEvents(groupId: string): Promise<number> {
  const tx = await openLog();
  const device = await readDevice(tx);
  await tx.objectStore('meta').put({ ...device, seqFloor: await freeSeq(tx, device) }, DEVICE_KEY);

  const index = tx.objectStore('events').index('by-group-hlc');

  let removed = 0;
  for await (const cursor of index.iterate(
    IDBKeyRange.bound([groupId, ''], [groupId, '\uffff']),
  )) {
    await cursor.delete();
    removed++;
  }

  await tx.done;
  return removed;
}

export async function countEvents(): Promise<number> {
  return (await db()).count('events');
}
