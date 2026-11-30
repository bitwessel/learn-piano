/**
 * Wait-mode evaluation on a synthetic piano with badly beating unisons in a noisy room: recall, latency and false accepts on a
 * reduced set of scenarios (`detector.sweep.test.ts` runs the full one).
 */
import { describe, it } from 'vitest';
import { checkCondition } from './helpers/evalSuite';

describe('detector evaluation', () => {
  it('synth · noisy 48k +15c', () => checkCondition('synth · noisy 48k +15c', 0.95, 0.94, 2));
});
