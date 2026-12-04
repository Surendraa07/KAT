import { describe, it, expect } from 'vitest';
import { MAX_PLAYERS, Rooms } from '../server/rooms';
import type { ServerMessage } from '../src/net/protocol';

// A pretend network: instead of sending messages, write them down per player.
function setup() {
  const inbox = new Map<string, ServerMessage[]>();
  const rooms = new Rooms((id, msg) => inbox.set(id, [...(inbox.get(id) ?? []), msg]), () => 0);
  const last = (id: string) => inbox.get(id)?.at(-1);
  const roomFor = (id: string) => {
    const msgs = (inbox.get(id) ?? []).filter((m) => m.type === 'room');
    return msgs.at(-1) as Extract<ServerMessage, { type: 'room' }> | undefined;
  };
  return { rooms, inbox, last, roomFor };
}

describe('rooms', () => {
  it('creates a room with a 4-letter code and makes the creator host', () => {
    const { rooms, inbox, roomFor } = setup();
    rooms.handle('a', { type: 'create', name: 'Asha' });
    expect(inbox.get('a')![0]).toEqual({ type: 'joined', code: 'AAAA', you: 'a' });
    expect(roomFor('a')!.players).toEqual([{ id: 'a', name: 'Asha', isHost: true, balance: 500 }]);
  });

  it('lets a friend join by code, in any letter case, and tells everyone', () => {
    const { rooms, roomFor } = setup();
    rooms.handle('a', { type: 'create', name: 'Asha' });
    rooms.handle('b', { type: 'join', code: ' aaaa ', name: 'Bikash' });
    const names = (id: string) => roomFor(id)!.players.map((p) => p.name);
    expect(names('a')).toEqual(['Asha', 'Bikash']);
    expect(names('b')).toEqual(['Asha', 'Bikash']);
  });

  it('gives a new room a different code from existing rooms', () => {
    // random() always returns 0, so every first try is "AAAA" and the second room must retry.
    let calls = 0;
    const codes: string[] = [];
    const rooms = new Rooms(
      (_, msg) => msg.type === 'joined' && codes.push(msg.code),
      () => (calls++ < 8 ? 0 : 0.5), // tries 1 and 2 give AAAA, then something else
    );
    rooms.handle('x', { type: 'create', name: 'X' });
    rooms.handle('y', { type: 'create', name: 'Y' });
    expect(codes[0]).toBe('AAAA');
    expect(codes[1]).not.toBe('AAAA');
    expect(rooms.roomCount()).toBe(2);
  });

  it('rejects unknown and full rooms', () => {
    const { rooms, last } = setup();
    rooms.handle('z', { type: 'join', code: 'NOPE', name: 'Z' });
    expect(last('z')).toEqual({ type: 'error', message: 'No room called NOPE.' });

    rooms.handle('p0', { type: 'create', name: 'P0' });
    for (let i = 1; i < MAX_PLAYERS; i++) rooms.handle(`p${i}`, { type: 'join', code: 'AAAA', name: `P${i}` });
    rooms.handle('late', { type: 'join', code: 'AAAA', name: 'Late' });
    expect(last('late')).toEqual({ type: 'error', message: 'Room AAAA is full.' });
  });

  it('passes host to the next player when the host leaves, and deletes empty rooms', () => {
    const { rooms, roomFor } = setup();
    rooms.handle('a', { type: 'create', name: 'Asha' });
    rooms.handle('b', { type: 'join', code: 'AAAA', name: 'Bikash' });
    rooms.disconnect('a');
    expect(roomFor('b')!.players).toEqual([{ id: 'b', name: 'Bikash', isHost: true, balance: 500 }]);
    rooms.handle('b', { type: 'leave' });
    expect(rooms.roomCount()).toBe(0);
  });

  it('cleans up names', () => {
    const { rooms, roomFor } = setup();
    rooms.handle('a', { type: 'create', name: '   ' });
    rooms.handle('b', { type: 'join', code: 'AAAA', name: 'A really very long name' });
    expect(roomFor('b')!.players.map((p) => p.name)).toEqual(['Player', 'A really ver']);
  });
});
