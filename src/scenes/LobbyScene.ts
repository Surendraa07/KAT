import Phaser from 'phaser';
import { SETTINGS } from '../settings';
import { Connection } from '../net/connection';
import { MAX_NAME_LENGTH, ROOM_CODE_LENGTH, type RoomPlayer, type ServerMessage } from '../net/protocol';
import { makeButton, type Button } from '../ui/button';
import { sounds } from '../ui/sound';

// The "Play online" screen. Two views:
//   1. Enter: type your name, then create a room or join one by its code.
//   2. In a room: see the room code to share and who has joined. The host starts the game.
// The server decides who is in which room; this screen just shows what it says.

const TEXT = { fontFamily: 'Arial', color: '#ffffff' };
const INPUT_STYLE =
  'width: 280px; font-size: 24px; padding: 8px 12px; border-radius: 6px; border: 2px solid #2a9d8f; text-align: center;';
const NAME_KEY = 'kitti.name';

export class LobbyScene extends Phaser.Scene {
  private connection: Connection | null = null;
  private stopListening: (() => void)[] = [];
  private myId = '';
  private handedOff = false; // true once the table screen has taken over the connection

  private enterView!: Phaser.GameObjects.Container;
  private roomView!: Phaser.GameObjects.Container;
  private nameInput!: Phaser.GameObjects.DOMElement;
  private codeInput!: Phaser.GameObjects.DOMElement;
  private createButton!: Button;
  private joinButton!: Button;
  private statusText!: Phaser.GameObjects.Text;
  private codeText!: Phaser.GameObjects.Text;
  private playersText!: Phaser.GameObjects.Text;
  private startButton!: Button;
  private leaveButton!: Button;

  constructor() {
    super('LobbyScene');
  }

  create(): void {
    const { width, height } = this.scale;
    this.handedOff = false; // Phaser reuses the scene object, so reset it every time
    this.add.text(width / 2, 70, 'PLAY ONLINE', { ...TEXT, fontSize: '56px', color: '#ffd166' }).setOrigin(0.5);
    this.statusText = this.add.text(width / 2, height - 110, '', { ...TEXT, fontSize: '20px' }).setOrigin(0.5);
    makeButton(this, 70, height - 30, 'Back', () => this.scene.start('TitleScene'), 110);

    this.buildEnterView();
    this.buildRoomView();
    this.showView('enter');

    // When this scene ends (Back, or any scene change), hang up the connection.
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => this.disconnect());
  }

  // ---------- Building the two views ----------

  private buildEnterView(): void {
    const { width } = this.scale;
    // Phaser draws on a canvas, which can't do text boxes. A DOM element is a real HTML
    // <input> placed over the canvas, so typing works everywhere, including phone keyboards.
    this.nameInput = this.add.dom(width / 2, 200, 'input', INPUT_STYLE);
    const nameBox = this.nameInput.node as HTMLInputElement;
    nameBox.placeholder = 'Your name';
    nameBox.maxLength = MAX_NAME_LENGTH;
    nameBox.value = readSaved(NAME_KEY);

    this.createButton = makeButton(this, width / 2, 280, 'Create a room', () => this.createRoom(), 280);

    const or = this.add.text(width / 2, 345, '- or join a friend -', { ...TEXT, fontSize: '20px', color: '#cccccc' });
    or.setOrigin(0.5);

    this.codeInput = this.add.dom(width / 2, 410, 'input', INPUT_STYLE + ' text-transform: uppercase;');
    const codeBox = this.codeInput.node as HTMLInputElement;
    codeBox.placeholder = 'Room code';
    codeBox.maxLength = ROOM_CODE_LENGTH;
    codeBox.addEventListener('keydown', (e) => e.key === 'Enter' && this.joinRoom());

    this.joinButton = makeButton(this, width / 2, 490, 'Join', () => this.joinRoom(), 280);

    this.enterView = this.add.container(0, 0, [this.createButton.container, or, this.joinButton.container]);
  }

  private buildRoomView(): void {
    const { width } = this.scale;
    const label = this.add.text(width / 2, 170, 'Room code - tell your friends:', { ...TEXT, fontSize: '22px' });
    this.codeText = this.add.text(width / 2, 230, '', { ...TEXT, fontSize: '64px', color: '#ffd166' });
    this.playersText = this.add.text(width / 2, 320, '', { ...TEXT, fontSize: '26px', align: 'center', lineSpacing: 10 });
    this.startButton = makeButton(this, width / 2 - 135, 560, 'Start game', () => this.connection?.send({ type: 'start' }), 240);
    const leave = (this.leaveButton = makeButton(this, width / 2 + 135, 560, 'Leave room', () => this.leaveRoom(), 240));
    [label, this.codeText, this.playersText].forEach((t) => t.setOrigin(0.5, 0));
    this.roomView = this.add.container(0, 0, [label, this.codeText, this.playersText, this.startButton.container, leave.container]);
  }

  private showView(view: 'enter' | 'room'): void {
    const entering = view === 'enter';
    this.enterView.setVisible(entering);
    this.nameInput.setVisible(entering);
    this.codeInput.setVisible(entering);
    this.roomView.setVisible(!entering);
  }

  // ---------- Talking to the server ----------

  private async createRoom(): Promise<void> {
    const name = this.typedName();
    if (await this.connect()) this.connection!.send({ type: 'create', name });
  }

  private async joinRoom(): Promise<void> {
    const code = (this.codeInput.node as HTMLInputElement).value;
    if (!code.trim()) return this.setStatus('Type the room code your friend gave you.', true);
    const name = this.typedName();
    if (await this.connect()) this.connection!.send({ type: 'join', code, name });
  }

  private leaveRoom(): void {
    this.connection?.send({ type: 'leave' });
    this.showView('enter');
    this.setStatus('');
  }

  /** Connect if we aren't already. `await` waits for the connection without freezing the game. */
  private async connect(): Promise<boolean> {
    if (this.connection?.isOpen) return true;
    this.setButtonsEnabled(false);
    this.setStatus('Connecting...');
    try {
      this.connection = await Connection.open();
    } catch (error) {
      // The free hosted server sleeps when nobody has played for a while and takes about a minute to wake.
      const tip = import.meta.env.DEV ? 'Is it running? (npm run server)' : 'It may be waking up - try again in a minute.';
      this.setStatus(`${(error as Error).message}. ${tip}`, true);
      return false;
    } finally {
      this.setButtonsEnabled(true);
    }
    this.setStatus('');
    this.stopListening = [
      this.connection.onMessage((message) => this.onServerMessage(message)),
      this.connection.onClose(() => {
        this.showView('enter');
        this.setStatus('Lost connection to the server.', true);
      }),
    ];
    return true;
  }

  private onServerMessage(message: ServerMessage): void {
    switch (message.type) {
      case 'joined':
        sounds.select();
        this.myId = message.you;
        this.codeText.setText(message.code);
        this.showView('room');
        break;
      case 'room':
        this.showPlayers(message.players, message.playing);
        break;
      case 'dealt':
        // The game has begun: hand the open connection over to the table screen.
        this.handedOff = true;
        this.stopListening.forEach((stop) => stop());
        this.scene.start('OnlineGameScene', { connection: this.connection, myId: this.myId, dealt: message });
        break;
      case 'error':
        sounds.error();
        this.setStatus(message.message, true);
        break;
    }
  }

  private showPlayers(players: RoomPlayer[], playing: boolean): void {
    const amHost = players.some((p) => p.id === this.myId && p.isHost);
    this.startButton.container.setVisible(amHost);
    // Only the host has a Start button; everyone else gets Leave in the middle on its own.
    this.leaveButton.container.x = this.scale.width / 2 + (amHost ? 135 : 0);
    this.startButton.setEnabled(players.length >= 2 && !playing);
    if (playing) this.setStatus("A round is being played. You'll be dealt in to the next one.");
    else if (amHost) this.setStatus(players.length >= 2 ? 'Press Start game when everyone is here.' : 'Waiting for friends to join...');
    else this.setStatus('Waiting for the host to start the game...');

    const lines = players.map((p) => {
      const tags = [p.isHost ? 'host' : '', p.id === this.myId ? 'you' : ''].filter(Boolean);
      const name = `${p.name} - ${p.balance} coins`;
      return tags.length ? `${name}  (${tags.join(', ')})` : name;
    });
    this.playersText.setText([`Players ${players.length}/${SETTINGS.maxBots + 1}`, '', ...lines]);
  }

  private disconnect(): void {
    this.stopListening.forEach((stop) => stop());
    if (!this.handedOff) this.connection?.close(); // the table screen owns it now

    this.connection = null;
  }

  // ---------- Small helpers ----------

  private typedName(): string {
    const name = (this.nameInput.node as HTMLInputElement).value.trim();
    save(NAME_KEY, name); // remember it for next time
    return name;
  }

  private setStatus(text: string, isError = false): void {
    this.statusText.setText(text).setColor(isError ? '#ff6b6b' : '#ffffff');
  }

  private setButtonsEnabled(on: boolean): void {
    this.createButton.setEnabled(on);
    this.joinButton.setEnabled(on);
  }
}

function readSaved(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function save(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not being able to remember the name is fine.
  }
}
