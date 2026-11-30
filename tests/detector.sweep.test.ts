/**
 * Full evaluation sweep (slow; minutes): `SWEEP=1 npx vitest run tests/detector.sweep.test.ts --silent=false`.
 * Optional: SWEEP_DENSITY (default 2), SWEEP_COND / SWEEP_FAM (substring filters), SWEEP_FAILS=n (list n
 * failing scenarios per family), SWEEP_OPTS='{"riseDb":7}' (detector options to try),
 * SWEEP_MODE=retry (strike every step / wrong input four times instead of the normal suite).
 */
import { describe, it } from 'vitest';
import { loadSampleBank } from './helpers/samples';
import { conditions, runRetrySuite, runSuite } from './helpers/suite';

const enabled = !!process.env.SWEEP;
const density = Number(process.env.SWEEP_DENSITY ?? 2);
const condFilter = process.env.SWEEP_COND ?? '';
const famFilter = process.env.SWEEP_FAM ?? '';
const showFails = Number(process.env.SWEEP_FAILS ?? 0);
const detector = process.env.SWEEP_OPTS ? JSON.parse(process.env.SWEEP_OPTS) : undefined;

describe.runIf(enabled)('detector sweep', () => {
  it('prints recall / false-accept tables per condition', { timeout: 3_600_000 }, () => {
    for (const cond of conditions(loadSampleBank()).filter((c) => c.name.includes(condFilter))) {
      if (process.env.SWEEP_MODE === 'retry') {
        const { wrong, stuck, report } = runRetrySuite(cond, density, { detector }, famFilter);
        console.log(report);
        if (showFails) for (const label of stuck) console.log('  STUCK ' + label);
        if (showFails) for (const name of wrong.names()) for (const f of wrong.failures(name).slice(0, showFails)) console.log('  ✗ ' + f);
        continue;
      }
      const { positives, negatives, report } = runSuite(cond, density, { detector }, famFilter);
      console.log(report);
      if (!showFails) continue;
      for (const tally of [positives, negatives]) {
        for (const name of tally.names()) {
          const failures = tally.failures(name);
          if (failures.length) console.log(`  ✗ ${name}\n     ` + failures.slice(0, showFails).join('\n     '));
        }
      }
    }
  });
});
