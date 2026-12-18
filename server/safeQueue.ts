import { getAddress } from 'viem';
import type { SafeTransactionData } from '@safe-global/types-kit';
import { safeServiceRequest } from './safeHttp';

/**
 * Published `@safe-global/api-kit` through 5.0.4 still reads and writes the
 * pending queue on the Safe Transaction Service. Those endpoints stop on
 * 19 January 2027. safe-core-sdk main has an `apiKit.queue` client, but that
 * client is not in the published package, so pending transactions are sent
 * to the Safe Queue Service HTTP API directly.
 *
 * https://docs.safe.global/core-api/safe-queue-service-migration
 */
export const SAFE_QUEUE_API_URL = 'https://api.safe.global/queue/api/v1';

const QUEUE_PAGE_LIMIT = 100;
const MAX_QUEUE_PAGES = 10;
const DECIMAL_INTEGER = /^(0|[1-9][0-9]*)$/;

export const SAFE_PROPOSAL_ORIGIN_NAME = 'DCL DAO Council';
export const SAFE_PROPOSAL_ORIGIN_URL = 'https://dao-council.pages.dev';

const SAFE_QUEUE_SERVICE = 'Safe Queue Service';

type QueueTransactionPage = {
  next?: string | null;
  results?: Array<{ nonce?: unknown }>;
};

type ProposedQueueTransaction = {
  safeTxHash?: unknown;
  nonce?: unknown;
};

export function nextSafeNonce(
  pendingNonces: readonly bigint[],
  safeNonce: bigint
) {
  const highestPending = pendingNonces.reduce<bigint | null>(
    (highest, nonce) => (highest === null || nonce > highest ? nonce : highest),
    null
  );

  if (highestPending === null) {
    return safeNonce;
  }

  const afterPending = highestPending + 1n;
  return afterPending > safeNonce ? afterPending : safeNonce;
}

export async function listPendingNonces({
  apiKey,
  safeAddress,
  chainId,
}: {
  apiKey: string;
  safeAddress: string;
  chainId: number;
}) {
  const checksumSafeAddress = getAddress(safeAddress);
  const nonces: bigint[] = [];
  let offset = 0;

  for (let page = 0; page < MAX_QUEUE_PAGES; page += 1) {
    const body = await safeServiceRequest<QueueTransactionPage>({
      service: SAFE_QUEUE_SERVICE,
      url: pendingQueueUrl(checksumSafeAddress, chainId, offset),
      apiKey,
    });
    const results = requiredResults(body);

    for (const transaction of results) {
      nonces.push(parseDecimalBigInt(transaction.nonce, 'Queued transaction nonce'));
    }

    if (!body.next) {
      return nonces;
    }

    if (results.length === 0) {
      throw new Error(
        'Safe Queue Service returned an empty pending page with a next link.'
      );
    }

    offset += results.length;
  }

  throw new Error(
    'Safe Queue Service pending queue is too large to choose a nonce safely.'
  );
}

export function buildMultisigProposalBody({
  chainId,
  safeAddress,
  safeTransactionData,
  signature,
  notes,
}: {
  chainId: number;
  safeAddress: string;
  safeTransactionData: SafeTransactionData;
  signature: string;
  notes: string;
}) {
  if (notes.length > 200) {
    throw new Error('Safe proposal notes must be 200 characters or fewer.');
  }

  if (!/^0x[0-9a-fA-F]+$/.test(signature)) {
    throw new Error('Safe transaction signature is invalid.');
  }

  return {
    chainId,
    safe: getAddress(safeAddress),
    to: safeTransactionData.to,
    value: decimalInteger(safeTransactionData.value, 'value'),
    data: safeTransactionData.data,
    operation: integerField(safeTransactionData.operation, 'operation'),
    safeTxGas: decimalInteger(safeTransactionData.safeTxGas, 'safeTxGas'),
    baseGas: decimalInteger(safeTransactionData.baseGas, 'baseGas'),
    gasPrice: decimalInteger(safeTransactionData.gasPrice, 'gasPrice'),
    gasToken: safeTransactionData.gasToken,
    refundReceiver: safeTransactionData.refundReceiver,
    nonce: integerField(safeTransactionData.nonce, 'nonce'),
    signatures: [signature],
    originName: SAFE_PROPOSAL_ORIGIN_NAME,
    originUrl: SAFE_PROPOSAL_ORIGIN_URL,
    notes,
  };
}

export async function proposeMultisigTransaction({
  apiKey,
  chainId,
  safeAddress,
  safeTransactionData,
  safeTxHash,
  signature,
  notes,
}: {
  apiKey: string;
  chainId: number;
  safeAddress: string;
  safeTransactionData: SafeTransactionData;
  safeTxHash: string;
  signature: string;
  notes: string;
}) {
  const body = buildMultisigProposalBody({
    chainId,
    safeAddress,
    safeTransactionData,
    signature,
    notes,
  });
  const proposed = await safeServiceRequest<ProposedQueueTransaction>({
    service: SAFE_QUEUE_SERVICE,
    url: `${SAFE_QUEUE_API_URL}/multisig-transactions`,
    apiKey,
    method: 'POST',
    body,
  });
  const storedHash = proposed.safeTxHash;

  if (
    typeof storedHash !== 'string' ||
    storedHash.toLowerCase() !== safeTxHash.toLowerCase()
  ) {
    throw new Error(
      `Safe Queue Service stored ${String(storedHash)}, which does not match the signed hash ${safeTxHash}.`
    );
  }

  const storedNonce = parseDecimalBigInt(proposed.nonce, 'Proposed transaction nonce');

  if (storedNonce !== BigInt(body.nonce)) {
    throw new Error(
      `Safe Queue Service stored nonce ${storedNonce.toString()}, which does not match the signed nonce ${body.nonce}.`
    );
  }

  return {
    safeTxHash: storedHash,
    nonce: body.nonce,
  };
}

function pendingQueueUrl(safeAddress: string, chainId: number, offset: number) {
  const url = new URL(`${SAFE_QUEUE_API_URL}/multisig-transactions/queue`);
  url.searchParams.append('safes', `${safeAddress}:${chainId}`);
  url.searchParams.set('nonceOrder', 'desc');
  url.searchParams.set('limit', String(QUEUE_PAGE_LIMIT));
  url.searchParams.set('offset', String(offset));
  return url.toString();
}

function requiredResults(page: QueueTransactionPage) {
  if (!Array.isArray(page.results)) {
    throw new Error('Safe Queue Service returned an invalid pending queue page.');
  }

  return page.results;
}

function decimalInteger(value: string, field: string) {
  if (!DECIMAL_INTEGER.test(value)) {
    throw new Error(
      `${field} must be a decimal integer for the Safe Queue Service.`
    );
  }

  return value;
}

function integerField(value: number, field: string) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative integer.`);
  }

  return value;
}

function parseDecimalBigInt(value: unknown, label: string) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${label} is invalid.`);
    }

    return BigInt(value);
  }

  if (typeof value !== 'string' || !DECIMAL_INTEGER.test(value)) {
    throw new Error(`${label} is invalid.`);
  }

  return BigInt(value);
}
