import Phaser from 'phaser';
import { SETTINGS } from '../settings';
import type { Card } from '../game/card';
import { describeGroup, handName } from '../game/hand';
import { sortGroups, toGroups, validateArrangement } from '../game/round';
import type { Connection } from '../net/connection';
import type { RoomPlayer, ServerMessage } from '../net/protocol';
import { CARD_H, CARD_W, CardView } from '../ui/CardView';
import { makeButton, type Button } from '../ui/button';
import { sounds } from '../ui/sound';
import { Countdown } from '../ui/countdown';
import { MOVE_MS, SHOW_MS, opponentCardLayout, playShow } from '../ui/showAnimation';

// The online table. It looks like the offline one, but this screen decides nothing:
//   server deals -> we arrange -> we send our groups -> server reveals everyone's groups.
// We only ever know our own cards until the server's 'reveal' message.

type Phase = 'arranging' | 'waiting' | 'revealing' | 'roundOver';
type RoomMessage = Extract<ServerMessage, { type: 'room' }>;

export interface OnlineGameData {
  connection: Connection;
  myId: string;
  dealt: Extract<ServerMessage, { type: 'dealt' }>;
}

const TEXT = { fontFamily: 'Arial', color: '#ffffff' };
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
  private roomPlayers: RoomPlayer[] = []; // everyone in the room, including anyone sitting out

  // Coins. The server keeps the real numbers; these are just what we show.
  private balances = new Map<string, number>();
  private pot = 0;
  // The server sends new balances as soon as a round is decided, but we only show them
  // once the reveal animation has finished, so the result isn't given away early.
  private pendingRoom: RoomMessage | null = null;
  private gameOver = false;
  private sittingOut = false;
  private resultText = '';
  private isHost = false;
  private myCards: Card[] = [];
  private selected: number | null = null;

  private roundLayer!: Phaser.GameObjects.Container;
  private myViews: CardView[] = [];
  private myLabels: Phaser.GameObjects.Text[] = [];
  private oppViews = new Map<string, CardView[][]>(); // player id -> [group][card]
  private oppStatus = new Map<string, Phaser.GameObjects.Text>();
  private oppNames = new Map<string, Phaser.GameObjects.Text>();
  private potText!: Phaser.GameObjects.Text;
  private myCoinsText!: Phaser.GameObjects.Text;
  private infoText!: Phaser.GameObjects.Text;
  private showTexts: Phaser.GameObjects.Text[] = [];
  private confirmButton!: Button;
  private nextButton!: Button;
  private countdown!: Countdown;
  private seconds = 60; // time to arrange, as the server said

  constructor() {
    super('OnlineGameScene');
  }

  init(data: OnlineGameData): void {
    this.connection = data.connection;
    this.myId = data.myId;
    this.roundNumber = data.dealt.round;
    this.players = data.dealt.players;
    this.myCards = data.dealt.cards;
    this.seconds = data.dealt.seconds;
    this.pot = data.dealt.pot;
    this.balances = new Map(data.dealt.players.map((p) => [p.id, p.balance]));
    this.roomPlayers = data.dealt.players;
    this.pendingRoom = null;
    this.gameOver = false;
    this.sittingOut = false;
  }

  create(): void {
    const { width } = this.scale;
    this.roundLayer = this.add.container(0, 0).setDepth(1); // cards above texts
    this.potText = this.add.text(width / 2, 200, '', { ...TEXT, fontSize: '26px', color: '#ffd166' }).setOrigin(0.5);
    this.myCoinsText = this.add.text(width / 2, MY_Y + CARD_H / 2 + 27, '', { ...TEXT, fontSize: '20px' }).setOrigin(0.5);
    this.infoText = this.add.text(width / 2, 238, '', { ...TEXT, fontSize: '20px', align: 'center' }).setOrigin(0.5);
    this.showTexts = [0, 1, 2].map((i) =>
      this.add.text(width / 2, 275 + i * 26, '', { ...TEXT, fontSize: '18px' }).setOrigin(0.5),
    );
    this.confirmButton = makeButton(this, width / 2 - 115, 650, 'Confirm', () => this.confirm(), 210);
    this.nextButton = makeButton(this, width / 2 + 115, 650, 'Next round', () => this.startNext(), 210);
    makeButton(this, 70, 690, 'Leave', () => this.leave(), 110);
    this.countdown = new Countdown(this, width - 120, 650);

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
        this.seconds = message.seconds;
        this.pot = message.pot;
        message.players.forEach((p) => this.balances.set(p.id, p.balance));
        this.gameOver = false;
        this.sittingOut = false;
        this.startRound();
        break;
      case 'room':
        this.roomPlayers = message.players;
        // The host can change if the old host leaves.
        this.isHost = message.players.some((p) => p.id === this.myId && p.isHost);
        if (this.phase === 'revealing') {
          this.pendingRoom = message; // show it when the reveal has finished
          break;
        }
        this.applyRoom(message);
        if (message.playing && !message.inRound.includes(this.myId)) this.sitOut();
        else if (this.phase === 'roundOver') this.showNextHint();
        break;
      case 'arranged':
        this.showReady(message.ready);
        break;
      case 'reveal':
        this.reveal(message);
        break;
      case 'cancelled':
        this.countdown.stop();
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
    this.oppNames.clear();
    this.resultText = '';
    this.myViews = [];
    this.myLabels = [];
    this.showTexts.forEach((t) => t.setText(''));

    this.drawOpponents();
    this.drawMine();
    this.updateHud();
    sounds.flip();
    this.showArrangeHint();
    this.setPhase('arranging');
    // Keeps running after we confirm, to show how long the others have left.
    this.countdown.start(this.seconds, () => this.timeUp());
  }

  /** Out of time: send the cards as grouped now, strongest group first so it's always legal. */
  private timeUp(): void {
    if (this.phase !== 'arranging') return;
    this.myCards = sortGroups(toGroups(this.myCards)).flat();
    this.drawMine();
    this.confirm();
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
    this.countdown.stop(); // everyone is ready (or time ran out)
    this.gameOver = message.gameOver;
    if (!message.arrangements.some((a) => a.id === this.myId)) {
      // We sat this round out: no cards on our table to animate, so just show the results.
      const groupsOf = new Map(message.arrangements.map((a) => [a.id, a.groups]));
      message.showWinners.forEach((winner, show) => this.writeShowResult(show, winner, groupsOf));
      this.finishReveal(message);
      return;
    }
    this.setPhase('revealing');
    this.setInfo('Revealing...');
    this.oppStatus.forEach((t) => t.setText(''));
    const groupsOf = new Map(message.arrangements.map((a) => [a.id, a.groups]));

    message.showWinners.forEach((winner, show) => {
      this.time.delayedCall(700 + show * SHOW_MS, () => this.revealShow(show, winner, groupsOf));
    });

    this.time.delayedCall(700 + 3 * SHOW_MS, () => {
      message.showWinners.forEach((winner, show) => this.writeShowResult(show, winner, groupsOf));
      this.finishReveal(message);
    });
  }

  /** After the reveal: say who won the pot, then show everyone's new coins. */
  private finishReveal(message: Extract<ServerMessage, { type: 'reveal' }>): void {
    if (message.winner === null) {
      sounds.kitti();
      this.resultText = `KITTI! Nobody won two shows in a row. The pot of ${message.pot} carries over.`;
    } else {
      sounds.roundWin();
      const who = message.winner === this.myId ? 'You win' : `${this.nameOf(message.winner)} wins`;
      this.resultText = `${who} the pot of ${message.pot} coins!`;
    }
    if (this.pendingRoom) this.applyRoom(this.pendingRoom);
    this.pendingRoom = null;
    this.setPhase('roundOver');
    this.showNextHint();
  }

  /** Take the coins and pot from a 'room' message and show them. */
  private applyRoom(message: RoomMessage): void {
    message.players.forEach((p) => this.balances.set(p.id, p.balance));
    this.pot = message.pot;
    this.updateHud();
  }

  /** A round started without us: we couldn't pay the ante. Clear the table and watch. */
  private sitOut(): void {
    if (this.sittingOut) return;
    this.sittingOut = true;
    this.countdown.stop();
    this.time.removeAllEvents();
    this.tweens.killAll();
    this.roundLayer.removeAll(true);
    this.oppNames.clear();
    this.showTexts.forEach((t) => t.setText(''));
    this.setPhase('roundOver');
    this.nextButton.container.setVisible(false);
    this.updateHud();
    this.setInfo(`You don't have ${SETTINGS.ante} coins for the ante, so you're sitting out.\nWatching until the game ends.`);
  }

  private updateHud(): void {
    for (const [id, text] of this.oppNames) {
      const p = this.players.find((q) => q.id === id)!;
      text.setText(`${p.name}${p.isHost ? ' (host)' : ''}: ${this.balances.get(id) ?? 0} coins`);
    }
    const mine = this.balances.get(this.myId) ?? 0;
    this.myCoinsText.setText(`You: ${mine} coins${this.sittingOut ? ' (sitting out)' : ''}`);
    this.potText.setText(`Pot: ${this.pot}`);
  }

  /** Everyone's group for this show flies to the middle, then to the winner (see showAnimation.ts). */
  private revealShow(show: number, winner: string | null, groupsOf: Map<string, Card[][]>): void {
    const entries = [...groupsOf].flatMap(([id, groups]) => {
      const views = id === this.myId ? this.myViews.slice(show * 3, show * 3 + 3) : this.oppViews.get(id)?.[show];
      return views ? [{ views, cards: groups[show], name: this.displayName(id), isWinner: id === winner }] : [];
    });
    playShow(this, this.roundLayer, entries, winner === null ? null : this.pileSpot(winner, show));
    this.tweens.add({ targets: this.myLabels[show], alpha: 0, duration: 300 }); // its cards have left

    this.time.delayedCall(MOVE_MS, () => {
      this.setInfo(
        winner === null
          ? `Show ${show + 1}: tie for the best group - show voided`
          : `Show ${show + 1}: ${this.displayName(winner)} - ${describeGroup(groupsOf.get(winner)![show])}`,
      );
    });
  }

  private writeShowResult(show: number, winner: string | null, groupsOf: Map<string, Card[][]>): void {
    const prefix = `Show ${show + 1}: `;
    if (winner === null) {
      this.showTexts[show].setText(prefix + 'tie for best group - show voided').setColor('#bbbbbb');
    } else {
      const group = groupsOf.get(winner)![show];
      this.showTexts[show].setText(`${prefix}${this.displayName(winner)} - ${describeGroup(group)}`).setColor('#ffd166');
    }
  }

  private displayName(id: string): string {
    return id === this.myId ? 'You' : this.nameOf(id);
  }

  /** Where the cards a player wins are piled: right of my cards, or under an opponent's cards. */
  private pileSpot(id: string, show: number): { x: number; y: number } {
    if (id === this.myId) return { x: this.scale.width - 110 + show * 12, y: MY_Y };
    return { x: this.oppSlotX(id) - 12 + show * 12, y: 168 };
  }

  /** Between rounds only the host can deal the next one (or a new game, once the game is over). */
  private showNextHint(): void {
    this.nextButton.container.setVisible(this.isHost);
    this.nextButton.setLabel(this.gameOver ? 'New game' : 'Next round');
    let hint: string;
    if (this.gameOver) {
      const champion = this.roomPlayers.find((p) => (this.balances.get(p.id) ?? 0) >= SETTINGS.ante);
      const who = champion ? (champion.id === this.myId ? 'You have' : `${champion.name} has`) : '';
      hint = (champion ? `GAME OVER! ${who} won all the coins. ` : 'GAME OVER! Nobody has enough coins left. ') +
        (this.isHost ? `Press New game to play again with ${SETTINGS.startingBalance} coins each.` : 'Waiting for the host to start a new game.');
    } else {
      hint = this.isHost ? 'Press Next round when everyone is ready.' : 'Waiting for the host to deal the next round.';
    }
    this.setInfo(this.resultText ? `${this.resultText}\n${hint}` : hint);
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
    return (this.players.find((p) => p.id === id) ?? this.roomPlayers.find((p) => p.id === id))?.name ?? 'Someone';
  }

  private oppSlotX(id: string): number {
    const opps = this.opponents;
    const seat = opps.findIndex((p) => p.id === id);
    return (this.scale.width * (seat + 0.5)) / opps.length;
  }

  private get oppLayout() {
    return opponentCardLayout(this.opponents.length);
  }

  private oppGroupX(id: string, group: number): number {
    const { scale, overlap } = this.oppLayout;
    const groupW = CARD_W * scale + 2 * overlap;
    return this.oppSlotX(id) + (group - 1) * (groupW + 12);
  }

  /** Each opponent: name, status, and 9 face-down cards in 3 groups. */
  private drawOpponents(): void {
    for (const p of this.opponents) {
      const x = this.oppSlotX(p.id);
      const name = this.add.text(x, 28, '', { ...TEXT, fontSize: '20px' }); // filled in by updateHud
      this.oppNames.set(p.id, name);
      const status = this.add.text(x, 170, 'arranging...', { ...TEXT, fontSize: '15px', color: '#cccccc' });
      this.roundLayer.add([name.setOrigin(0.5), status.setOrigin(0.5)]);
      this.oppStatus.set(p.id, status);

      const groups = [0, 1, 2].map((g) =>
        [0, 1, 2].map((k) => {
          const { scale, overlap } = this.oppLayout;
          const view = new CardView(this, this.oppGroupX(p.id, g) + (k - 1) * overlap, OPP_CARDS_Y, null, scale);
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
