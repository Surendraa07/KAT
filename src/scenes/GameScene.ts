import Phaser from 'phaser';
import { SETTINGS } from '../settings';
import type { Card } from '../game/card';
import { createDeck, deal, shuffle } from '../game/deck';
import { describeGroup, handName } from '../game/hand';
import { resolveRound, sortGroups, toGroups, validateArrangement, type Arrangement } from '../game/round';
import { botArrange } from '../game/bot';
import {
  canAfford,
  collectAntes,
  createTable,
  gameStatus,
  loadBalance,
  payout,
  saveBalance,
  type Table,
} from '../game/table';
import { CARD_H, CARD_W, CardView } from '../ui/CardView';
import { makeButton, type Button } from '../ui/button';
import { sounds } from '../ui/sound';
import { Countdown } from '../ui/countdown';
import { MOVE_MS, SHOW_MS, opponentCardLayout, playShow } from '../ui/showAnimation';

// The table screen. One round goes:
//   ante -> deal (animated) -> human arranges (bots arrange instantly) -> reveal shows 1-3 -> payout
// All the rules come from src/game/; this file only draws things and reacts to clicks.

type Phase = 'dealing' | 'arranging' | 'revealing' | 'roundOver';

const TEXT = { fontFamily: 'Arial', color: '#ffffff' };
const HUMAN_Y = 515;
const BOT_CARDS_Y = 100;
const GROUP_GAP = 50;
const DECK_X = 110; // where the face-down deck sits while dealing
const DECK_Y = 290;
const DEAL_STEP = 45; // ms between one card leaving the deck and the next
const DEAL_FLIGHT = 220; // ms each card takes to fly to its place

export class GameScene extends Phaser.Scene {
  private table!: Table;
  private roundNumber = 0;
  private phase: Phase = 'arranging';

  private inRound: number[] = []; // table indexes of players in this round
  private arrangements = new Map<number, Arrangement>(); // bots' groups, by player index
  private humanCards: Card[] = []; // 9 cards; positions 0-2 = group 1, 3-5 = group 2, 6-8 = group 3
  private selected: number | null = null;

  // Everything drawn for the current round goes in this layer, so we can clear it in one go.
  private roundLayer!: Phaser.GameObjects.Container;
  private humanViews: CardView[] = [];
  private botViews = new Map<number, CardView[][]>(); // [group][card]
  private humanLabels: Phaser.GameObjects.Text[] = [];

  private playerTexts: Phaser.GameObjects.Text[] = [];
  private potText!: Phaser.GameObjects.Text;
  private infoText!: Phaser.GameObjects.Text;
  private showTexts: Phaser.GameObjects.Text[] = [];
  private confirmButton!: Button;
  private nextButton!: Button;
  private countdown!: Countdown;

  constructor() {
    super('GameScene');
  }

  // init() receives the data passed to scene.start('GameScene', data).
  init(data: { botCount: number }): void {
    this.table = createTable(loadBalance(), data.botCount);
    this.roundNumber = 0;
  }

  create(): void {
    const { width } = this.scale;
    // depth 1: cards are drawn above the texts, so cards passing through the middle cover them.
    this.roundLayer = this.add.container(0, 0).setDepth(1);

    // Name + balance for each bot along the top, and for the human above their cards.
    this.playerTexts = this.table.players.map((p, i) =>
      p.isHuman
        ? this.add.text(width / 2, HUMAN_Y + CARD_H / 2 + 27, '', { ...TEXT, fontSize: '20px' }).setOrigin(0.5) // under your cards, out of the reveal's way
        : this.add.text(this.botSlotX(i), 28, '', { ...TEXT, fontSize: '20px' }).setOrigin(0.5),
    );

    this.potText = this.add.text(width / 2, 200, '', { ...TEXT, fontSize: '26px', color: '#ffd166' }).setOrigin(0.5);
    this.infoText = this.add
      .text(width / 2, 238, '', { ...TEXT, fontSize: '20px', align: 'center' })
      .setOrigin(0.5);
    this.showTexts = [0, 1, 2].map((i) =>
      this.add.text(width / 2, 275 + i * 26, '', { ...TEXT, fontSize: '18px' }).setOrigin(0.5),
    );

    this.confirmButton = makeButton(this, width / 2 - 115, 650, 'Confirm', () => this.confirm(), 210);
    this.nextButton = makeButton(this, width / 2 + 115, 650, 'Next round', () => this.next(), 210);
    makeButton(this, 70, 690, 'Menu', () => this.scene.start('TitleScene'), 110);
    this.countdown = new Countdown(this, width - 120, 650);

    this.startRound();
  }

  // ---------- Round flow ----------

  private startRound(): void {
    if (gameStatus(this.table) !== 'playing') {
      this.scene.start('GameOverScene', { status: gameStatus(this.table), balance: this.human.balance });
      return;
    }

    this.roundNumber++;
    this.inRound = collectAntes(this.table);
    saveBalance(this.human.balance);

    const { hands } = deal(shuffle(createDeck()), this.inRound.length);
    this.arrangements.clear();
    this.inRound.forEach((player, i) => {
      if (player === 0) this.humanCards = hands[i];
      else this.arrangements.set(player, botArrange(hands[i], this.inRound.length - 1));
    });
    this.selected = null;

    this.roundLayer.removeAll(true); // true = destroy the old cards too
    this.botViews.clear();
    this.showTexts.forEach((t) => t.setText(''));
    this.humanViews = [];
    this.humanLabels = [];
    this.drawBots();
    this.updateHud();

    this.infoText.setText(`Round ${this.roundNumber}: everyone antes ${SETTINGS.ante}.\nDealing...`);
    this.setPhase('dealing');
    this.animateDeal(() => {
      this.drawHuman();
      this.flipHumanCards();
      this.showArrangeHint();
      this.setPhase('arranging');
      this.countdown.start(SETTINGS.arrangeSeconds, () => this.timeUp());
    });
  }

  /** The instructions shown while arranging. Also replaces an old error once the cards change. */
  private showArrangeHint(): void {
    this.infoText.setText(
      `Round ${this.roundNumber}: everyone antes ${SETTINGS.ante}.\n` +
        'Click two cards to swap them. Strongest group on the left.',
    );
  }

  /**
   * Fly face-down cards from the deck to every player, one card each in turn, like a real
   * dealer. The cards are created in their final places first; we remember each place,
   * move the card to the deck, and let a tween slide it back. Calls `done` when finished.
   */
  private animateDeal(done: () => void): void {
    const pile = [0, 1, 2].map((i) => new CardView(this, DECK_X - i * 2, DECK_Y - i * 2, null));
    // The human's cards fly face down too; their real, face-up cards are drawn afterwards.
    const humanBacks = this.humanCards.map((_, i) => new CardView(this, this.humanCardX(i), HUMAN_Y, null));
    this.roundLayer.add([...pile, ...humanBacks]);

    // Dealing order: card 1 to everyone, then card 2 to everyone, ... up to card 9.
    const flights: CardView[] = [];
    for (let k = 0; k < SETTINGS.cardsPerPlayer; k++) {
      for (const player of this.inRound) {
        flights.push(player === 0 ? humanBacks[k] : this.botViews.get(player)![Math.floor(k / 3)][k % 3]);
      }
    }

    flights.forEach((view, n) => {
      const { x, y, scale } = view; // the final place and size
      view.setPosition(DECK_X, DECK_Y).setScale(1).setVisible(false);
      this.tweens.add({
        targets: view,
        x,
        y,
        scale,
        delay: n * DEAL_STEP, // each card starts a little after the one before
        duration: DEAL_FLIGHT,
        ease: 'Cubic.easeOut', // fast at first, gentle landing
        onStart: () => {
          view.setVisible(true);
          this.roundLayer.bringToTop(view); // the flying card passes over cards already dealt
          sounds.deal();
        },
      });
    });

    this.time.delayedCall(flights.length * DEAL_STEP + DEAL_FLIGHT, () => {
      pile.forEach((v) => v.destroy());
      humanBacks.forEach((v) => v.destroy());
      done();
    });
  }

  /** Turn the human's cards face up: squash each card to zero width, then grow it back. */
  private flipHumanCards(): void {
    sounds.flip();
    this.humanViews.forEach((view, i) => {
      view.scaleX = 0;
      this.tweens.add({ targets: view, scaleX: 1, duration: 160, delay: i * 30, ease: 'Sine.easeOut' });
    });
  }

  private setPhase(phase: Phase): void {
    this.phase = phase;
    this.confirmButton.setEnabled(phase === 'arranging');
    this.nextButton.container.setVisible(phase === 'roundOver');
  }

  private confirm(): void {
    const groups = toGroups(this.humanCards);
    const error = validateArrangement(groups);
    if (error) {
      sounds.error();
      this.infoText.setText(error);
      this.tweens.add({ targets: this.infoText, x: '+=8', duration: 50, yoyo: true, repeat: 3 });
      return;
    }
    this.arrangements.set(0, groups);
    this.countdown.stop();
    this.selectCard(null);
    this.setPhase('revealing');
    this.reveal();
  }

  /** Out of time: play the cards as grouped now, strongest group first so it's always legal. */
  private timeUp(): void {
    if (this.phase !== 'arranging') return;
    this.humanCards = sortGroups(toGroups(this.humanCards)).flat();
    this.drawHuman();
    this.confirm();
  }

  /** Reveal shows 1, 2, 3 one after another, then settle the pot. */
  private reveal(): void {
    // resolveRound works on a plain list, so map list positions back to table indexes.
    const players = this.inRound;
    const result = resolveRound(players.map((p) => this.arrangements.get(p)!));
    this.infoText.setText('Revealing...');

    const showWinners = result.showWinners.map((pos) => (pos === null ? null : players[pos]));
    showWinners.forEach((winner, show) => {
      this.time.delayedCall(700 + show * SHOW_MS, () => this.revealShow(show, winner));
    });

    this.time.delayedCall(700 + 3 * SHOW_MS, () => {
      showWinners.forEach((winner, show) => this.writeShowResult(show, winner)); // the summary of all 3 shows
      const winner = result.winner === null ? null : players[result.winner];
      const won = payout(this.table, winner);
      saveBalance(this.human.balance);
      if (winner === null) {
        sounds.kitti();
        this.infoText.setText(`KITTI! Nobody won two shows in a row.\nThe pot of ${this.table.pot} carries over.`);
      } else {
        sounds.roundWin();
        const who = winner === 0 ? 'You win' : `${this.table.players[winner].name} wins`;
        this.infoText.setText(`${who} the pot of ${won} coins!`);
      }
      this.updateHud();
      this.nextButton.setLabel(gameStatus(this.table) === 'playing' ? 'Next round' : 'Continue');
      this.setPhase('roundOver');
    });
  }

  /** Everyone's group for this show flies to the middle, then to the winner (see showAnimation.ts). */
  private revealShow(show: number, winner: number | null): void {
    const entries = this.inRound.map((player) => ({
      views: player === 0 ? this.humanViews.slice(show * 3, show * 3 + 3) : this.botViews.get(player)![show],
      cards: this.arrangements.get(player)![show],
      name: this.nameOf(player),
      isWinner: player === winner,
    }));
    playShow(this, this.roundLayer, entries, winner === null ? null : this.pileSpot(winner, show));
    this.tweens.add({ targets: this.humanLabels[show], alpha: 0, duration: 300 }); // its cards have left

    this.time.delayedCall(MOVE_MS, () => {
      this.infoText.setText(
        winner === null
          ? `Show ${show + 1}: tie for the best group - show voided`
          : `Show ${show + 1}: ${this.nameOf(winner)} - ${describeGroup(this.arrangements.get(winner)![show])}`,
      );
    });
  }

  private writeShowResult(show: number, winner: number | null): void {
    const label = `Show ${show + 1}: `;
    if (winner === null) {
      this.showTexts[show].setText(label + 'tie for best group - show voided').setColor('#bbbbbb');
    } else {
      const group = this.arrangements.get(winner)![show];
      this.showTexts[show].setText(`${label}${this.nameOf(winner)} - ${describeGroup(group)}`).setColor('#ffd166');
    }
  }

  private nameOf(player: number): string {
    return player === 0 ? 'You' : this.table.players[player].name;
  }

  /** Where the cards a player wins are piled: right of your cards, or under a bot's cards. */
  private pileSpot(player: number, show: number): { x: number; y: number } {
    if (player === 0) return { x: this.scale.width - 110 + show * 12, y: HUMAN_Y };
    return { x: this.botSlotX(player) - 12 + show * 12, y: 168 };
  }

  private next(): void {
    if (gameStatus(this.table) !== 'playing') {
      this.scene.start('GameOverScene', { status: gameStatus(this.table), balance: this.human.balance });
    } else {
      this.startRound();
    }
  }

  // ---------- Human arranging ----------

  private clickCard(index: number): void {
    if (this.phase !== 'arranging') return;
    if (this.selected === null) {
      sounds.select();
      this.selectCard(index);
    } else if (this.selected === index) {
      this.selectCard(null);
    } else {
      sounds.swap();
      const cards = this.humanCards;
      [cards[this.selected], cards[index]] = [cards[index], cards[this.selected]];
      this.selected = null;
      this.drawHuman();
      this.showArrangeHint();
    }
  }

  private selectCard(index: number | null): void {
    this.selected = index;
    this.humanViews.forEach((v, i) => {
      v.setHighlight(i === index);
      v.y = HUMAN_Y - (i === index ? 14 : 0);
    });
  }

  // ---------- Drawing ----------

  private get human() {
    return this.table.players[0];
  }

  private botSlotX(player: number): number {
    const bots = this.table.players.length - 1;
    return (this.scale.width * (player - 0.5)) / bots;
  }

  private get botLayout() {
    return opponentCardLayout(this.table.players.length - 1);
  }

  private botGroupCenterX(player: number, group: number): number {
    const { scale, overlap } = this.botLayout;
    const groupW = CARD_W * scale + 2 * overlap;
    return this.botSlotX(player) + (group - 1) * (groupW + 12);
  }

  private drawBots(): void {
    for (let player = 1; player < this.table.players.length; player++) {
      if (!this.inRound.includes(player)) {
        this.roundLayer.add(
          this.add
            .text(this.botSlotX(player), BOT_CARDS_Y, 'OUT', { ...TEXT, fontSize: '28px', color: '#888888' })
            .setOrigin(0.5),
        );
        continue;
      }
      const groups = [0, 1, 2].map((g) =>
        [0, 1, 2].map((k) => {
          const { scale, overlap } = this.botLayout;
          const view = new CardView(this, this.botGroupCenterX(player, g) + (k - 1) * overlap, BOT_CARDS_Y, null, scale);
          this.roundLayer.add(view);
          return view;
        }),
      );
      this.botViews.set(player, groups);
    }
  }

  private humanCardX(index: number): number {
    const groupW = 3 * CARD_W + 2 * 6;
    const totalW = 3 * groupW + 2 * GROUP_GAP;
    const group = Math.floor(index / 3);
    const left = this.scale.width / 2 - totalW / 2 + group * (groupW + GROUP_GAP);
    return left + CARD_W / 2 + (index % 3) * (CARD_W + 6);
  }

  /** Redraw the human's 9 cards and the label above each group. */
  private drawHuman(): void {
    this.humanViews.forEach((v) => v.destroy());
    this.humanLabels.forEach((t) => t.destroy());

    this.humanViews = this.humanCards.map((card, i) => {
      const view = new CardView(this, this.humanCardX(i), HUMAN_Y, card).onClick(() => this.clickCard(i));
      this.roundLayer.add(view);
      return view;
    });

    // Label each group, and colour it red if it breaks the group 1 >= 2 >= 3 rule.
    const groups = toGroups(this.humanCards);
    const error = validateArrangement(groups);
    const badGroup = error?.startsWith('Group 1') ? 1 : error?.startsWith('Group 2') ? 2 : -1;
    this.humanLabels = groups.map((g, i) => {
      const text = this.add
        .text(this.humanCardX(i * 3 + 1), HUMAN_Y - CARD_H / 2 - 24, `Show ${i + 1}: ${handName(g)}`, {
          ...TEXT,
          fontSize: '18px',
          color: i === badGroup ? '#ff6b6b' : '#b7f0c0',
        })
        .setOrigin(0.5);
      this.roundLayer.add(text);
      return text;
    });
  }

  private updateHud(): void {
    this.table.players.forEach((p, i) => {
      const out = !canAfford(p) && !this.inRound.includes(i);
      this.playerTexts[i].setText(out ? `${p.name}: out` : `${p.name}: ${p.balance} coins`);
    });
    this.potText.setText(`Pot: ${this.table.pot}`);
  }
}
