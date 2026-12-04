// Rooms: who is playing with whom. This file knows nothing about networks or WebSockets.
// It gets messages in, and calls `send` to send messages out, so tests can drive it
// with plain function calls instead of real connections.

import { SETTINGS } from '../src/settings.ts';
import type { Card } from '../src/game/card.ts';
import { createDeck, deal, shuffle } from '../src/game/deck.ts';
import { readGroups, resolveRound, sortGroups, toGroups, validateArrangement, type Arrangement } from '../src/game/round.ts';
import {
  cleanCode,
  cleanName,
  ROOM_CODE_LENGTH,
  type ClientMessage,
  type RoomPlayer,
  type ServerMessage,
} from '../src/net/protocol.ts';

export const MAX_PLAYERS = SETTINGS.maxBots + 1; // same table size as the offline game

// Players' own countdowns hit zero first and send their cards; the server waits a few seconds
// longer for slow connections before it plays the cards of anyone still missing.
export const GRACE_MS = 3000;

// No I or O: they look too much like 1 and 0 when a friend reads the code out.
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

interface Room {
  code: string;
  players: RoomPlayer[]; // in joining order; the host is always players[0]
  roundNumber: number;
  round: Round | null; // null between rounds
  pot: number; // coins in the middle; stays there after a kitti
}

// The round being played. Only the server ever sees everyone's cards: each player is sent
// just their own, and the groups are shown to all only once everyone has confirmed.
interface Round {
  players: RoomPlayer[]; // who was dealt in; someone who joins mid-round waits for the next one
  hands: Map<string, Card[]>;
  arrangements: Map<string, Arrangement>;
  timer: ReturnType<typeof setTimeout>; // the arranging time limit
}

export type Send = (playerId: string, message: ServerMessage) => void;

export class Rooms {
  private rooms = new Map<string, Room>();
  private roomOf = new Map<string, string>(); // player id -> room code
  private readonly send: Send;
  private readonly random: () => number;
  private readonly startingBalance: number;

  // `random` and `startingBalance` are parameters so tests can control them.
  constructor(send: Send, random: () => number = Math.random, startingBalance: number = SETTINGS.startingBalance) {
    this.send = send;
    this.random = random;
    this.startingBalance = startingBalance;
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
      case 'start':
        return this.start(playerId);
      case 'arrange':
        return this.arrange(playerId, message.groups);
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
    this.rooms.set(code, { code, players: [], roundNumber: 0, round: null, pot: 0 });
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
    room.players.push({ id: playerId, name, isHost: room.players.length === 0, balance: this.startingBalance });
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
      this.endRound(room);
      this.rooms.delete(code); // nobody left: throw the room away
      return;
    }
    // If the host left, the next player in line becomes host.
    room.players.forEach((p, i) => (p.isHost = i === 0));

    const round = room.round;
    if (round?.hands.has(playerId)) {
      round.players = round.players.filter((p) => p.id !== playerId);
      round.hands.delete(playerId);
      round.arrangements.delete(playerId);
      if (round.players.length < 2) {
        this.endRound(room);
        this.broadcast(room, { type: 'cancelled', message: 'Too many players left, so the round was stopped.' });
      } else {
        this.broadcast(room, { type: 'arranged', ready: [...round.arrangements.keys()] });
        this.finishIfReady(room); // the player everyone was waiting for may be the one who left
      }
    }
    this.broadcastRoom(room);
  }

  // ---------- Playing a round ----------

  private start(playerId: string): void {
    const room = this.roomFor(playerId);
    if (!room) return;
    if (!room.players[0] || room.players[0].id !== playerId) {
      return this.send(playerId, { type: 'error', message: 'Only the host can start a round.' });
    }
    if (room.round) return this.send(playerId, { type: 'error', message: 'A round is already being played.' });
    if (room.players.length < 2) {
      return this.send(playerId, { type: 'error', message: 'You need at least 2 players to start.' });
    }

    const canPay = () => room.players.filter((p) => p.balance >= SETTINGS.ante);
    if (canPay().length < 2) {
      // Only one player (or nobody) can pay the ante: that game is over, so start a new one.
      room.players.forEach((p) => (p.balance = this.startingBalance));
      room.pot = 0;
    }
    // Everyone who can pay the ante plays; anyone who can't sits out and watches.
    const playing = canPay();
    for (const p of playing) {
      p.balance -= SETTINGS.ante;
      room.pot += SETTINGS.ante;
    }

    const players = playing.map((p) => ({ ...p }));
    const { hands } = deal(shuffle(createDeck(), this.random), players.length);
    room.roundNumber++;
    const seconds = SETTINGS.arrangeSeconds;
    room.round = {
      players,
      hands: new Map(players.map((p, i) => [p.id, hands[i]])),
      arrangements: new Map(),
      timer: setTimeout(() => this.timeUp(room), seconds * 1000 + GRACE_MS),
    };
    // Each player gets a different message: their own cards and nobody else's.
    players.forEach((p, i) =>
      this.send(p.id, {
        type: 'dealt',
        round: room.roundNumber,
        cards: hands[i],
        players: players.map((q) => ({ ...q })),
        seconds,
        pot: room.pot,
      }),
    );
    this.broadcastRoom(room);
  }

  private arrange(playerId: string, rawGroups: unknown): void {
    const round = this.roomFor(playerId)?.round;
    const hand = round?.hands.get(playerId);
    if (!round || !hand) return this.send(playerId, { type: 'error', message: "You're not in a round right now." });
    if (round.arrangements.has(playerId)) {
      return this.send(playerId, { type: 'error', message: 'You have already confirmed your groups.' });
    }
    // The client already checks these, but the server is the referee: check again.
    const groups = readGroups(rawGroups, hand);
    if (!groups) return this.send(playerId, { type: 'error', message: 'Those are not your cards.' });
    const problem = validateArrangement(groups);
    if (problem) return this.send(playerId, { type: 'error', message: problem });

    round.arrangements.set(playerId, groups);
    const room = this.roomFor(playerId)!;
    this.broadcast(room, { type: 'arranged', ready: [...round.arrangements.keys()] });
    this.finishIfReady(room);
  }

  /** Time's up: anyone who hasn't confirmed plays their cards as dealt, strongest group first. */
  private timeUp(room: Room): void {
    const round = room.round;
    if (!round || this.rooms.get(room.code) !== room) return; // the round or room has already ended
    for (const [id, hand] of round.hands) {
      if (!round.arrangements.has(id)) round.arrangements.set(id, sortGroups(toGroups(hand)));
    }
    this.finishIfReady(room);
  }

  /** Stop the clock and clear the round. */
  private endRound(room: Room): void {
    if (room.round) clearTimeout(room.round.timer);
    room.round = null;
  }

  /** Once everyone in the round has confirmed, decide the result and show all the groups. */
  private finishIfReady(room: Room): void {
    const round = room.round;
    if (!round || round.arrangements.size < round.players.length) return;

    const ids = round.players.map((p) => p.id);
    const result = resolveRound(ids.map((id) => round.arrangements.get(id)!));
    const idAt = (pos: number | null) => (pos === null ? null : ids[pos]); // list position -> player id
    this.endRound(room); // everyone is ready, so the time limit is no longer needed

    // The winner takes the whole pot. On a kitti (no winner) it stays for the next round.
    const winner = idAt(result.winner);
    const pot = room.pot;
    const winnerPlayer = room.players.find((p) => p.id === winner);
    if (winnerPlayer) {
      winnerPlayer.balance += pot;
      room.pot = 0;
    }
    this.broadcast(room, {
      type: 'reveal',
      arrangements: ids.map((id) => ({ id, groups: round.arrangements.get(id)! })),
      showWinners: result.showWinners.map(idAt),
      winner,
      pot,
      gameOver: room.players.filter((p) => p.balance >= SETTINGS.ante).length < 2,
    });
    this.broadcastRoom(room);
  }

  private roomFor(playerId: string): Room | undefined {
    const code = this.roomOf.get(playerId);
    return code ? this.rooms.get(code) : undefined;
  }

  private broadcast(room: Room, message: ServerMessage): void {
    for (const p of room.players) this.send(p.id, message);
  }

  /** Tell everyone in the room who is in it. */
  private broadcastRoom(room: Room): void {
    const players = room.players.map((p) => ({ ...p }));
    const inRound = room.round ? room.round.players.map((p) => p.id) : [];
    this.broadcast(room, { type: 'room', code: room.code, players, playing: room.round !== null, pot: room.pot, inRound });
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
