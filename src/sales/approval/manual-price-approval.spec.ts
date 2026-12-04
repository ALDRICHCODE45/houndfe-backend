/**
 * pos-manager-approval — pure arithmetic of the manual price gate, incl. the
 * verify fix (L8): the stored percent always fits DECIMAL(12,2).
 */
import {
  exceedsApprovalThreshold,
  REDUCTION_PERCENT_MIN,
  reductionPercent,
} from './manual-price-approval';

describe('manual price approval arithmetic', () => {
  it('compares "more than the threshold" exactly', () => {
    expect(exceedsApprovalThreshold(1000, 800, 20)).toBe(false);
    expect(exceedsApprovalThreshold(1000, 799, 20)).toBe(true);
    expect(exceedsApprovalThreshold(1000, 1500, 20)).toBe(false);
  });

  it('rounds the reduction to 2 decimals', () => {
    expect(reductionPercent(300, 200)).toBe(33.33);
    expect(reductionPercent(1000, 1000)).toBe(0);
  });

  it('clamps a huge price increase so DECIMAL(12,2) never overflows', () => {
    expect(REDUCTION_PERCENT_MIN).toBe(-9_999_999_999.99);
    expect(reductionPercent(1, 2_000_000_000)).toBe(REDUCTION_PERCENT_MIN);
    expect(reductionPercent(1, 100_000_000)).toBe(-9_999_999_900);
  });
});
