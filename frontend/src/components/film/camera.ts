// A still can illustrate reframing, not parallax, perspective or subject
// motion. Compute framing solely from shot time so seeking, replay and pause
// give the same crop. Offsets are percentages of the fitted picture.
export function cameraCrop(move: string | undefined, fraction: number, seconds: number) {
  const at = Math.min(1, Math.max(0, fraction));
  const u = at * at * (3 - 2 * at);
  const t = at * seconds;
  switch (move) {
    case "push_in": return { scale: 1 + .25 * u, x: 0, y: 2 * u };
    case "pull_out": return { scale: 1.25 - .25 * u, x: 0, y: 2 * (1 - u) };
    case "pan": return { scale: 1.23, x: 11 - 22 * u, y: 0 };
    case "tilt": return { scale: 1.2, x: 0, y: -9.5 + 19 * u };
    case "tracking": return { scale: 1.12 + .075 * at, x: 5 - 14 * at, y: .9 * Math.sin(Math.PI * at) };
    case "crane": return { scale: 1.25 - .16 * u, x: 0, y: -11 + 15 * u };
    case "handheld": return {
      scale: 1.055,
      x: .95 * Math.sin(t * 2.2) + .24 * Math.sin(t * 6.8),
      y: .72 * Math.sin(t * 3.6) - .28 * Math.sin(t * 7),
    };
    default: return { scale: 1, x: 0, y: 0 };
  }
}
