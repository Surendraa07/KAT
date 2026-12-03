// The messages the game (client) and the server send each other over the WebSocket.
// Both sides import this file, so they always agree on what a message looks like.
// Every message is a plain object with a `type`, sent as JSON text.

export interface RoomPlayer {
  id: string;
  name: string;
  isHost: boolean; // the host is the player who will start the game
}

/** Client -> server */
export type ClientMessage =
  | { type: 'create'; name: string } // make a new room and join it
  | { type: 'join'; code: string; name: string } // join a friend's room by its code
  | { type: 'leave' };

/** Server -> client */
export type ServerMessage =
  | { type: 'joined'; code: string; you: string } // you are in room `code`; `you` is your player id
  | { type: 'room'; code: string; players: RoomPlayer[] } // the room's current player list
  | { type: 'error'; message: string };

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
