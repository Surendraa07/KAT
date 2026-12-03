// Rooms: who is playing with whom. This file knows nothing about networks or WebSockets.
// It gets messages in, and calls `send` to send messages out, so tests can drive it
// with plain function calls instead of real connections.

import { SETTINGS } from '../src/settings.ts';
import {
  cleanCode,
  cleanName,
  ROOM_CODE_LENGTH,
  type ClientMessage,
  type RoomPlayer,
  type ServerMessage,
} from '../src/net/protocol.ts';

export const MAX_PLAYERS = SETTINGS.maxBots + 1; // same table size as the offline game

// No I or O: they look too much like 1 and 0 when a friend reads the code out.
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

interface Room {
  code: string;
  players: RoomPlayer[]; // in joining order; the host is always players[0]
}

export type Send = (playerId: string, message: ServerMessage) => void;

export class Rooms {
  private rooms = new Map<string, Room>();
  private roomOf = new Map<string, string>(); // player id -> room code
  private readonly send: Send;
  private readonly random: () => number;

  // `random` is a parameter so tests can make room codes predictable.
  constructor(send: Send, random: () => number = Math.random) {
    this.send = send;
    this.random = random;
  }

  /** Handle one message from a connected player. */
  handle(playerId: string, message: ClientMessage): void {
    switch (message.type) {
      case 'create':
        return this.create(playerId, cleanName(message.name));
      case 'join':
        return this.join(playerId, cleanCode(message.code), cleanName(message.name));
      case 'leave':
        return this.leave(playerId);
      default:
        this.send(playerId, { type: 'error', message: 'Unknown message.' });
    }
  }

  /** A player's connection closed: same as leaving. */
  disconnect(playerId: string): void {
    this.leave(playerId);
  }

  roomCount(): number {
    return this.rooms.size;
  }

  private create(playerId: string, name: string): void {
    this.leave(playerId); // you can only be in one room at a time
    const code = this.newCode();
    this.rooms.set(code, { code, players: [] });
    this.addPlayer(code, playerId, name);
  }

  private join(playerId: string, code: string, name: string): void {
    const room = this.rooms.get(code);
    if (!room) return this.send(playerId, { type: 'error', message: `No room called ${code || '(blank)'}.` });
    if (room.players.some((p) => p.id === playerId)) return; // already in it
    if (room.players.length >= MAX_PLAYERS) {
      return this.send(playerId, { type: 'error', message: `Room ${code} is full.` });
    }
    this.leave(playerId);
    this.addPlayer(code, playerId, name);
  }

  private addPlayer(code: string, playerId: string, name: string): void {
    const room = this.rooms.get(code)!;
    room.players.push({ id: playerId, name, isHost: room.players.length === 0 });
    this.roomOf.set(playerId, code);
    this.send(playerId, { type: 'joined', code, you: playerId });
    this.broadcastRoom(room);
  }

  private leave(playerId: string): void {
    const code = this.roomOf.get(playerId);
    if (!code) return;
    this.roomOf.delete(playerId);

    const room = this.rooms.get(code)!;
    room.players = room.players.filter((p) => p.id !== playerId);
    if (room.players.length === 0) {
      this.rooms.delete(code); // nobody left: throw the room away
      return;
    }
    // If the host left, the next player in line becomes host.
    room.players.forEach((p, i) => (p.isHost = i === 0));
    this.broadcastRoom(room);
  }

  /** Tell everyone in the room who is in it. */
  private broadcastRoom(room: Room): void {
    const message: ServerMessage = { type: 'room', code: room.code, players: room.players.map((p) => ({ ...p })) };
    for (const p of room.players) this.send(p.id, message);
  }

  private newCode(): string {
    // Keep picking random codes until we find one that isn't in use.
    for (;;) {
      let code = '';
      for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
        code += CODE_LETTERS[Math.floor(this.random() * CODE_LETTERS.length)];
      }
      if (!this.rooms.has(code)) return code;
    }
  }
}
