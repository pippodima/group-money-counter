import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  firstDamaged,
  type Envelope,
  isEnvelope,
  isEvent,
  mergeEnvelopes,
  nextSeq,
  parseEnvelopeId,
} from './events.js';
import { arbLog } from '../testing/ledger.js';

describe('isEnvelope', () => {
  // The failure that would matter most: a validator strict enough to reject
  // the app's own output would make every backup unreadable.
  it('accepts everything this app produces', () => {
    fc.assert(
      fc.property(arbLog, (log) => {
        for (const envelope of log) expect(isEnvelope(envelope), JSON.stringify(envelope)).toBe(true);
      }),
    );
  });

  it('survives a round trip through JSON', () => {
    fc.assert(
      fc.property(arbLog, (log) => {
        for (const envelope of JSON.parse(JSON.stringify(log))) {
          expect(isEnvelope(envelope)).toBe(true);
        }
      }),
    );
  });

  const valid = {
    id: 'aaaa:0',
    hlc: '001700000000001-0000-aaaa',
    groupId: 'g1',
    body: { t: 'group.init', name: 'Trip', currency: 'EUR' },
  };

  it('rejects a missing or malformed envelope shell', () => {
    for (const broken of [
      null,
      [],
      'string',
      {},
      { ...valid, id: 'no-colon' },
      { ...valid, id: 'AAAA:0' }, // device ids are lowercase hex
      { ...valid, hlc: '1700000000001-0000-aaaa' }, // millis not padded
      { ...valid, hlc: 'yesterday' },
      { ...valid, groupId: '' },
      { ...valid, body: undefined },
    ]) {
      expect(isEnvelope(broken), JSON.stringify(broken)).toBe(false);
    }
  });
});

describe('isEvent', () => {
  it('rejects an unknown event type', () => {
    expect(isEvent({ t: 'expense.explode', expenseId: 'e1' })).toBe(false);
    expect(isEvent({ t: 'group.init' })).toBe(false);
  });

  it('rejects a split it could not later compute', () => {
    const withSplit = (split: unknown) => ({
      t: 'expense.create',
      expenseId: 'e1',
      fields: {
        description: 'Dinner',
        totalCents: 1000,
        date: '2026-08-11',
        payers: [{ memberId: 'm0', amountCents: 1000 }],
        split,
      },
    });

    expect(isEvent(withSplit({ mode: 'equal', among: ['m0'] }))).toBe(true);
    expect(isEvent(withSplit({ mode: 'equal', among: 'm0' }))).toBe(false);
    expect(isEvent(withSplit({ mode: 'weights', weights: { m0: -1 }, display: 'shares' }))).toBe(
      false,
    );
    expect(isEvent(withSplit({ mode: 'weights', weights: { m0: 1 }, display: 'lots' }))).toBe(false);
    expect(isEvent(withSplit({ mode: 'exact', amounts: { m0: 10.5 } }))).toBe(false);
    expect(isEvent(withSplit({ mode: 'guess' }))).toBe(false);
  });

  it('rejects a date that is not a calendar day', () => {
    expect(
      isEvent({
        t: 'settlement.create',
        settlementId: 's1',
        fields: {
          fromMemberId: 'm0',
          toMemberId: 'm1',
          amountCents: 100,
          date: 'tuesday',
          note: '',
        },
      }),
    ).toBe(false);
  });

  it('accepts a patch carrying only some of the fields', () => {
    expect(isEvent({ t: 'expense.update', expenseId: 'e1', patch: {} })).toBe(true);
    expect(isEvent({ t: 'expense.update', expenseId: 'e1', patch: { description: 'Late' } })).toBe(
      true,
    );
    expect(isEvent({ t: 'expense.update', expenseId: 'e1', patch: { description: 5 } })).toBe(false);
  });

  const amounts = {
    totalCents: 1000,
    payers: [{ memberId: 'm0', amountCents: 1000 }],
    split: { mode: 'exact', amounts: { m0: 600, m1: 400 } },
  };
  const dinner = { description: 'Dinner', date: '2026-08-11', ...amounts };

  it('rejects an expense whose amounts disagree with its total', () => {
    // Any of these would be stored for good, and then throw on every screen
    // that works out a balance.
    const create = (fields: unknown) => isEvent({ t: 'expense.create', expenseId: 'e1', fields });

    expect(create(dinner)).toBe(true);
    expect(create({ ...dinner, split: { mode: 'exact', amounts: { m0: 900 } } })).toBe(false);
    expect(create({ ...dinner, payers: [{ memberId: 'm0', amountCents: 900 }] })).toBe(false);
    expect(create({ ...dinner, split: { mode: 'equal', among: [] } })).toBe(false);
    expect(create({ ...dinner, split: { mode: 'equal', among: ['m0', 'm0'] } })).toBe(false);
    expect(
      create({ ...dinner, split: { mode: 'weights', weights: { m0: 0 }, display: 'shares' } }),
    ).toBe(false);
  });

  it('rejects a patch that changes some amounts and leaves the rest behind', () => {
    // Fine on its own, but nothing here can tell whether it still adds up
    // against the expense it lands on.
    const update = (patch: unknown) => isEvent({ t: 'expense.update', expenseId: 'e1', patch });

    expect(update(amounts)).toBe(true);
    expect(update({ totalCents: 1000 })).toBe(false);
    expect(update({ split: amounts.split })).toBe(false);
    expect(update({ ...amounts, totalCents: 1200 })).toBe(false);
  });

  it('rejects amounts too large to add up exactly', () => {
    expect(
      isEvent({
        t: 'expense.create',
        expenseId: 'e1',
        fields: {
          ...dinner,
          totalCents: 1e300,
          payers: [{ memberId: 'm0', amountCents: 1e300 }],
          split: { mode: 'equal', among: ['m0'] },
        },
      }),
    ).toBe(false);
  });

  it('rejects a payment for nothing, or from someone to themselves', () => {
    const pay = (fields: object) =>
      isEvent({
        t: 'settlement.create',
        settlementId: 's1',
        fields: {
          fromMemberId: 'm0',
          toMemberId: 'm1',
          amountCents: 100,
          date: '2026-08-11',
          note: '',
          ...fields,
        },
      });

    expect(pay({})).toBe(true);
    expect(pay({ amountCents: 0 })).toBe(false);
    expect(pay({ amountCents: -100 })).toBe(false);
    expect(pay({ toMemberId: 'm0' })).toBe(false);
    expect(pay({ date: '2026-02-31' })).toBe(false);
  });
});

describe('firstDamaged', () => {
  const NOW = Date.UTC(2026, 11, 26);
  const YEAR = 365 * 24 * 60 * 60 * 1000;

  const stamped = (millis: number, id = 'aaaa:0') => ({
    id,
    hlc: `${String(millis).padStart(15, '0')}-0000-aaaa`,
    groupId: 'g1',
    body: { t: 'group.rename', name: 'Trip' },
  });

  it('finds nothing wrong with an ordinary log', () => {
    expect(firstDamaged([stamped(NOW), stamped(NOW + 1, 'aaaa:1')], NOW)).toBe(-1);
  });

  it('points at the entry that is not an event', () => {
    expect(firstDamaged([stamped(NOW), { id: 'bad' }], NOW)).toBe(1);
  });

  it('refuses a stamp no clock could have made', () => {
    // Taking it in drags this phone's clock to the end of its range, after
    // which nothing can be stamped and so nothing can be saved.
    expect(firstDamaged([stamped(999_999_999_999_999)], NOW)).toBe(0);
  });

  it('puts up with a phone whose clock is merely wrong', () => {
    expect(firstDamaged([stamped(NOW + 10 * YEAR)], NOW)).toBe(-1);
    // This phone being the wrong one: set to 1970, everything is the future.
    expect(firstDamaged([stamped(NOW)], 0)).toBe(-1);
  });
});

describe('envelope ids', () => {
  it('round-trips device and sequence', () => {
    expect(parseEnvelopeId('a91f4c2e:17')).toEqual({ deviceId: 'a91f4c2e', seq: 17 });
  });

  it('hands out a sequence that no existing event uses', () => {
    fc.assert(
      fc.property(arbLog, (log) => {
        const next = nextSeq(log, 'aaaa');
        expect(log.some((envelope) => envelope.id === `aaaa:${next}`)).toBe(false);
      }),
    );
  });

  it('starts at zero for a device that has written nothing', () => {
    expect(nextSeq([], 'beef')).toBe(0);
  });
});

describe('mergeEnvelopes', () => {
  it('keeps the first copy of a repeated id', () => {
    const copy = (name: string): Envelope => ({
      id: 'aaaa:0',
      hlc: '001700000000001-0000-aaaa',
      groupId: 'g1',
      body: { t: 'group.rename', name },
    });

    // Events are immutable, so a shared id can only mean one copy is corrupt.
    // Preferring the one already held means a bad import cannot displace it.
    const merged = mergeEnvelopes([copy('Mine')], [copy('Theirs')]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.body).toEqual({ t: 'group.rename', name: 'Mine' });
  });
});
