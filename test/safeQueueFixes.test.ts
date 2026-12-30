import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAddress } from 'viem';
import Safe from '@safe-global/protocol-kit';
import type { SafeTransactionData } from '@safe-global/types-kit';
import {
  getSafeNextNonce,
  proposeSafePaymentTransaction,
  type SafeProposalEnv,
} from '../server/safeProposals';
import { SAFE_QUEUE_API_URL } from '../server/safeQueue';

vi.mock('@safe-global/protocol-kit', () => ({
  default: {
    init: vi.fn(),
  },
}));

const SAFE_ADDRESS = '0x0000000000000000000000000000000000000001';
const CHECKSUM_SAFE_ADDRESS = getAddress(SAFE_ADDRESS);
const API_KEY = 'test-safe-api-key';
const SIGNATURE = '0x' + '11'.repeat(65);
const SAFE_TX_HASH = '0x' + 'ab'.repeat(32);
const TX_URL = SAFE_QUEUE_API_URL + '/multisig-transactions/' + SAFE_TX_HASH;

const transactionData: SafeTransactionData = {
  to: '0x0F5D2fB29fb7d3CFeE444a200298f468908cC942',
  value: '0',
  data: '0x1234',
  operation: 0,
  safeTxGas: '0',
  baseGas: '0',
  gasPrice: '0',
  gasToken: '0x0000000000000000000000000000000000000000',
  refundReceiver: '0x0000000000000000000000000000000000000000',
  nonce: 8,
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.mocked(Safe.init).mockReset();
});

function mockProtocolKit() {
  vi.mocked(Safe.init).mockResolvedValue({
    createTransaction: vi.fn().mockResolvedValue({ data: transactionData }),
    getTransactionHash: vi.fn().mockResolvedValue(SAFE_TX_HASH),
    signHash: vi.fn().mockResolvedValue({ data: SIGNATURE }),
  } as unknown as Awaited<ReturnType<typeof Safe.init>>);
}

function propose(
  onPrepared?: (prepared: { safeTxHash: string; nonce: number }) => Promise<void>
) {
  return proposeSafePaymentTransaction({
    env: env(),
    payments: [
      {
        name: 'Curator',
        address: '0x0000000000000000000000000000000000000002',
        amountMana: 1,
      },
    ],
    nonce: 8,
    origin: 'dao-council:auto:test',
    onPrepared,
  });
}

describe('proposal idempotency', () => {
  it('records the signed hash before sending the proposal', async () => {
    mockProtocolKit();
    const events: string[] = [];
    mockFetch(async (_url, init) => {
      events.push(init?.method ?? 'GET');
      return json({ safeTxHash: SAFE_TX_HASH, nonce: '8' }, 201);
    });

    await propose(async (prepared) => {
      events.push('prepared ' + prepared.safeTxHash + ' ' + prepared.nonce);
    });

    expect(events).toEqual(['prepared ' + SAFE_TX_HASH + ' 8', 'POST']);
  });

  it('treats a 409 as success when the stored transaction matches', async () => {
    mockProtocolKit();
    const fetchMock = mockFetch(async (url, init) => {
      if (init?.method === 'POST') {
        return json({ detail: 'Transaction already exists' }, 409);
      }

      expect(url).toBe(TX_URL);
      return json({
        safeTxHash: SAFE_TX_HASH,
        chainId: '1',
        safe: CHECKSUM_SAFE_ADDRESS,
        nonce: '8',
      });
    });

    await expect(propose()).resolves.toMatchObject({
      safeTxHash: SAFE_TX_HASH,
      nonce: 8,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the 409 error when the stored transaction cannot be read', async () => {
    mockProtocolKit();
    mockFetch(async (_url, init) => {
      if (init?.method === 'POST') {
        return json({ detail: 'Transaction already exists' }, 409);
      }

      return json({ detail: 'Not found' }, 404);
    });

    await expect(propose()).rejects.toThrow(
      'Safe Queue Service request failed (409): Transaction already exists'
    );
  });

  it('does not retry a failed proposal POST', async () => {
    mockProtocolKit();
    const fetchMock = mockFetch(async () => json({ detail: 'unavailable' }, 503));

    await expect(propose()).rejects.toThrow(
      'Safe Queue Service request failed (503): unavailable'
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('Safe request retries and errors', () => {
  it('retries a GET after a transient error', async () => {
    vi.useFakeTimers();
    let queueCalls = 0;
    mockFetch(async (url) => {
      if (url.includes('tx-service')) {
        return json({ nonce: '5' });
      }

      queueCalls += 1;
      if (queueCalls === 1) {
        return json({ detail: 'Safe information is unavailable' }, 503);
      }

      return json({ count: 0, next: null, results: [] });
    });

    const next = getSafeNextNonce(env());
    await vi.runAllTimersAsync();
    await expect(next).resolves.toBe(5);
    expect(queueCalls).toBe(2);
  });

  it('retries a GET that times out and reports the timeout', async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(async (_url, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });

    const next = getSafeNextNonce(env());
    const assertion = expect(next).rejects.toThrow('request timed out after 10000 ms');
    await vi.runAllTimersAsync();
    await assertion;
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it('does not retry a GET validation error', async () => {
    const fetchMock = mockFetch(async (url) => {
      if (url.includes('tx-service')) {
        return json({ nonce: '5' });
      }

      return json({ detail: 'Invalid safes' }, 422);
    });

    await expect(getSafeNextNonce(env())).rejects.toThrow(
      'Safe Queue Service request failed (422): Invalid safes'
    );
    expect(
      fetchMock.mock.calls.filter(([input]) => String(input).includes('/queue/'))
    ).toHaveLength(1);
  });

  it('reads the Safe rate-limit error message', async () => {
    vi.useFakeTimers();
    mockFetch(async () => json({ error_msg: 'Too many requests per second' }, 429));

    const next = getSafeNextNonce(env());
    const assertion = expect(next).rejects.toThrow(
      'request failed (429): Too many requests per second'
    );
    await vi.runAllTimersAsync();
    await assertion;
  });

  it('truncates long raw error bodies', async () => {
    mockFetch(async (url) => {
      if (url.includes('tx-service')) {
        return json({ nonce: '5' });
      }

      return new Response('<html>' + 'x'.repeat(2000) + '</html>', {
        status: 400,
        headers: { 'content-type': 'text/html' },
      });
    });

    const error = await getSafeNextNonce(env()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('Safe Queue Service request failed (400): <html>');
    expect(message.endsWith('...')).toBe(true);
    expect(message.length).toBeLessThan(400);
  });

  it('rejects an invalid Transaction Service nonce', async () => {
    mockFetch(async (url) => {
      if (url.includes('tx-service')) {
        return json({ nonce: 'not-a-nonce' });
      }

      return json({ count: 0, next: null, results: [] });
    });

    await expect(getSafeNextNonce(env())).rejects.toThrow(
      'Safe Transaction Service returned an invalid Safe nonce.'
    );
  });
});

describe('queue result scope', () => {
  it('rejects pending transactions from another chain or Safe', async () => {
    mockFetch(async (url) => {
      if (url.includes('tx-service')) {
        return json({ nonce: '5' });
      }

      return json({
        count: 1,
        next: null,
        results: [{ nonce: '9', chainId: '137', safe: CHECKSUM_SAFE_ADDRESS }],
      });
    });

    await expect(getSafeNextNonce(env())).rejects.toThrow(
      'Safe Queue Service returned a transaction for a different Safe or chain.'
    );
  });
});

function env(): SafeProposalEnv {
  return {
    AUTOMATION_PROPOSER_PRIVATE_KEY: '0x' + '01'.repeat(32),
    ETHEREUM_RPC_URL: 'https://ethereum.example',
    SAFE_API_KEY: API_KEY,
    SAFE_ADDRESS,
    SAFE_CHAIN_ID: '1',
  };
}

function mockFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response
) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return handler(url, init);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
