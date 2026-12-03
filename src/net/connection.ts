import type { ClientMessage, ServerMessage } from './protocol';

// Where the game server is. When the game is published, VITE_SERVER_URL is set at build
// time (milestone 16). Otherwise use port 8080 on the same computer that served the page,
// which is `npm run server` while developing.
export const SERVER_URL: string = import.meta.env.VITE_SERVER_URL || `ws://${location.hostname}:8080`;

type Listener = (message: ServerMessage) => void;

/** One open connection to the game server. */
export class Connection {
  private readonly socket: WebSocket;
  private listeners = new Set<Listener>();
  private closeListeners = new Set<() => void>();

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as ServerMessage;
      this.listeners.forEach((listen) => listen(message));
    });
    socket.addEventListener('close', () => this.closeListeners.forEach((listen) => listen()));
  }

  /** Open a connection. The Promise finishes once connected, or fails if the server is unreachable. */
  static open(url = SERVER_URL): Promise<Connection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.addEventListener('open', () => resolve(new Connection(socket)), { once: true });
      socket.addEventListener('error', () => reject(new Error(`Can't reach the game server at ${url}`)), {
        once: true,
      });
    });
  }

  get isOpen(): boolean {
    return this.socket.readyState === WebSocket.OPEN;
  }

  send(message: ClientMessage): void {
    if (this.isOpen) this.socket.send(JSON.stringify(message));
  }

  /** Call `listener` for every message from the server. Returns a function that stops listening. */
  onMessage(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  close(): void {
    this.socket.close();
  }
}
