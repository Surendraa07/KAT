// The Kitti game server. Run it with `npm run server`.
//
// A WebSocket is a connection that stays open, so both sides can send messages at any
// time (a normal web request is one question, one answer, then it closes). Each player's
// browser opens one WebSocket to this server; the server decides everything else.

import { randomUUID } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { Rooms } from './rooms.ts';
import type { ClientMessage, ServerMessage } from '../src/net/protocol.ts';

const PORT = Number(process.env.PORT ?? 8080); // hosting services tell us the port in PORT

const sockets = new Map<string, WebSocket>(); // player id -> their connection

const rooms = new Rooms((playerId, message: ServerMessage) => {
  const socket = sockets.get(playerId);
  if (socket && socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
});

const server = new WebSocketServer({ port: PORT });

server.on('connection', (socket) => {
  // Give every connection its own id. The player never chooses it, so they can't pretend
  // to be someone else.
  const playerId = randomUUID();
  sockets.set(playerId, socket);
  console.log(`+ connected    (${sockets.size} online)`);

  socket.on('message', (data) => {
    // Never trust what arrives over the network: it might not even be JSON.
    let message: ClientMessage;
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    if (typeof message !== 'object' || message === null || typeof message.type !== 'string') return;
    rooms.handle(playerId, message);
  });

  socket.on('close', () => {
    rooms.disconnect(playerId);
    sockets.delete(playerId);
    console.log(`- disconnected (${sockets.size} online, ${rooms.roomCount()} rooms)`);
  });
});

console.log(`Kitti server listening on ws://localhost:${PORT}`);
