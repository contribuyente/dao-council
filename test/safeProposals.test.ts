import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAddress } from 'viem';
import Safe from '@safe-global/protocol-kit';
import type { SafeTransactionData } from '@safe-global/types-kit';
import {
  getSafeNextNonce,
  proposeSafePaymentTransaction,
  type SafeProposalEnv,
} from '../server/safeProposals';
import {
  SAFE_PROPOSAL_ORIGIN_NAME,
  SAFE_PROPOSAL_ORIGIN_URL,
  SAFE_QUEUE_API_URL,
  buildMultisigProposalBody,
  nextSafeNonce,
} from '../server/safeQueue';

vi.mock('@safe-global/protocol-kit', () => ({
  default: {
    init: vi.fn(),
  },
}));

const SAFE_ADDRESS = '0x0000000000000000000000000000000000000001';
const CHECKSUM_SAFE_ADDRESS = getAddress(SAFE_ADDRESS);
const API_KEY = 'test-safe-api-key';
const SIGNATURE = `0x${'11'.repeat(65)}`;
const SAFE_TX_HASH = `0x${'ab'.repeat(32)}`;
const PROPOSER_KEY =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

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
  vi.unstubAllGlobals();
  vi.mocked(Safe.init).mockReset();
});

describe('next Safe nonce', () => {
  it('uses one past the highest pending nonce', () => {
    expect(nextSafeNonce([4n, 9n, 7n], 4n)).toBe(10n);
  });

  it('uses the current Safe nonce when nothing is pending', () => {
    expect(nextSafeNonce([], 6n)).toBe(6n);
  });

  it('does not go backwards when a queued nonce is already behind the Safe', () => {
    expect(nextSafeNonce([3n], 8n)).toBe(8n);
  });
});

describe('getSafeNextNonce', () => {
  it('reads the pending queue from the Queue Service and the current nonce from the Transaction Service', async () => {
    const fetchMock = mockFetch(async (url) => {
      const parsed = new URL(url);

      if (parsed.pathname === '/queue/api/v1/multisig-transactions/queue') {
        expect(parsed.searchParams.get('safes')).toBe(`${CHECKSUM_SAFE_ADDRESS}:1`);
        expect(parsed.searchParams.get('nonceOrder')).toBe('desc');
        expect(parsed.searchParams.get('limit')).toBe('100');
        expect(parsed.searchParams.get('executed')).toBeNull();
        expect(parsed.searchParams.get('nonce__gte')).toBeNull();
        expect(parsed.searchParams.get('ordering')).toBeNull();

        if (parsed.searchParams.get('offset') === '0') {
          return json({
            count: 2,
            next: 'next-page',
            results: [{ nonce: '5', chainId: '1', safe: CHECKSUM_SAFE_ADDRESS }],
          });
        }

        return json({
          count: 2,
          next: null,
          results: [{ nonce: '11', chainId: '1', safe: CHECKSUM_SAFE_ADDRESS }],
        });
      }

      expect(url).toBe(
        `https://api.safe.global/tx-service/eth/api/v1/safes/${CHECKSUM_SAFE_ADDRESS}/`
      );
      return json({ nonce: '5' });
    });

    await expect(getSafeNextNonce(env())).resolves.toBe(12);

    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls.filter((url) => url.includes('tx-service'))).toEqual([
      `https://api.safe.global/tx-service/eth/api/v1/safes/${CHECKSUM_SAFE_ADDRESS}/`,
    ]);
    expect(urls.filter((url) => url.includes('/queue/'))).toHaveLength(2);
    expect(urls.some((url) => url.includes('/delegates'))).toBe(false);
    expect(urls.some((url) => url.includes('/messages'))).toBe(false);
    expect(bearer(fetchMock.mock.calls[0][1])).toBe(`Bearer ${API_KEY}`);
  });

  it('uses the Transaction Service nonce when the queue is empty', async () => {
    mockFetch(async (url) => {
      if (url.includes('/queue/')) {
        return json({ count: 0, next: null, results: [] });
      }

      return json({ nonce: '15' });
    });

    await expect(getSafeNextNonce(env())).resolves.toBe(15);
  });

  it('stops when the pending queue is too large to scan', async () => {
    mockFetch(async (url) => {
      if (url.includes('tx-service')) {
        return json({ nonce: '1' });
      }

      return json({
        next: 'next-page',
        results: [
          { nonce: '1', chainId: '1', safe: CHECKSUM_SAFE_ADDRESS },
        ],
      });
    });

    await expect(getSafeNextNonce(env())).rejects.toThrow(
      'pending queue is too large'
    );
  });

  it('reports a Queue Service validation error', async () => {
    mockFetch(async (url) => {
      if (url.includes('/queue/')) {
        return json(
          {
            detail: [
              { loc: ['query', 'safes'], msg: 'Field required', type: 'missing' },
            ],
          },
          422
        );
      }

      return json({ nonce: '1' });
    });

    await expect(getSafeNextNonce(env())).rejects.toThrow(
      'Safe Queue Service request failed (422): query.safes: Field required'
    );
  });
});

describe('Safe Queue proposals', () => {
  it('rejects hexadecimal integers before sending them', () => {
    expect(() =>
      buildMultisigProposalBody({
        chainId: 1,
        safeAddress: SAFE_ADDRESS,
        safeTransactionData: {
          ...transactionData,
          value: '0x10',
        },
        signature: SIGNATURE,
        notes: 'dao-council:auto:test',
      })
    ).toThrow('value must be a decimal integer');
  });

  it('proposes a delegate signature to the Queue Service', async () => {
    vi.mocked(Safe.init).mockResolvedValue({
      createTransaction: vi.fn().mockResolvedValue({ data: transactionData }),
      getTransactionHash: vi.fn().mockResolvedValue(SAFE_TX_HASH),
      signHash: vi.fn().mockResolvedValue({ data: SIGNATURE }),
    } as unknown as Awaited<ReturnType<typeof Safe.init>>);
    const notes = 'dao-council:auto:curators:2026-11';
    const fetchMock = mockFetch(async (url, init) => {
      expect(url).toBe(`${SAFE_QUEUE_API_URL}/multisig-transactions`);
      expect(init?.method).toBe('POST');
      expect(bearer(init)).toBe(`Bearer ${API_KEY}`);

      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toEqual({
        chainId: 1,
        safe: CHECKSUM_SAFE_ADDRESS,
        to: transactionData.to,
        value: '0',
        data: '0x1234',
        operation: 0,
        safeTxGas: '0',
        baseGas: '0',
        gasPrice: '0',
        gasToken: transactionData.gasToken,
        refundReceiver: transactionData.refundReceiver,
        nonce: 8,
        signatures: [SIGNATURE],
        originName: SAFE_PROPOSAL_ORIGIN_NAME,
        originUrl: SAFE_PROPOSAL_ORIGIN_URL,
        notes,
      });
      expect(body).not.toHaveProperty('origin');
      expect(body).not.toHaveProperty('sender');
      expect(body).not.toHaveProperty('signature');
      expect(body).not.toHaveProperty('contractTransactionHash');

      return json({
        safeTxHash: SAFE_TX_HASH.toUpperCase(),
        nonce: '8',
      });
    });

    const proposal = await proposeSafePaymentTransaction({
      env: env(),
      payments: [
        {
          name: 'Curator',
          address: '0x0000000000000000000000000000000000000002',
          amountMana: 1,
        },
      ],
      nonce: 8,
      origin: notes,
    });

    expect(proposal.safeTxHash).toBe(SAFE_TX_HASH.toUpperCase());
    expect(proposal.nonce).toBe(8);
    expect(proposal.origin).toBe(notes);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).not.toContain('tx-service');
  });

  it('rejects a stored hash that does not match the signed hash', async () => {
    vi.mocked(Safe.init).mockResolvedValue({
      createTransaction: vi.fn().mockResolvedValue({ data: transactionData }),
      getTransactionHash: vi.fn().mockResolvedValue(SAFE_TX_HASH),
      signHash: vi.fn().mockResolvedValue({ data: SIGNATURE }),
    } as unknown as Awaited<ReturnType<typeof Safe.init>>);
    mockFetch(async () =>
      json({
        safeTxHash: `0x${'ff'.repeat(32)}`,
        nonce: '8',
      })
    );

    await expect(
      proposeSafePaymentTransaction({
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
      })
    ).rejects.toThrow('does not match the signed hash');
  });

  it('reports a string Queue Service error', async () => {
    vi.mocked(Safe.init).mockResolvedValue({
      createTransaction: vi.fn().mockResolvedValue({ data: transactionData }),
      getTransactionHash: vi.fn().mockResolvedValue(SAFE_TX_HASH),
      signHash: vi.fn().mockResolvedValue({ data: SIGNATURE }),
    } as unknown as Awaited<ReturnType<typeof Safe.init>>);
    mockFetch(async () => json({ detail: 'Invalid signature' }, 422));

    await expect(
      proposeSafePaymentTransaction({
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
      })
    ).rejects.toThrow(
      'Safe Queue Service request failed (422): Invalid signature'
    );
  });
});

function env(): SafeProposalEnv {
  return {
    AUTOMATION_PROPOSER_PRIVATE_KEY: PROPOSER_KEY,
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

function bearer(init: RequestInit | undefined) {
  return new Headers(init?.headers).get('authorization');
}
