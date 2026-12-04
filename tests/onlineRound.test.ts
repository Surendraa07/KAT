import { describe, it, expect, vi, afterEach } from 'vitest';
import { GRACE_MS, Rooms } from '../server/rooms';
import { SETTINGS } from '../src/settings';
import { botArrange } from '../src/game/bot';
import { readGroups, resolveRound, validateArrangement } from '../src/game/round';
import type { Card } from '../src/game/card';
import type { ServerMessage } from '../src/net/protocol';

type Msg<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;

// A pretend network, like in rooms.test.ts, plus helpers to start a room with some players.
function setup(playerCount: number, startingBalance?: number) {
  const inbox = new Map<string, ServerMessage[]>();
  const rooms = new Rooms((id, msg) => inbox.set(id, [...(inbox.get(id) ?? []), msg]), Math.random, startingBalance);
  const ids = Array.from({ length: playerCount }, (_, i) => `p${i}`);
  rooms.handle(ids[0], { type: 'create', name: 'Host' });
  const code = (inbox.get(ids[0])![0] as Msg<'joined'>).code;
  ids.slice(1).forEach((id) => rooms.handle(id, { type: 'join', code, name: id }));

  const lastOf = <T extends ServerMessage['type']>(id: string, type: T) =>
    (inbox.get(id) ?? []).filter((m) => m.type === type).at(-1) as Msg<T> | undefined;
  const cardsOf = (id: string) => lastOf(id, 'dealt')!.cards;
  /** Every player confirms a sensible arrangement of their own cards. */
  const arrangeAll = (who = ids) => who.forEach((id) => rooms.handle(id, { type: 'arrange', groups: botArrange(cardsOf(id)) }));
  return { rooms, inbox, ids, lastOf, cardsOf, arrangeAll };
}

const key = (c: Card) => `${c.rank}${c.suit}`;

describe('online round', () => {
  it('only lets the host start, and only with 2 or more players', () => {
    const solo = setup(1);
    solo.rooms.handle('p0', { type: 'start' });
    expect(solo.lastOf('p0', 'error')!.message).toBe('You need at least 2 players to start.');

    const { rooms, lastOf } = setup(2);
    rooms.handle('p1', { type: 'start' });
    expect(lastOf('p1', 'error')!.message).toBe('Only the host can start a round.');
    expect(lastOf('p1', 'dealt')).toBeUndefined();
  });

  it('deals each player 9 cards of their own, and nobody gets anyone else’s', () => {
    const { rooms, ids, inbox, cardsOf, lastOf } = setup(3);
    rooms.handle('p0', { type: 'start' });
    const all = ids.flatMap((id) => cardsOf(id).map(key));
    expect(all).toHaveLength(27);
    expect(new Set(all).size).toBe(27); // no card dealt twice
    expect(lastOf('p1', 'room')!.playing).toBe(true);
    // Each player received exactly one 'dealt' message, holding only their 9 cards.
    for (const id of ids) expect(inbox.get(id)!.filter((m) => m.type === 'dealt')).toHaveLength(1);
  });

  it('refuses cards the player was not dealt, and groups in the wrong order', () => {
    const { rooms, cardsOf, lastOf } = setup(2);
    rooms.handle('p0', { type: 'start' });

    const stolen = [...cardsOf('p1').slice(0, 1), ...cardsOf('p0').slice(1)];
    rooms.handle('p0', { type: 'arrange', groups: [stolen.slice(0, 3), stolen.slice(3, 6), stolen.slice(6)] });
    expect(lastOf('p0', 'error')!.message).toBe('Those are not your cards.');

    const best = botArrange(cardsOf('p0'));
    rooms.handle('p0', { type: 'arrange', groups: [best[2], best[1], best[0]] }); // weakest first
    // (unless all three groups happen to be exactly equal, which is practically impossible)
    expect(lastOf('p0', 'error')!.message).toMatch(/must be at least as strong/);
    expect(lastOf('p0', 'arranged')).toBeUndefined();
  });

  it('tells everyone who is ready, and reveals only after all have confirmed', () => {
    const { rooms, ids, lastOf, cardsOf, arrangeAll } = setup(3);
    rooms.handle('p0', { type: 'start' });
    arrangeAll(['p0', 'p1']);
    expect(lastOf('p2', 'arranged')!.ready).toEqual(['p0', 'p1']);
    expect(lastOf('p2', 'reveal')).toBeUndefined();

    arrangeAll(['p2']);
    const reveal = lastOf('p1', 'reveal')!;
    expect(reveal.arrangements.map((a) => a.id)).toEqual(ids);
    // The server's result matches the rules engine.
    const result = resolveRound(ids.map((id) => botArrange(cardsOf(id))));
    expect(reveal.showWinners).toEqual(result.showWinners.map((p) => (p === null ? null : ids[p])));
    expect(reveal.winner).toBe(result.winner === null ? null : ids[result.winner]);
    expect(lastOf('p1', 'room')!.playing).toBe(false);

    // The host can deal the next round.
    rooms.handle('p0', { type: 'start' });
    expect(lastOf('p2', 'dealt')!.round).toBe(2);
  });

  it('finishes the round if the player everyone waits for leaves', () => {
    const { rooms, lastOf, arrangeAll } = setup(3);
    rooms.handle('p0', { type: 'start' });
    arrangeAll(['p0', 'p1']);
    rooms.disconnect('p2');
    expect(lastOf('p0', 'reveal')!.arrangements.map((a) => a.id)).toEqual(['p0', 'p1']);
  });

  it('stops the round when fewer than 2 players are left', () => {
    const { rooms, lastOf } = setup(2);
    rooms.handle('p0', { type: 'start' });
    rooms.handle('p1', { type: 'leave' });
    expect(lastOf('p0', 'cancelled')).toBeDefined();
    expect(lastOf('p0', 'room')!.playing).toBe(false);
  });

  it('makes a player who joins mid-round wait for the next one', () => {
    const { rooms, lastOf } = setup(2);
    rooms.handle('p0', { type: 'start' });
    const code = lastOf('p0', 'room')!.code;
    rooms.handle('late', { type: 'join', code, name: 'Late' });
    expect(lastOf('late', 'room')!.playing).toBe(true);
    expect(lastOf('late', 'dealt')).toBeUndefined();
    rooms.handle('late', { type: 'arrange', groups: [] });
    expect(lastOf('late', 'error')!.message).toBe("You're not in a round right now.");
  });
});

describe('arranging time limit', () => {
  afterEach(() => vi.useRealTimers());
  const timeLimit = SETTINGS.arrangeSeconds * 1000 + GRACE_MS;

  it('tells players how long they have', () => {
    const { rooms, lastOf } = setup(2);
    rooms.handle('p0', { type: 'start' });
    expect(lastOf('p1', 'dealt')!.seconds).toBe(SETTINGS.arrangeSeconds);
  });

  it("plays a slow player's cards when time runs out, strongest group first", () => {
    vi.useFakeTimers();
    const { rooms, lastOf, cardsOf, arrangeAll } = setup(3);
    rooms.handle('p0', { type: 'start' });
    arrangeAll(['p0']);
    vi.advanceTimersByTime(timeLimit - 1);
    expect(lastOf('p0', 'reveal')).toBeUndefined(); // not yet

    vi.advanceTimersByTime(1);
    const reveal = lastOf('p0', 'reveal')!;
    expect(reveal.arrangements.map((a) => a.id)).toEqual(['p0', 'p1', 'p2']);
    for (const id of ['p1', 'p2']) {
      const groups = reveal.arrangements.find((a) => a.id === id)!.groups;
      expect(validateArrangement(groups)).toBeNull(); // always a legal order
      expect(groups.flat().map(key).sort()).toEqual(cardsOf(id).map(key).sort()); // their own cards
    }
  });

  it('skips the wait when everyone is ready, and the old clock never fires', () => {
    vi.useFakeTimers();
    const { rooms, inbox, arrangeAll } = setup(2);
    rooms.handle('p0', { type: 'start' });
    arrangeAll();
    expect(vi.getTimerCount()).toBe(0); // the time limit was cancelled
    const reveals = () => inbox.get('p0')!.filter((m) => m.type === 'reveal').length;
    expect(reveals()).toBe(1);
    vi.advanceTimersByTime(timeLimit);
    expect(reveals()).toBe(1);
  });

  it('stops the clock when the round is cancelled', () => {
    vi.useFakeTimers();
    const { rooms } = setup(2);
    rooms.handle('p0', { type: 'start' });
    rooms.handle('p1', { type: 'leave' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('online coins', () => {
  const { ante, startingBalance } = SETTINGS;
  const balances = (room: Msg<'room'>) => Object.fromEntries(room.players.map((p) => [p.id, p.balance]));

  it('takes the ante from everyone into the pot when a round is dealt', () => {
    const { rooms, lastOf } = setup(3);
    rooms.handle('p0', { type: 'start' });
    expect(lastOf('p1', 'dealt')!.pot).toBe(3 * ante);
    expect(lastOf('p1', 'dealt')!.players.every((p) => p.balance === startingBalance - ante)).toBe(true);
    expect(lastOf('p1', 'room')!.pot).toBe(3 * ante);
  });

  it('gives the winner the whole pot, or carries it over on a kitti', () => {
    const { rooms, lastOf, arrangeAll } = setup(3);
    rooms.handle('p0', { type: 'start' });
    arrangeAll();
    const reveal = lastOf('p0', 'reveal')!;
    expect(reveal.pot).toBe(3 * ante);
    const room = lastOf('p0', 'room')!;
    const after = balances(room);
    if (reveal.winner) {
      expect(after[reveal.winner]).toBe(startingBalance - ante + 3 * ante);
      expect(room.pot).toBe(0);
    } else {
      expect(room.pot).toBe(3 * ante); // kitti: the pot stays in the middle
    }
    // Coins are never made or lost: wallets + pot always add up to what everyone started with.
    expect(Object.values(after).reduce((a, b) => a + b, 0) + room.pot).toBe(3 * startingBalance);
  });

  it('keeps a leaving player’s ante in the pot', () => {
    const { rooms, lastOf } = setup(3);
    rooms.handle('p0', { type: 'start' });
    rooms.handle('p2', { type: 'leave' });
    expect(lastOf('p0', 'room')!.pot).toBe(3 * ante);
  });

  it('ends the game when only one player can pay, sits out a broke player, and restarts', () => {
    // Everyone starts with exactly one ante, so after a round with a winner the loser is broke.
    const { rooms, inbox, lastOf, arrangeAll } = setup(2, ante);
    let reveal: Msg<'reveal'>;
    let tries = 0;
    do {
      rooms.handle('p0', { type: 'start' }); // a kitti leaves both broke, so this starts a new game
      arrangeAll(['p0', 'p1']);
      reveal = lastOf('p0', 'reveal')!;
    } while (reveal.winner === null && ++tries < 50);
    expect(reveal.gameOver).toBe(true);
    const loser = reveal.winner === 'p0' ? 'p1' : 'p0';
    expect(balances(lastOf('p0', 'room')!)).toEqual({ [reveal.winner!]: 2 * ante, [loser]: 0 });

    // A newcomer can pay, so the game goes on: the broke player sits out and watches.
    const code = lastOf('p0', 'room')!.code;
    rooms.handle('p2', { type: 'join', code, name: 'New' });
    rooms.handle('p0', { type: 'start' });
    const room = lastOf('p0', 'room')!;
    expect(room.inRound.sort()).toEqual([reveal.winner!, 'p2'].sort());
    expect((inbox.get(loser) ?? []).filter((m) => m.type === 'dealt')).toHaveLength(tries + 1); // no new deal for them
    expect(balances(room)[loser]).toBe(0);
  });

  it('starts a new game with fresh coins when the host deals after game over', () => {
    const { rooms, lastOf, arrangeAll } = setup(2, ante);
    let reveal: Msg<'reveal'>;
    let tries = 0;
    do {
      rooms.handle('p0', { type: 'start' });
      arrangeAll(['p0', 'p1']);
      reveal = lastOf('p0', 'reveal')!;
    } while (reveal.winner === null && ++tries < 50);
    rooms.handle('p0', { type: 'start' });
    const dealt = lastOf('p1', 'dealt')!;
    expect(dealt.players.map((p) => p.balance)).toEqual([0, 0]); // both back to one ante, which they just paid
    expect(dealt.pot).toBe(2 * ante);
  });
});

describe('readGroups', () => {
  const hand: Card[] = [2, 3, 4, 5, 6, 7, 8, 9, 10].map((rank) => ({ rank, suit: 'clubs' }) as Card);
  const groups = [hand.slice(0, 3), hand.slice(3, 6), hand.slice(6)];

  it('accepts the player’s own 9 cards in 3 groups of 3', () => {
    expect(readGroups(JSON.parse(JSON.stringify(groups)), hand)).toEqual(groups);
  });

  it('rejects junk, wrong shapes and repeated cards', () => {
    expect(readGroups('hello', hand)).toBeNull();
    expect(readGroups([hand.slice(0, 3), hand.slice(3, 6)], hand)).toBeNull();
    expect(readGroups([hand.slice(0, 4), hand.slice(4, 6), hand.slice(6)], hand)).toBeNull();
    expect(readGroups([[hand[0], hand[0], hand[1]], hand.slice(3, 6), hand.slice(6)], hand)).toBeNull();
    expect(readGroups([[null, 5, {}], hand.slice(3, 6), hand.slice(6)], hand)).toBeNull();
  });
});
