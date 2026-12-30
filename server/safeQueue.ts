import { getAddress } from 'viem';
import type { SafeTransactionData } from '@safe-global/types-kit';
import { SafeServiceError, safeServiceRequest } from './safeHttp';

/**
 * Pending transactions, signatures, off-chain messages, and delegates moved
 * from the Safe Transaction Service to the Safe Queue Service. The old
 * Transaction Service endpoints stop on 19 January 2027. The bot calls the
 * Safe Queue Service HTTP API directly instead of through
 * `@safe-global/api-kit`.
 *
 * https://docs.safe.global/core-api/safe-queue-service-migration
 */
export const SAFE_QUEUE_API_URL = 'https://api.safe.global/queue/api/v1';

const QUEUE_PAGE_LIMIT = 100;
const MAX_QUEUE_PAGES = 10;
const DECIMAL_INTEGER = /^(0|[1-9][0-9]*)$/;
const SAFE_TX_HASH = /^0x[0-9a-fA-F]{64}$/;

export const SAFE_PROPOSAL_ORIGIN_NAME = 'DCL DAO Council';
export const SAFE_PROPOSAL_ORIGIN_URL = 'https://dao-council.pages.dev';

const SAFE_QUEUE_SERVICE = 'Safe Queue Service';

type QueueTransaction = {
  safeTxHash?: unknown;
  chainId?: unknown;
  safe?: unknown;
  nonce?: unknown;
  notes?: unknown;
};

type QueueTransactionPage = {
  next?: string | null;
  results?: QueueTransaction[];
};

export type StoredQueueTransaction = {
  safeTxHash: string;
  nonce: number;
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
      assertTransactionScope(transaction, checksumSafeAddress, chainId);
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

/**
 * Looks up a transaction proposed through the Queue Service by its hash.
 * Returns null when the Queue Service has no record of it.
 */
export async function getQueueTransaction({
  apiKey,
  safeAddress,
  chainId,
  safeTxHash,
}: {
  apiKey: string;
  safeAddress: string;
  chainId: number;
  safeTxHash: string;
}): Promise<StoredQueueTransaction | null> {
  if (!SAFE_TX_HASH.test(safeTxHash)) {
    throw new Error('Safe transaction hash is invalid.');
  }

  const checksumSafeAddress = getAddress(safeAddress);
  const transaction = await safeServiceRequest<QueueTransaction | undefined>({
    service: SAFE_QUEUE_SERVICE,
    url: `${SAFE_QUEUE_API_URL}/multisig-transactions/${safeTxHash}`,
    apiKey,
    allowNotFound: true,
  });

  if (!transaction) {
    return null;
  }

  assertTransactionScope(transaction, checksumSafeAddress, chainId);

  if (
    typeof transaction.safeTxHash !== 'string' ||
    transaction.safeTxHash.toLowerCase() !== safeTxHash.toLowerCase()
  ) {
    throw new Error(
      `Safe Queue Service returned ${String(transaction.safeTxHash)} for hash ${safeTxHash}.`
    );
  }

  return {
    safeTxHash: transaction.safeTxHash,
    nonce: storedNonce(transaction),
  };
}

/**
 * Finds a transaction proposed through the Queue Service whose notes match,
 * including transactions that were already executed. Returns null when none
 * matches.
 */
export async function findQueueTransactionByNotes({
  apiKey,
  safeAddress,
  chainId,
  notes,
}: {
  apiKey: string;
  safeAddress: string;
  chainId: number;
  notes: string;
}): Promise<StoredQueueTransaction | null> {
  const checksumSafeAddress = getAddress(safeAddress);
  let offset = 0;

  for (let page = 0; page < MAX_QUEUE_PAGES; page += 1) {
    const body = await safeServiceRequest<QueueTransactionPage>({
      service: SAFE_QUEUE_SERVICE,
      url: safeTransactionsUrl(checksumSafeAddress, chainId, offset),
      apiKey,
    });
    const results = requiredResults(body);

    for (const transaction of results) {
      assertTransactionScope(transaction, checksumSafeAddress, chainId);

      if (transaction.notes !== notes) {
        continue;
      }

      if (
        typeof transaction.safeTxHash !== 'string' ||
        !SAFE_TX_HASH.test(transaction.safeTxHash)
      ) {
        throw new Error('Safe Queue Service returned an invalid transaction hash.');
      }

      return {
        safeTxHash: transaction.safeTxHash,
        nonce: storedNonce(transaction),
      };
    }

    if (!body.next) {
      return null;
    }

    if (results.length === 0) {
      throw new Error(
        'Safe Queue Service returned an empty transaction page with a next link.'
      );
    }

    offset += results.length;
  }

  throw new Error(
    'Safe Queue Service transaction list is too large to check for an existing proposal.'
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
  let proposed: QueueTransaction;

  try {
    proposed = await safeServiceRequest<QueueTransaction>({
      service: SAFE_QUEUE_SERVICE,
      url: `${SAFE_QUEUE_API_URL}/multisig-transactions`,
      apiKey,
      method: 'POST',
      body,
    });
  } catch (error) {
    // 409 means this exact transaction is already stored, for example when an
    // earlier attempt was stored but its response was lost. Read it back.
    if (!(error instanceof SafeServiceError) || error.status !== 409) {
      throw error;
    }

    const existing = await getQueueTransaction({
      apiKey,
      safeAddress,
      chainId,
      safeTxHash,
    });

    if (!existing) {
      throw error;
    }

    proposed = existing;
  }

  const storedHash = proposed.safeTxHash;

  if (
    typeof storedHash !== 'string' ||
    storedHash.toLowerCase() !== safeTxHash.toLowerCase()
  ) {
    throw new Error(
      `Safe Queue Service stored ${String(storedHash)}, which does not match the signed hash ${safeTxHash}.`
    );
  }

  const stored = parseDecimalBigInt(proposed.nonce, 'Proposed transaction nonce');

  if (stored !== BigInt(body.nonce)) {
    throw new Error(
      `Safe Queue Service stored nonce ${stored.toString()}, which does not match the signed nonce ${body.nonce}.`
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

function safeTransactionsUrl(safeAddress: string, chainId: number, offset: number) {
  const url = new URL(`${SAFE_QUEUE_API_URL}/safes/${safeAddress}/multisig-transactions`);
  url.searchParams.set('chainId', String(chainId));
  url.searchParams.set('limit', String(QUEUE_PAGE_LIMIT));
  url.searchParams.set('offset', String(offset));
  return url.toString();
}

function requiredResults(page: QueueTransactionPage) {
  if (!page || !Array.isArray(page.results)) {
    throw new Error('Safe Queue Service returned an invalid pending queue page.');
  }

  return page.results;
}

function assertTransactionScope(
  transaction: QueueTransaction,
  safeAddress: string,
  chainId: number
) {
  const safe =
    typeof transaction.safe === 'string' && /^0x[0-9a-fA-F]{40}$/.test(transaction.safe)
      ? getAddress(transaction.safe)
      : null;
  const chain =
    typeof transaction.chainId === 'string' || typeof transaction.chainId === 'number'
      ? String(transaction.chainId)
      : null;

  if (safe !== safeAddress || chain !== String(chainId)) {
    throw new Error(
      'Safe Queue Service returned a transaction for a different Safe or chain.'
    );
  }
}

function storedNonce(transaction: QueueTransaction) {
  const nonce = parseDecimalBigInt(transaction.nonce, 'Stored transaction nonce');

  if (nonce > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('Safe nonce is too large to propose safely.');
  }

  return Number(nonce);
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
