/**
 * The live ledger: events on disk, folded state in memory.
 *
 * A single module-level store rather than React context — there is exactly
 * one ledger per app, and `useSyncExternalStore` gives components a
 * consistent view of it without a provider tree.
 *
 * Every mutation goes through `appendTo`, which stamps events with the local
 * clock, writes them, and refolds. There is no other way to change state.
 *
 * A write that fails does not throw. It puts the reason in `failure`, which
 * the app shows wherever the user is, and tells its caller with `false` or
 * `undefined`. Most changes are a tap with nothing waiting on it, and a
 * rejection there would reach nobody.
 */

import { useSyncExternalStore } from 'react';
import { type Envelope, type Event, envelopeId } from '../core/events.js';
import { fold, groupsIn } from '../core/fold.js';
import { type Hlc, decodeHlc, encodeHlc, hlcReceive, hlcSend, initialHlc } from '../core/hlc.js';
import { EMPTY_STATE, type GroupId, type LedgerState } from '../core/types.js';
import {
  appendEvents,
  appendOwnEvents,
  deleteGroupEvents,
  getDeviceId,
  getMeta,
  readAllEvents,
  setMeta,
} from '../db/database.js';

/** Enough of a group to list and pick it, without folding it twice. */
export interface GroupSummary {
  id: GroupId;
  name: string;
  currency: string;
  expenses: number;
}

export interface LedgerView {
  ready: boolean;
  /** The group being looked at. Undefined only when there are none. */
  groupId: GroupId | undefined;
  /** Every group on this device, oldest first. */
  groups: GroupSummary[];
  state: LedgerState;
  deviceId: string;
  /** Events in the active group. */
  eventCount: number;
  /** Why the ledger could not be opened at all. */
  error: string | undefined;
  /** Why the last change was not saved. Cleared by the next one that is. */
  failure: string | undefined;
}

/** Remembers which group was open, so a relaunch returns to it. */
const ACTIVE_GROUP = 'activeGroup';

let envelopes: Envelope[] = [];
let clock: Hlc = initialHlc('0');
let deviceId = '';
let groupId: GroupId | undefined;
let failure: string | undefined;

let view: LedgerView = {
  ready: false,
  groupId: undefined,
  groups: [],
  state: EMPTY_STATE,
  deviceId: '',
  eventCount: 0,
  error: undefined,
  failure: undefined,
};

const listeners = new Set<() => void>();

function publish(): void {
  // core's groupsIn sorts by id, which is canonical but random-looking — ids
  // are random hex, so the list order would shuffle between groups. Ordering
  // by each group's earliest event puts them in the order they were started.
  const firstSeen = new Map<GroupId, string>();
  for (const envelope of envelopes) {
    const seen = firstSeen.get(envelope.groupId);
    if (seen === undefined || envelope.hlc < seen) firstSeen.set(envelope.groupId, envelope.hlc);
  }

  const ids = groupsIn(envelopes).sort((a, b) => {
    const left = firstSeen.get(a) ?? '';
    const right = firstSeen.get(b) ?? '';
    return left < right ? -1 : left > right ? 1 : 0;
  });

  const groups = ids.map((id): GroupSummary => {
    const state = fold(envelopes, id);
    return {
      id,
      name: state.group?.name ?? 'Untitled group',
      currency: state.group?.currency ?? 'EUR',
      expenses: state.expenses.filter((expense) => !expense.deleted).length,
    };
  });

  // A remembered group can vanish only if the database was cleared between
  // sessions; fall back rather than showing an empty ledger for a live one.
  if (groupId !== undefined && !ids.includes(groupId)) groupId = undefined;
  groupId ??= ids[0];

  view = {
    ready: true,
    groupId,
    groups,
    state: groupId ? fold(envelopes, groupId) : EMPTY_STATE,
    deviceId,
    eventCount: groupId
      ? envelopes.filter((envelope) => envelope.groupId === groupId).length
      : 0,
    error: undefined,
    failure,
  };
  for (const listener of listeners) listener();
}

/** Runs a write, and if it fails says so instead of throwing. */
async function saving<T>(write: () => Promise<T>): Promise<T | undefined> {
  try {
    const result = await write();
    if (failure !== undefined) dismissFailure();
    return result;
  } catch (cause) {
    failure =
      cause instanceof DOMException && cause.name === 'QuotaExceededError'
        ? 'Not saved: this phone is out of space. Free some up, then try again.'
        : `Not saved. Try again, and if it keeps happening close the app and reopen it. (${
            cause instanceof Error ? cause.message : String(cause)
          })`;
    publish();
    return undefined;
  }
}

export function dismissFailure(): void {
  failure = undefined;
  publish();
}

/** Random lowercase hex. Short on purpose — ids ride along in every QR frame. */
export function newId(bytes = 8): string {
  const values = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(values, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Loads the log and seeds the clock.
 *
 * The clock is recovered from the highest HLC in the log rather than stored
 * separately, so it stays monotonic across restarts without a second piece of
 * state that could fall out of step with the events.
 */
export async function initLedger(): Promise<void> {
  try {
    deviceId = await getDeviceId();
    envelopes = (await readAllEvents()) as Envelope[];

    const highest = envelopes.reduce((max, envelope) => (envelope.hlc > max ? envelope.hlc : max), '');
    clock = highest
      ? hlcReceive(initialHlc(deviceId), decodeHlc(highest), Date.now())
      : initialHlc(deviceId);

    groupId = await getMeta<GroupId>(ACTIVE_GROUP);
    publish();
  } catch (cause) {
    view = {
      ...view,
      ready: true,
      error: cause instanceof Error ? cause.message : String(cause),
    };
    for (const listener of listeners) listener();
  }
}

/** Switches which group the app is looking at, and remembers the choice. */
export async function setActiveGroup(id: GroupId): Promise<void> {
  groupId = id;
  publish();
  await rememberGroup();
}

/**
 * Kept apart from the writes it follows. By then those are on disk, and
 * reporting them as failed would have somebody enter the same expense twice.
 */
async function rememberGroup(): Promise<void> {
  await saving(() => setMeta(ACTIVE_GROUP, groupId));
}

/**
 * Starts a new group and makes it active.
 *
 * The id is minted here and named explicitly, so that the very first events
 * already belong to it — otherwise creating a second group would file its
 * `group.init` under the first.
 *
 * Returns the id, or undefined if the group could not be saved.
 */
export async function createGroup(
  name: string,
  currency: string,
  memberNames: readonly string[],
): Promise<GroupId | undefined> {
  const id = newId();
  const saved = await appendTo(
    id,
    { t: 'group.init', name, currency },
    ...memberNames.map((memberName): Event => ({
      t: 'member.add',
      memberId: newId(6),
      name: memberName,
    })),
  );
  if (!saved) return undefined;
  await setActiveGroup(id);
  return id;
}

/**
 * Removes a group from this device, permanently.
 *
 * Local only, and irreversible here — but not globally: anyone else still
 * holding the group can hand it back through a sync, and a backup file will
 * restore it. Callers should say so before asking.
 *
 * Returns how many events went, or undefined if the group is still there.
 */
export async function deleteGroup(id: GroupId): Promise<number | undefined> {
  const removed = await saving(() => deleteGroupEvents(id));
  if (removed === undefined) return undefined;

  // publish() falls back to the oldest remaining group when the open one has
  // gone; remember that choice so a relaunch does not land somewhere else.
  envelopes = envelopes.filter((envelope) => envelope.groupId !== id);
  publish();
  await rememberGroup();

  return removed;
}

/** Appends events to the group on screen, or to a new one if there is none. */
export async function append(...events: readonly Event[]): Promise<boolean> {
  return appendTo(groupId ?? newId(), ...events);
}

/**
 * Appends events to a given group, atomically as far as the caller is concerned.
 *
 * Several events are often one user action — creating a group also adds its
 * members — so they are stamped and written together.
 *
 * Anything written later than the tap that caused it must come through here
 * rather than `append`: by then the group on screen may be a different one.
 *
 * True once the events are on disk. False means none of them are.
 */
export async function appendTo(target: GroupId, ...events: readonly Event[]): Promise<boolean> {
  if (events.length === 0) return true;

  const fresh = await saving(() =>
    appendOwnEvents((id, firstSeq) => {
      deviceId = id;
      clock = { ...clock, node: id };
      return events.map((body, i): Envelope => {
        clock = hlcSend(clock, Date.now());
        return { id: envelopeId(id, firstSeq + i), hlc: encodeHlc(clock), groupId: target, body };
      });
    }),
  );
  if (!fresh) return false;

  envelopes = [...envelopes, ...fresh];
  if (groupId === undefined) await setActiveGroup(target);
  else publish();
  return true;
}

/** What a merge actually changed, for reporting back to the user. */
export interface MergeResult {
  events: number;
  expenses: number;
  settlements: number;
  members: number;
  /** The group the events landed in, which need not be the active one. */
  groupId: GroupId | undefined;
  /** True when this device had never seen that group before. */
  isNewGroup: boolean;
}

const NOTHING_MERGED: MergeResult = {
  events: 0,
  expenses: 0,
  settlements: 0,
  members: 0,
  groupId: undefined,
  isNewGroup: false,
};

/**
 * Merges a log from elsewhere — an import, or later a QR scan.
 *
 * The local clock is advanced past everything observed, so anything stamped
 * afterwards sorts correctly against the events just learned.
 *
 * Mechanical by design: it stores what it is given and reports what changed.
 * Deciding whether a log *should* be merged — whether it belongs to this
 * group at all — is the caller's business, because an import and a scan want
 * to ask the user different things about it.
 *
 * Returns undefined if it could not be stored, in which case none of it was.
 */
export async function merge(incoming: readonly Envelope[]): Promise<MergeResult | undefined> {
  const known = new Set(envelopes.map((envelope) => envelope.id));
  const fresh = incoming.filter((envelope) => !known.has(envelope.id));
  if (fresh.length === 0) return NOTHING_MERGED;

  // Counts are reported for the group the events belong to, which is not
  // necessarily the one on screen — a scan can carry a group this device has
  // never seen, and "added 0 expenses" would be a lie about it.
  const target = fresh[0]?.groupId;
  const isNewGroup = target !== undefined && !groupsIn(envelopes).includes(target);
  const before = target ? fold(envelopes, target) : EMPTY_STATE;

  const now = Date.now();
  for (const envelope of fresh) clock = hlcReceive(clock, decodeHlc(envelope.hlc), now);

  if (!(await saving(() => appendEvents(fresh)))) return undefined;
  envelopes = [...envelopes, ...fresh];
  publish();

  const after = target ? fold(envelopes, target) : EMPTY_STATE;
  return {
    events: fresh.length,
    expenses: after.expenses.length - before.expenses.length,
    settlements: after.settlements.length - before.settlements.length,
    members: after.members.length - before.members.length,
    groupId: target,
    isNewGroup,
  };
}

/** The whole log across every group. */
export function allEnvelopes(): readonly Envelope[] {
  return envelopes;
}

/**
 * Just the active group's events — what export and sync should send.
 *
 * Sharing the whole log would hand someone every other group on the device,
 * which is nobody's intention when they tap "show my ledger".
 */
export function activeEnvelopes(): readonly Envelope[] {
  return groupId === undefined
    ? []
    : envelopes.filter((envelope) => envelope.groupId === groupId);
}

/** The current view outside React — for export, sync, and tests. */
export function ledgerView(): LedgerView {
  return view;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useLedger(): LedgerView {
  return useSyncExternalStore(
    subscribe,
    () => view,
    () => view,
  );
}
