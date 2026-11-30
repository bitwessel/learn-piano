/**
 * Wait-mode evaluation on a synthetic piano tuned 18 cents flat with stiffer strings, phone microphone: recall, latency and false accepts on a
 * reduced set of scenarios (`detector.sweep.test.ts` runs the full one).
 */
import { describe, it } from 'vitest';
import { checkCondition } from './helpers/evalSuite';

describe('detector evaluation', () => {
  it('synth · phone 44.1k −18c', () => checkCondition('synth · phone 44.1k −18c', 0.94, 0.88));
});
