import Phaser from 'phaser';
import { beep } from './sound';

/**
 * The "Time: 0:42" clock shown while arranging. It counts real time (Date.now), not game
 * time, so it stays right even if the browser tab was in the background for a while.
 */
export class Countdown {
  private readonly scene: Phaser.Scene;
  private readonly text: Phaser.GameObjects.Text;
  private timer: Phaser.Time.TimerEvent | null = null;
  private endAt = 0;
  private lastShown = -1;

  constructor(scene: Phaser.Scene, x: number, y: number) {
    this.scene = scene;
    this.text = scene.add
      .text(x, y, '', { fontFamily: 'Arial', fontSize: '26px', color: '#ffffff' })
      .setOrigin(0.5)
      .setDepth(2);
  }

  /** Count down from `seconds`, then call `onEnd` once. */
  start(seconds: number, onEnd: () => void): void {
    this.stop();
    this.endAt = Date.now() + seconds * 1000;
    this.lastShown = -1;
    this.text.setVisible(true);
    const tick = () => {
      const left = Math.max(0, Math.ceil((this.endAt - Date.now()) / 1000));
      if (left !== this.lastShown) {
        this.lastShown = left;
        this.text.setText(`Time: ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`);
        this.text.setColor(left <= 10 ? '#ff6b6b' : '#ffffff'); // red for the last 10 seconds
        if (left > 0 && left <= 5) beep(1200, 50, 0.03); // a tick for the last 5 seconds
      }
      if (left === 0) {
        this.stop(false);
        onEnd();
      }
    };
    this.timer = this.scene.time.addEvent({ delay: 200, loop: true, callback: tick });
    tick();
  }

  /** Stop counting. `hide` also clears the clock from the screen. */
  stop(hide = true): void {
    this.timer?.remove();
    this.timer = null;
    if (hide) this.text.setVisible(false);
  }
}
