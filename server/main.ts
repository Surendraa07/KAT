// The Kitti game server. Run it with `npm run server`.
//
// A WebSocket is a connection that stays open, so both sides can send messages at any
// time (a normal web request is one question, one answer, then it closes). Each player's
// browser opens one WebSocket to this server; the server decides everything else.

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { Rooms } from './rooms.ts';
import type { ClientMessage, ServerMessage } from '../src/net/protocol.ts';

const PORT = Number(process.env.PORT ?? 8080); // hosting services tell us the port in PORT

const sockets = new Map<string, WebSocket>(); // player id -> their connection

const rooms = new Rooms((playerId, message: ServerMessage) => {
  const socket = sockets.get(playerId);
  if (socket && socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
});

// A plain web server too, so the hosting service (and you, in a browser) can check that
// the game server is up. WebSocket connections start as a web request and get "upgraded".
const http = createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(`Kitti server is running. ${sockets.size} players online.`);
});
const server = new WebSocketServer({ server: http });

// Hosting services close connections that stay silent too long, so ping everyone every
// 25 seconds. The browser answers pings automatically.
setInterval(() => server.clients.forEach((socket) => socket.ping()), 25_000);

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

http.listen(PORT, () => console.log(`Kitti server listening on ws://localhost:${PORT}`));
