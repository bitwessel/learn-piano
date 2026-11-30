/**
 * Wait-mode evaluation of repeated attempts (real piano samples through a simulated phone
 * microphone): two-hand steps struck up to four times must get through, and wrong input repeated
 * four times must not.
 */
import { describe, it } from 'vitest';
import { checkRetries, samplesAvailable } from './helpers/evalSuite';

describe.skipIf(!samplesAvailable())('detector evaluation', () => {
  it('samples · phone 48k, every step and every mistake made four times', () => checkRetries('samples · phone 48k'));
});
