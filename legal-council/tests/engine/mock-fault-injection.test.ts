import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MockAgentProvider,
  type MockAgentControls,
} from '../../src/engine/providers/mock-provider.js';

const request = { role: 'attore', tier: 2, prompt: 'Atto: memoria' };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('mock provider fault injection', () => {
  it('fails exactly the configured call independently for each provider', async () => {
    vi.stubEnv('LC_MOCK_FAIL_AT', '2');
    vi.stubEnv('LC_MOCK_TEST_GATE', undefined);
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    const first = new MockAgentProvider();
    const second = new MockAgentProvider();

    await expect(first.callAgent(request)).resolves.toMatchObject({ costUsd: 0 });
    await expect(first.callAgent(request)).rejects.toThrow('injected failure at call 2');
    await expect(first.callAgent(request)).resolves.toMatchObject({ costUsd: 0 });
    await expect(second.callAgent(request)).resolves.toMatchObject({ costUsd: 0 });
    await expect(second.callAgent(request)).rejects.toThrow('injected failure at call 2');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('captures the configuration when the provider is created', async () => {
    vi.stubEnv('LC_MOCK_FAIL_AT', '2');
    vi.stubEnv('LC_MOCK_TEST_GATE', undefined);
    const provider = new MockAgentProvider();
    vi.stubEnv('LC_MOCK_FAIL_AT', '1');

    await expect(provider.callAgent(request)).resolves.toMatchObject({ costUsd: 0 });
    await expect(provider.callAgent(request)).rejects.toThrow('injected failure at call 2');
    await expect(new MockAgentProvider().callAgent(request)).rejects.toThrow(
      'injected failure at call 1',
    );
  });

  it.each([undefined, '', '0', '-1', '01', '1.0', ' 1', '1 ', '1e0', 'invalid'])(
    'ignores invalid or absent configuration %s',
    async (value) => {
      vi.stubEnv('LC_MOCK_FAIL_AT', value);
      vi.stubEnv('LC_MOCK_TEST_GATE', undefined);
      const provider = new MockAgentProvider();
      await expect(provider.callAgent(request)).resolves.toMatchObject({ costUsd: 0 });
      await expect(provider.callAgent(request)).resolves.toMatchObject({ costUsd: 0 });
    },
  );

  it.each([undefined, 'production', 'development'])(
    'ignores LC_MOCK_FAIL_AT and LC_MOCK_TEST_GATE when NODE_ENV is %j',
    async (nodeEnv) => {
      vi.stubEnv('NODE_ENV', nodeEnv);
      vi.stubEnv('LC_MOCK_FAIL_AT', '1');
      vi.stubEnv('LC_MOCK_TEST_GATE', '/nonexistent/never-released-gate');
      const provider = new MockAgentProvider();
      for (let call = 0; call < 3; call += 1) {
        await expect(provider.callAgent(request)).resolves.toMatchObject({ costUsd: 0 });
      }
    },
  );

  it('accepts injected controls regardless of the environment', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const controls: MockAgentControls = { failAt: '1' };
    const provider = new MockAgentProvider(controls);
    await expect(provider.callAgent(request)).rejects.toThrow('injected failure at call 1');
    await expect(provider.callAgent(request)).resolves.toMatchObject({ costUsd: 0 });
  });
});
