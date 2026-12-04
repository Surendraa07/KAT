// The messages the game (client) and the server send each other over the WebSocket.
// Both sides import this file, so they always agree on what a message looks like.
// Every message is a plain object with a `type`, sent as JSON text.

import type { Card } from '../game/card.ts';

export interface RoomPlayer {
  id: string;
  name: string;
  isHost: boolean; // the host is the player who will start the game
  balance: number; // coins at this table (online coins are separate from your offline coins)
}

/** Client -> server */
export type ClientMessage =
  | { type: 'create'; name: string } // make a new room and join it
  | { type: 'join'; code: string; name: string } // join a friend's room by its code
  | { type: 'leave' }
  | { type: 'start' } // host only: deal a new round to everyone in the room
  | { type: 'arrange'; groups: Card[][] }; // my 3 groups, strongest first

/** Server -> client */
export type ServerMessage =
  | { type: 'joined'; code: string; you: string } // you are in room `code`; `you` is your player id
  | { type: 'room'; code: string; players: RoomPlayer[]; playing: boolean; pot: number; inRound: string[] } // playing = a round is on; inRound = ids dealt in
  | { type: 'dealt'; round: number; cards: Card[]; players: RoomPlayer[]; seconds: number; pot: number } // only YOUR cards; players = who is in the round (balances after the ante); seconds = time to arrange
  | { type: 'arranged'; ready: string[] } // ids of players who have confirmed their groups
  | {
      type: 'reveal';
      arrangements: RevealedHand[];
      showWinners: (string | null)[]; // null = show voided
      winner: string | null; // null = kitti
      pot: number; // the pot: the winner takes it, or on a kitti it carries over
      gameOver: boolean; // fewer than 2 players can pay the next ante; the host's next start begins a new game
    }
  | { type: 'cancelled'; message: string } // the round was stopped, e.g. too many players left
  | { type: 'error'; message: string };

/** One player's groups, sent to everyone only after all players have confirmed. */
export interface RevealedHand {
  id: string;
  groups: Card[][];
}

export const ROOM_CODE_LENGTH = 4;
export const MAX_NAME_LENGTH = 12;

/** Tidy up a name typed by a player: trim spaces, shorten, and never allow an empty one. */
export function cleanName(name: unknown): string {
  const text = typeof name === 'string' ? name.trim().slice(0, MAX_NAME_LENGTH) : '';
  return text || 'Player';
}

/** Room codes are typed by people, so accept lower case and stray spaces. */
export function cleanCode(code: unknown): string {
  return typeof code === 'string' ? code.trim().toUpperCase() : '';
}
