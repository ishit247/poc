/**
 * A short chime: two rising notes when an order is ready for pickup (Sell), or `[660, 990]` and so on for a new kitchen
 * ticket (the board). Silent where the browser allows no audio yet; the screen shows the change either way.
 */
export function chime(notes: readonly number[] = [880, 1320]): void {
  try {
    const ctx = new AudioContext();
    notes.forEach((hz, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = hz; g.gain.value = 0.15;
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + i * 0.18); o.stop(ctx.currentTime + i * 0.18 + 0.15);
    });
    setTimeout(() => void ctx.close(), 300 + notes.length * 200);
  } catch { /* no audio */ }
}
