import { TARGET_SET_POINTS } from '../types.ts';

export interface SetEloResult {
  deltaA: number;
  deltaB: number;
  expectedA: number;
  scoreMultiplier: number;
}

export interface SetValidationResult {
  valid: boolean;
  error?: string;
}

/**
 * Validates a single 11-point table tennis set score.
 * Standard rules:
 * - Both scores must be non-negative integers.
 * - Winner must reach at least 11 points.
 * - Winner must lead by at least 2 points.
 * - If winner has > 11 points, the margin must be exactly 2 (deuce extension, e.g., 12-10, 14-12).
 */
export function validateSetScore(scoreA: number, scoreB: number): SetValidationResult {
  if (!Number.isInteger(scoreA) || !Number.isInteger(scoreB) || scoreA < 0 || scoreB < 0) {
    return { valid: false, error: 'Scores must be non-negative whole numbers.' };
  }
  if (scoreA === scoreB) {
    return { valid: false, error: 'A set cannot end in a tie.' };
  }
  const high = Math.max(scoreA, scoreB);
  const low = Math.min(scoreA, scoreB);

  if (high < TARGET_SET_POINTS) {
    return { valid: false, error: `Winner must reach at least ${TARGET_SET_POINTS} points.` };
  }
  if (high - low < 2) {
    return { valid: false, error: 'Winner must win by at least 2 points.' };
  }
  if (high > TARGET_SET_POINTS && high - low !== 2) {
    return {
      valid: false,
      error: `Extended deuce sets (> ${TARGET_SET_POINTS}) must end with a 2-point margin (e.g. 12-10).`,
    };
  }
  return { valid: true };
}

/**
 * Computes set-score-aware Elo rating changes for a single 11-point table tennis set.
 *
 * - Base expected score: E_A = 1 / (1 + 10^((R_B - R_A) / 400))
 * - When scoreImpactEnabled is true, scales exponentially by point differential:
 *     rawMultiplier = min(2.5, 0.3 * 1.28^|scoreA - scoreB|)
 *     - Tight set (11-9, 12-10, diff 2) -> ~0.49x
 *     - Close set (11-8, diff 3)        -> ~0.63x
 *     - Solid win (11-6, diff 5)        -> ~1.03x
 *     - Dominant win (11-4, diff 7)     -> ~1.69x
 *     - Blowout (11-2..11-0, diff 9+)   -> capped at 2.50x
 * - Autocorrelation damping prevents favorites from farming inflated gains against much weaker opponents.
 * - When scoreImpactEnabled is false, uses a flat 1.0x multiplier.
 * - Zero-sum: deltaB = -deltaA.
 */
export function calculateSetElo(
  ratingA: number,
  ratingB: number,
  scoreA: number,
  scoreB: number,
  scoreImpactEnabled = true,
  kFactor = 32
): SetEloResult {
  const expectedA = 1 / (1 + Math.pow(10, (ratingB - ratingA) / 400));
  const actualA = scoreA > scoreB ? 1 : 0;

  let rawMultiplier = 1;
  if (scoreImpactEnabled) {
    // Exponential scaling based on point differential:
    // diff 2 (11-9, 12-10) -> ~0.49x
    // diff 3 (11-8)        -> ~0.63x
    // diff 5 (11-6)        -> ~1.03x
    // diff 7 (11-4)        -> ~1.69x
    // diff 9+ (11-2..11-0) -> capped at 2.50x
    const diff = Math.abs(scoreA - scoreB);
    rawMultiplier = Math.min(2.5, 0.3 * Math.pow(1.28, diff));
  }

  // Autocorrelation damping (FiveThirtyEight style) when score impact is enabled
  const winnerRatingDiff = actualA === 1 ? ratingA - ratingB : ratingB - ratingA;
  const damping = scoreImpactEnabled
    ? 2.2 / (Math.max(0, winnerRatingDiff) * 0.001 + 2.2)
    : 1;

  const scoreMultiplier = Number((rawMultiplier * damping).toFixed(3));
  const rawDeltaA = kFactor * scoreMultiplier * (actualA - expectedA);
  const deltaA = Math.round(rawDeltaA);
  const deltaB = -deltaA;

  return {
    deltaA,
    deltaB,
    expectedA,
    scoreMultiplier,
  };
}

const ELO_COLOR_STOPS: Array<{ elo: number; hsl: [number, number, number] }> = [
  { elo: 900, hsl: [210, 12, 52] },  // Cool Gray
  { elo: 1200, hsl: [202, 74, 52] }, // Sky Blue
  { elo: 1500, hsl: [214, 42, 56] }, // Light Steel Blue
  { elo: 1900, hsl: [272, 65, 50] }, // Royal Purple
  { elo: 2300, hsl: [350, 76, 46] }, // Crimson
];

/**
 * Returns a single contiguous HSL gradient for an Elo rating:
 * <=900 gray -> 1200 sky blue -> 1500 light steel blue -> 1900 purple -> 2300+ crimson.
 */
export function getEloColor(rating: number): string {
  const fmt = ([h, s, l]: [number, number, number]) =>
    `hsl(${Math.round(h)}, ${Math.round(s)}%, ${Math.round(l)}%)`;

  if (rating <= ELO_COLOR_STOPS[0].elo) {
    return fmt(ELO_COLOR_STOPS[0].hsl);
  }
  const last = ELO_COLOR_STOPS[ELO_COLOR_STOPS.length - 1];
  if (rating >= last.elo) {
    return fmt(last.hsl);
  }
  for (let i = 0; i < ELO_COLOR_STOPS.length - 1; i++) {
    const a = ELO_COLOR_STOPS[i];
    const b = ELO_COLOR_STOPS[i + 1];
    if (rating >= a.elo && rating <= b.elo) {
      const t = (rating - a.elo) / (b.elo - a.elo);
      // Shortest hue path around the color wheel
      let dh = b.hsl[0] - a.hsl[0];
      if (dh > 180) dh -= 360;
      if (dh < -180) dh += 360;
      const h = (a.hsl[0] + dh * t + 360) % 360;
      const s = a.hsl[1] + (b.hsl[1] - a.hsl[1]) * t;
      const l = a.hsl[2] + (b.hsl[2] - a.hsl[2]) * t;
      return fmt([h, s, l]);
    }
  }
  return fmt([145, 64, 37]);
}
