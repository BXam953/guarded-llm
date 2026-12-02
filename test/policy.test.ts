import { describe, expect, it } from 'vitest';
import { policyAllows, type DataPolicy } from '../src/index.js';

const policy = (p: Partial<DataPolicy>): DataPolicy => ({ trainsOnData: false, retentionDays: 0, region: 'us', ...p });

describe('policyAllows', () => {
  it('always allows public data', () => {
    expect(policyAllows(policy({ trainsOnData: true, retentionDays: null }), 'public')).toBe(true);
  });
  it('never sends personal or sensitive data to a provider that trains on it', () => {
    expect(policyAllows(policy({ trainsOnData: true }), 'personal')).toBe(false);
    expect(policyAllows(policy({ trainsOnData: true }), 'sensitive')).toBe(false);
  });
  it('sends sensitive data only within the retention limit, and never when retention is unknown', () => {
    expect(policyAllows(policy({ retentionDays: 30 }), 'sensitive')).toBe(true);
    expect(policyAllows(policy({ retentionDays: 31 }), 'sensitive')).toBe(false);
    expect(policyAllows(policy({ retentionDays: null }), 'sensitive')).toBe(false);
    expect(policyAllows(policy({ retentionDays: 31 }), 'sensitive', { maxSensitiveRetentionDays: 90 })).toBe(true);
  });
});
