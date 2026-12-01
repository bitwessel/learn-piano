/**
 * Wait-mode evaluation on real piano samples played through a digital keyboard's small speakers into
 * a phone that levels its input (bass loss, speaker resonances, fast automatic gain control that
 * flattens attacks): recall, latency and false accepts on a reduced set of scenarios.
 */
import { describe, it } from 'vitest';
import { checkCondition, samplesAvailable } from './helpers/evalSuite';

describe.skipIf(!samplesAvailable())('detector evaluation', () => {
  it('samples · keyboard→iPhone 48k', () => checkCondition('samples · keyboard→iPhone 48k', 0.97, 0.8));
});
