import { afterEach, describe, expect, it, vi } from 'vitest';
import { ownerPidIsProvablyDead } from '../../src/db/process-liveness.js';

describe('process liveness', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'does not signal or declare invalid PID %s dead',
    (pid) => {
      const kill = vi.spyOn(process, 'kill');
      expect(ownerPidIsProvablyDead(pid)).toBe(false);
      expect(kill).not.toHaveBeenCalled();
    },
  );

  it('treats a successful signal check as alive', () => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    expect(ownerPidIsProvablyDead(12345)).toBe(false);
    expect(kill).toHaveBeenCalledWith(12345, 0);
  });

  it.each([
    ['ESRCH', true],
    ['EPERM', false],
    ['EACCES', false],
    ['EINVAL', false],
  ])('treats %s as dead only when absence is proven', (code, expected) => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('signal failed'), { code });
    });
    expect(ownerPidIsProvablyDead(12345)).toBe(expected);
  });

  it('treats an unclassified signal failure as unknown', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw null;
    });
    expect(ownerPidIsProvablyDead(12345)).toBe(false);
  });
});
