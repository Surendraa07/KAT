import Phaser from 'phaser';
import type { Card } from '../game/card';
import { describeGroup, handName } from '../game/hand';
import { toGroups, validateArrangement } from '../game/round';
import type { Connection } from '../net/connection';
import type { RoomPlayer, ServerMessage } from '../net/protocol';
import { CARD_H, CARD_W, CardView } from '../ui/CardView';
import { makeButton, type Button } from '../ui/button';
import { sounds } from '../ui/sound';

// The online table. It looks like the offline one, but this screen decides nothing:
//   server deals -> we arrange -> we send our groups -> server reveals everyone's groups.
// We only ever know our own cards until the server's 'reveal' message.

type Phase = 'arranging' | 'waiting' | 'revealing' | 'roundOver';

export interface OnlineGameData {
  connection: Connection;
  myId: string;
  dealt: Extract<ServerMessage, { type: 'dealt' }>;
}

const TEXT = { fontFamily: 'Arial', color: '#ffffff' };
const OPP_SCALE = 0.55; // opponents' cards are drawn smaller
const OPP_OVERLAP = 20;
const OPP_CARDS_Y = 100;
const MY_Y = 515;
const GROUP_GAP = 50;

export class OnlineGameScene extends Phaser.Scene {
  private connection!: Connection;
  private myId = '';
  private phase: Phase = 'arranging';
  private stopListening: (() => void)[] = [];

  private roundNumber = 0;
  private players: RoomPlayer[] = []; // everyone in this round, in seat order
  private isHost = false;
  private myCards: Card[] = [];
  private selected: number | null = null;

  private roundLayer!: Phaser.GameObjects.Container;
  private myViews: CardView[] = [];
  private myLabels: Phaser.GameObjects.Text[] = [];
  private oppViews = new Map<string, CardView[][]>(); // player id -> [group][card]
  private oppStatus = new Map<string, Phaser.GameObjects.Text>();
  private infoText!: Phaser.GameObjects.Text;
  private showTexts: Phaser.GameObjects.Text[] = [];
  private confirmButton!: Button;
  private nextButton!: Button;

  constructor() {
    super('OnlineGameScene');
  }

  init(data: OnlineGameData): void {
    this.connection = data.connection;
    this.myId = data.myId;
    this.roundNumber = data.dealt.round;
    this.players = data.dealt.players;
    this.myCards = data.dealt.cards;
  }

  create(): void {
    const { width } = this.scale;
    this.roundLayer = this.add.container(0, 0);
    this.infoText = this.add.text(width / 2, 238, '', { ...TEXT, fontSize: '20px', align: 'center' }).setOrigin(0.5);
    this.showTexts = [0, 1, 2].map((i) =>
      this.add.text(width / 2, 275 + i * 26, '', { ...TEXT, fontSize: '18px' }).setOrigin(0.5),
    );
    this.confirmButton = makeButton(this, width / 2 - 115, 650, 'Confirm', () => this.confirm(), 210);
    this.nextButton = makeButton(this, width / 2 + 115, 650, 'Next round', () => this.startNext(), 210);
    makeButton(this, 70, 690, 'Leave', () => this.leave(), 110);

    this.stopListening = [
      this.connection.onMessage((m) => this.onServerMessage(m)),
      this.connection.onClose(() => {
        this.setPhase('roundOver');
        this.nextButton.container.setVisible(false);
        this.setInfo('Lost connection to the server. Press Leave.', true);
      }),
    ];
    // Leaving this screen any way at all hangs up, so the server knows we've gone.
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      this.stopListening.forEach((stop) => stop());
      this.connection.close();
    });

    this.startRound();
  }

  // ---------- Messages from the server ----------

  private onServerMessage(message: ServerMessage): void {
    switch (message.type) {
      case 'dealt':
        this.roundNumber = message.round;
        this.players = message.players;
        this.myCards = message.cards;
        this.startRound();
        break;
      case 'room':
        // The host can change if the old host leaves.
        this.isHost = message.players.some((p) => p.id === this.myId && p.isHost);
        if (this.phase === 'roundOver') this.showNextHint();
        break;
      case 'arranged':
        this.showReady(message.ready);
        break;
      case 'reveal':
        this.reveal(message);
        break;
      case 'cancelled':
        sounds.kitti();
        this.setPhase('roundOver');
        this.setInfo(message.message);
        this.showNextHint();
        break;
      case 'error':
        sounds.error();
        if (this.phase === 'waiting') this.setPhase('arranging'); // the server refused our groups
        this.setInfo(message.message, true);
        break;
    }
  }

  // ---------- Round flow ----------

  private startRound(): void {
    this.isHost = this.players.some((p) => p.id === this.myId && p.isHost);
    this.selected = null;
    // The host may deal again before our reveal animation has finished (it pauses while the
    // browser tab is hidden). Cancel the old round's timers so they don't draw on the new one.
    this.time.removeAllEvents();
    this.tweens.killAll();
    this.infoText.x = this.scale.width / 2; // in case a shake tween was cut short
    this.roundLayer.removeAll(true);
    this.oppViews.clear();
    this.oppStatus.clear();
    this.myViews = [];
    this.myLabels = [];
    this.showTexts.forEach((t) => t.setText(''));

    this.drawOpponents();
    this.drawMine();
    sounds.flip();
    this.showArrangeHint();
    this.setPhase('arranging');
  }

  private showArrangeHint(): void {
    this.setInfo(`Round ${this.roundNumber}\nClick two cards to swap them. Strongest group on the left.`);
  }

  private confirm(): void {
    const groups = toGroups(this.myCards);
    const error = validateArrangement(groups);
    if (error) {
      sounds.error();
      this.setInfo(error, true);
      this.tweens.add({ targets: this.infoText, x: '+=8', duration: 50, yoyo: true, repeat: 3 });
      return;
    }
    this.selectCard(null);
    this.setPhase('waiting');
    this.setInfo('Waiting for the other players to confirm...');
    this.connection.send({ type: 'arrange', groups });
  }

  /** Mark which opponents have confirmed. */
  private showReady(ready: string[]): void {
    for (const [id, text] of this.oppStatus) {
      const done = ready.includes(id);
      text.setText(done ? 'ready' : 'arranging...').setColor(done ? '#b7f0c0' : '#cccccc');
    }
  }

  private reveal(message: Extract<ServerMessage, { type: 'reveal' }>): void {
    this.setPhase('revealing');
    this.setInfo('Revealing...');
    this.oppStatus.forEach((t) => t.setText(''));
    const groupsOf = new Map(message.arrangements.map((a) => [a.id, a.groups]));

    message.showWinners.forEach((winner, show) => {
      this.time.delayedCall(700 + show * 1400, () => this.revealShow(show, winner, groupsOf));
    });

    this.time.delayedCall(700 + 3 * 1400, () => {
      if (message.winner === null) {
        sounds.kitti();
        this.setInfo('KITTI! Nobody won two shows in a row.');
      } else {
        sounds.roundWin();
        this.setInfo(message.winner === this.myId ? 'You win the round!' : `${this.nameOf(message.winner)} wins the round!`);
      }
      this.setPhase('roundOver');
      this.showNextHint();
    });
  }

  private revealShow(show: number, winner: string | null, groupsOf: Map<string, Card[][]>): void {
    sounds.flip();
    // Turn every opponent's group for this show face up.
    for (const [id, views] of this.oppViews) {
      const group = groupsOf.get(id);
      if (!group) continue; // they left before the reveal
      views[show].forEach((old, k) => {
        const view = new CardView(this, old.x, old.y, group[show][k], OPP_SCALE);
        this.roundLayer.add(view);
        old.destroy();
        views[show][k] = view;
      });
      const label = this.add.text(this.oppGroupX(id, show), 150, handName(group[show]), { ...TEXT, fontSize: '13px' });
      this.roundLayer.add(label.setOrigin(0.5));
    }

    const prefix = `Show ${show + 1}: `;
    if (winner === null) {
      this.showTexts[show].setText(prefix + 'tie for best group - show voided').setColor('#bbbbbb');
      return;
    }
    sounds.showWin();
    const name = winner === this.myId ? 'You' : this.nameOf(winner);
    this.showTexts[show].setText(`${prefix}${name} - ${describeGroup(groupsOf.get(winner)![show])}`).setColor('#ffd166');

    const views = winner === this.myId ? this.myViews.slice(show * 3, show * 3 + 3) : this.oppViews.get(winner)?.[show];
    if (!views) return;
    views.forEach((v) => v.setHighlight(true));
    this.tweens.add({ targets: views, y: '-=10', duration: 150, yoyo: true });
  }

  /** Between rounds only the host can deal the next one. */
  private showNextHint(): void {
    this.nextButton.container.setVisible(this.isHost);
    const hint = this.isHost ? 'Press Next round when everyone is ready.' : 'Waiting for the host to deal the next round.';
    const firstLine = this.infoText.text.split('\n')[0];
    this.infoText.setText(`${firstLine}\n${hint}`);
  }

  private startNext(): void {
    this.connection.send({ type: 'start' });
  }

  private leave(): void {
    this.connection.send({ type: 'leave' });
    this.scene.start('LobbyScene'); // the SHUTDOWN handler closes the connection
  }

  private setPhase(phase: Phase): void {
    this.phase = phase;
    this.confirmButton.setEnabled(phase === 'arranging');
    this.nextButton.container.setVisible(phase === 'roundOver' && this.isHost);
  }

  private setInfo(text: string, isError = false): void {
    this.infoText.setText(text).setColor(isError ? '#ff6b6b' : '#ffffff');
  }

  // ---------- Arranging my cards ----------

  private clickCard(index: number): void {
    if (this.phase !== 'arranging') return;
    if (this.selected === null) {
      sounds.select();
      this.selectCard(index);
    } else if (this.selected === index) {
      this.selectCard(null);
    } else {
      sounds.swap();
      const cards = this.myCards;
      [cards[this.selected], cards[index]] = [cards[index], cards[this.selected]];
      this.selected = null;
      this.drawMine();
      this.showArrangeHint();
    }
  }

  private selectCard(index: number | null): void {
    this.selected = index;
    this.myViews.forEach((v, i) => {
      v.setHighlight(i === index);
      v.y = MY_Y - (i === index ? 14 : 0);
    });
  }

  // ---------- Drawing ----------

  private get opponents(): RoomPlayer[] {
    return this.players.filter((p) => p.id !== this.myId);
  }

  private nameOf(id: string): string {
    return this.players.find((p) => p.id === id)?.name ?? 'Someone';
  }

  private oppSlotX(id: string): number {
    const opps = this.opponents;
    const seat = opps.findIndex((p) => p.id === id);
    return (this.scale.width * (seat + 0.5)) / opps.length;
  }

  private oppGroupX(id: string, group: number): number {
    const groupW = CARD_W * OPP_SCALE + 2 * OPP_OVERLAP;
    return this.oppSlotX(id) + (group - 1) * (groupW + 12);
  }

  /** Each opponent: name, status, and 9 face-down cards in 3 groups. */
  private drawOpponents(): void {
    for (const p of this.opponents) {
      const x = this.oppSlotX(p.id);
      const name = this.add.text(x, 28, p.name + (p.isHost ? ' (host)' : ''), { ...TEXT, fontSize: '20px' });
      const status = this.add.text(x, 170, 'arranging...', { ...TEXT, fontSize: '15px', color: '#cccccc' });
      this.roundLayer.add([name.setOrigin(0.5), status.setOrigin(0.5)]);
      this.oppStatus.set(p.id, status);

      const groups = [0, 1, 2].map((g) =>
        [0, 1, 2].map((k) => {
          const view = new CardView(this, this.oppGroupX(p.id, g) + (k - 1) * OPP_OVERLAP, OPP_CARDS_Y, null, OPP_SCALE);
          this.roundLayer.add(view);
          return view;
        }),
      );
      this.oppViews.set(p.id, groups);
    }
  }

  private myCardX(index: number): number {
    const groupW = 3 * CARD_W + 2 * 6;
    const totalW = 3 * groupW + 2 * GROUP_GAP;
    const group = Math.floor(index / 3);
    const left = this.scale.width / 2 - totalW / 2 + group * (groupW + GROUP_GAP);
    return left + CARD_W / 2 + (index % 3) * (CARD_W + 6);
  }

  /** Redraw my 9 cards and the label above each group (red if it breaks the 1 >= 2 >= 3 rule). */
  private drawMine(): void {
    this.myViews.forEach((v) => v.destroy());
    this.myLabels.forEach((t) => t.destroy());

    this.myViews = this.myCards.map((card, i) => {
      const view = new CardView(this, this.myCardX(i), MY_Y, card).onClick(() => this.clickCard(i));
      this.roundLayer.add(view);
      return view;
    });

    const groups = toGroups(this.myCards);
    const error = validateArrangement(groups);
    const badGroup = error?.startsWith('Group 1') ? 1 : error?.startsWith('Group 2') ? 2 : -1;
    this.myLabels = groups.map((g, i) => {
      const text = this.add.text(this.myCardX(i * 3 + 1), MY_Y - CARD_H / 2 - 24, `Show ${i + 1}: ${handName(g)}`, {
        ...TEXT,
        fontSize: '18px',
        color: i === badGroup ? '#ff6b6b' : '#b7f0c0',
      });
      this.roundLayer.add(text.setOrigin(0.5));
      return text;
    });
  }
}
