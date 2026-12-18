import { getAddress } from 'viem';
import { safeServiceRequest } from './safeHttp';

/**
 * Executed transaction history, balances, and Safe information stay on the
 * Safe Transaction Service. Pending transactions, signatures, off-chain
 * messages, and delegates are served by the Safe Queue Service.
 */
const ETHEREUM_TRANSACTION_SERVICE_URL =
  'https://api.safe.global/tx-service/eth/api';

type SafeInfoResponse = {
  nonce?: unknown;
};

export async function getSafeCurrentNonce({
  apiKey,
  safeAddress,
}: {
  apiKey: string;
  safeAddress: string;
}) {
  const safeInfo = await safeServiceRequest<SafeInfoResponse>({
    service: 'Safe Transaction Service',
    url: `${ETHEREUM_TRANSACTION_SERVICE_URL}/v1/safes/${getAddress(safeAddress)}/`,
    apiKey,
  });

  return parseNonce(safeInfo.nonce);
}

function parseNonce(value: unknown) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }

  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) {
    return BigInt(value);
  }

  throw new Error('Safe Transaction Service returned an invalid Safe nonce.');
}
