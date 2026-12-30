import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hashMessage,
  hashTypedData,
  recoverAddress,
  type Address,
  type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { proposeSafePaymentTransaction } from '../server/safeProposals';
import { SAFE_QUEUE_API_URL } from '../server/safeQueue';

// Real Protocol Kit signing against the Ops Safe on Ethereum. Reads go to
// public endpoints; the proposal POST is intercepted and never sent.
const SAFE_ADDRESS = '0x184e4D9A26Add0aF1eAfC145550E890a421f16d7';
const RPC_URL = 'https://ethereum-rpc.publicnode.com';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

type ProposalBody = {
  chainId: number;
  safe: Address;
  to: Address | null;
  value: string;
  data: Hex | null;
  operation: number;
  safeTxGas: string;
  baseGas: string;
  gasPrice: string;
  gasToken: Address | null;
  refundReceiver: Address | null;
  nonce: number;
  signatures: Hex[];
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('real Safe proposal signing', () => {
  it('signs a single payment and a payment batch with the proposer key', async () => {
    const realFetch = globalThis.fetch;
    const privateKey = generatePrivateKey();
    const proposer = privateKeyToAccount(privateKey).address;
    const posted: ProposalBody[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;

        if (url === SAFE_QUEUE_API_URL + '/multisig-transactions') {
          expect(init?.method).toBe('POST');
          posted.push(JSON.parse(String(init?.body)) as ProposalBody);
          return Response.json({ detail: 'intercepted' }, { status: 422 });
        }

        if (url.startsWith('https://api.safe.global/')) {
          if (init?.method && init.method !== 'GET') {
            throw new Error('Unexpected Safe write.');
          }

          return realFetch(url, init);
        }

        if (url.startsWith(RPC_URL)) {
          if (/eth_send/i.test(String(init?.body ?? ''))) {
            throw new Error('Unexpected RPC write.');
          }

          return realFetch(url, init);
        }

        throw new Error('Unexpected fetch: ' + url);
      })
    );

    const env = {
      AUTOMATION_PROPOSER_PRIVATE_KEY: privateKey,
      ETHEREUM_RPC_URL: RPC_URL,
      SAFE_API_KEY: 'unused-in-test',
      SAFE_ADDRESS,
      SAFE_CHAIN_ID: '1',
    };

    for (const count of [1, 3]) {
      const payments = Array.from({ length: count }, (_, index) => ({
        name: 'Payment ' + index,
        address: '0x000000000000000000000000000000000000000' + (index + 2),
        amountMana: index + 1,
      }));

      await expect(
        proposeSafePaymentTransaction({
          env,
          payments,
          nonce: 19 + count,
          origin: 'dao-council:auto:test',
        })
      ).rejects.toThrow('Safe Queue Service request failed (422): intercepted');
    }

    expect(posted).toHaveLength(2);
    expect(posted[0].operation).toBe(0);
    expect(posted[1].operation).toBe(1);

    for (const body of posted) {
      expect(body.safe).toBe(SAFE_ADDRESS);
      expect(body.signatures).toHaveLength(1);
      await expect(recoverSigner(body)).resolves.toBe(proposer);
    }
  }, 30_000);
});

async function recoverSigner(body: ProposalBody) {
  const safeTxHash = hashTypedData({
    domain: { chainId: BigInt(body.chainId), verifyingContract: body.safe },
    types: {
      SafeTx: [
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'data', type: 'bytes' },
        { name: 'operation', type: 'uint8' },
        { name: 'safeTxGas', type: 'uint256' },
        { name: 'baseGas', type: 'uint256' },
        { name: 'gasPrice', type: 'uint256' },
        { name: 'gasToken', type: 'address' },
        { name: 'refundReceiver', type: 'address' },
        { name: 'nonce', type: 'uint256' },
      ],
    },
    primaryType: 'SafeTx',
    message: {
      to: body.to ?? ZERO_ADDRESS,
      value: BigInt(body.value),
      data: body.data ?? '0x',
      operation: body.operation,
      safeTxGas: BigInt(body.safeTxGas),
      baseGas: BigInt(body.baseGas),
      gasPrice: BigInt(body.gasPrice),
      gasToken: body.gasToken ?? ZERO_ADDRESS,
      refundReceiver: body.refundReceiver ?? ZERO_ADDRESS,
      nonce: BigInt(body.nonce),
    },
  });
  const signature = body.signatures[0];
  const v = parseInt(signature.slice(-2), 16);

  // Protocol Kit signHash produces an eth_sign signature, whose v is 31 or 32.
  if (v === 31 || v === 32) {
    const normalized = (signature.slice(0, -2) +
      (v - 4).toString(16).padStart(2, '0')) as Hex;
    return recoverAddress({
      hash: hashMessage({ raw: safeTxHash }),
      signature: normalized,
    });
  }

  return recoverAddress({ hash: safeTxHash, signature });
}
