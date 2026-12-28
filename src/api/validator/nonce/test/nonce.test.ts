import { create } from '@bufbuild/protobuf';
import Decimal from 'decimal.js';
import { describe, expect, it, vi } from 'vitest';

import { NonceResponseSchema } from '../../../../../proto/generated/kal_api_pb.js';
import type { ValidatorAPIClient } from '../../../../grpc/api/validator-api-client.js';
import { getNonce, getNonces } from '../service.js';

function mockClient() {
  const lookup = vi.fn<ValidatorAPIClient['getNonce']>();
  const createClient = vi.fn((): ValidatorAPIClient => ({
    getNonce: lookup,
    getTokenFeeInfo: vi.fn(),
    getBalance: vi.fn(),
    getBaseFee: vi.fn(),
    getSigningWallet: vi.fn(),
    proposalDetail: vi.fn()
  }));
  return { createClient, lookup };
}

describe('Validator Nonce Service', () => {
  it('returns the next nonce as a Decimal', async () => {
    const { createClient, lookup } = mockClient();
    lookup.mockResolvedValue(create(NonceResponseSchema, { nonce: 100n }));

    const result = await getNonce('test-address', {}, createClient);
    expect(lookup).toHaveBeenCalledWith('test-address');
    expect(Decimal.isDecimal(result)).toBe(true);
    expect(result.toString()).toBe('101');
  });

  it('forwards the configured endpoint and uses one when the nonce is zero', async () => {
    const { createClient, lookup } = mockClient();
    lookup.mockResolvedValue(create(NonceResponseSchema));
    const options = { host: 'validator.invalid', port: 9999 };

    const result = await getNonce('test-address', options, createClient);
    expect(createClient).toHaveBeenCalledWith(options);
    expect(Decimal.isDecimal(result)).toBe(true);
    expect(result.toString()).toBe('1');
  });

  it.each([null, undefined, ''])('rejects %j before creating a client', async address => {
    const { createClient } = mockClient();
    await expect(getNonce(address as string, {}, createClient)).rejects.toThrow(
      'Address must be a non-empty string'
    );
    expect(createClient).not.toHaveBeenCalled();
  });

  it('reports an invalid address rejected by the client', async () => {
    const { createClient, lookup } = mockClient();
    lookup.mockRejectedValue(new Error('Invalid address format'));
    await expect(getNonce('invalid-address', {}, createClient)).rejects.toThrow(
      /^Failed to get nonce from validator: Invalid address format$/
    );
  });

  it('rejects an empty address list', async () => {
    await expect(getNonces([])).rejects.toThrow('Addresses must be a non-empty array');
  });

  it('rejects a non-array input', async () => {
    // @ts-expect-error Exercise the public JavaScript boundary.
    await expect(getNonces('not-an-array')).rejects.toThrow('Addresses must be a non-empty array');
  });

  it.each([
    { message: 'Network error', options: {} },
    { message: 'Request timeout', options: { timeout: 1 } }
  ])('includes the client error message for $message', async ({ message, options }) => {
    const { createClient, lookup } = mockClient();
    lookup.mockRejectedValue(new Error(message));

    await expect(getNonce('test-address', options, createClient)).rejects.toThrow(
      new Error(`Failed to get nonce from validator: ${message}`)
    );
    expect(createClient).toHaveBeenCalledWith(options);
    expect(lookup).toHaveBeenCalledWith('test-address');
  });
});
