import Phaser from 'phaser';
import type { Card } from '../game/card';
import { handName } from '../game/hand';
import { CARD_H, CARD_W, CardView } from './CardView';
import { sounds } from './sound';

// The reveal of one show, shared by the offline and online tables:
//   1. every player's group for this show flies face up to the middle of the table
//   2. it stays there a moment so everyone can read it; the winning group lights up
//   3. all the cards fly to the winner and land in a small pile by their seat
//      (if the show is tied, the cards just fade away)

export const CENTER_Y = 372; // where the groups line up in the middle
const CENTER_SCALE = 0.75;
const CENTER_GAP = 24; // space between two groups in the middle
const PILE_SCALE = 0.3;

export const MOVE_MS = 450; // flying to the middle
export const HOLD_MS = 1300; // time to read the groups
export const COLLECT_MS = 500; // flying to the winner
/** How long one show takes from start to finish, so the next one can follow it. */
export const SHOW_MS = MOVE_MS + HOLD_MS + COLLECT_MS + 250;

export interface ShowEntry {
  views: CardView[]; // the player's 3 cards for this show, where they are now (face up or down)
  cards: readonly Card[]; // what those cards are
  name: string; // written above the group in the middle
  isWinner: boolean;
}

/**
 * How big to draw opponents' cards along the top. Fewer opponents leave more room, so their
 * cards can be bigger. `overlap` is how far each card sits to the right of the one before.
 */
export function opponentCardLayout(opponents: number): { scale: number; overlap: number } {
  if (opponents <= 2) return { scale: 0.75, overlap: 34 };
  if (opponents === 3) return { scale: 0.68, overlap: 28 };
  return { scale: 0.6, overlap: 22 };
}

/**
 * Play one show. `pile` is where the winner's pile is (null if the show is voided).
 * Everything new is added to `layer`, so clearing the layer clears it all.
 */
export function playShow(
  scene: Phaser.Scene,
  layer: Phaser.GameObjects.Container,
  entries: ShowEntry[],
  pile: { x: number; y: number } | null,
): void {
  sounds.flip();
  const cardW = CARD_W * CENTER_SCALE;
  const groupW = 3 * cardW + 2 * 6;
  const totalW = entries.length * groupW + (entries.length - 1) * CENTER_GAP;
  const left = scene.scale.width / 2 - totalW / 2;

  const allViews: CardView[] = [];
  const captions: Phaser.GameObjects.Text[] = [];
  const winnerViews: CardView[] = [];

  entries.forEach((entry, i) => {
    const centerX = left + i * (groupW + CENTER_GAP) + groupW / 2;

    entry.views.forEach((old, k) => {
      // Swap the card for a face-up one in the same spot, then fly it to the middle.
      const view = new CardView(scene, old.x, old.y, entry.cards[k], old.scaleY);
      layer.add(view);
      old.destroy();
      allViews.push(view);
      if (entry.isWinner) winnerViews.push(view);
      scene.tweens.add({
        targets: view,
        x: centerX + (k - 1) * (cardW + 6),
        y: CENTER_Y,
        scale: CENTER_SCALE,
        duration: MOVE_MS,
        delay: i * 60, // groups leave one just after another
        ease: 'Cubic.easeOut',
      });
    });

    const caption = scene.add
      .text(centerX, CENTER_Y - (CARD_H * CENTER_SCALE) / 2 - 12, `${entry.name}: ${handName(entry.cards)}`, {
        fontFamily: 'Arial',
        fontSize: '14px',
        color: entry.isWinner ? '#ffd166' : '#ffffff',
      })
      .setOrigin(0.5)
      .setAlpha(0);
    layer.add(caption);
    captions.push(caption);
  });

  // 2. Everyone's group is in the middle: show the names and light up the winner.
  scene.time.delayedCall(MOVE_MS + entries.length * 60, () => {
    scene.tweens.add({ targets: captions, alpha: 1, duration: 200 });
    if (winnerViews.length) {
      sounds.showWin();
      winnerViews.forEach((v) => v.setHighlight(true));
      scene.tweens.add({ targets: winnerViews, y: CENTER_Y - 12, duration: 150, yoyo: true });
    }
  });

  // 3. Collect the cards.
  scene.time.delayedCall(MOVE_MS + HOLD_MS, () => {
    scene.tweens.add({ targets: captions, alpha: 0, duration: 200, onComplete: () => captions.forEach((c) => c.destroy()) });
    allViews.forEach((view, n) => {
      view.setHighlight(false);
      if (pile) {
        scene.tweens.add({
          targets: view,
          x: pile.x + (n % 3) * 4, // a slightly messy stack looks more like a real pile
          y: pile.y + Math.floor(n / 3) * 2,
          scale: PILE_SCALE,
          duration: COLLECT_MS,
          delay: n * 25,
          ease: 'Cubic.easeIn', // starts slowly, then sweeps in
          onStart: () => (n % 3 === 0 ? sounds.deal() : undefined),
        });
      } else {
        scene.tweens.add({
          targets: view,
          alpha: 0,
          y: CENTER_Y + 20,
          duration: COLLECT_MS,
          onComplete: () => view.destroy(),
        });
      }
    });
  });
}
