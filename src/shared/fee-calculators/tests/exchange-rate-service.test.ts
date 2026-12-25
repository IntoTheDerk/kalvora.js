import { Decimal } from 'decimal.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getTokenFeeInfo } from '../../../api/handler/token-info/service.js';
import { ExchangeRateService } from '../exchange-rate-service.js';
import { UniversalFeeCalculator } from '../universal-fee-calculator.js';

vi.mock('../../../api/handler/token-info/service.js', () => ({
  getTokenFeeInfo: vi.fn()
}));

const mockedGetTokenFeeInfo = vi.mocked(getTokenFeeInfo);

describe('ExchangeRateService / UniversalFeeCalculator.getExchangeRate', () => {
  beforeEach(() => {
    ExchangeRateService.clearCache();
    mockedGetTokenFeeInfo.mockReset();
  });

  it('fetches and scales the validator rate from 1e18 and caches default lookups', async () => {
    mockedGetTokenFeeInfo.mockResolvedValue({
      tokens: [
        {
          contractId: '$TEST+0000',
          rate: '2500000000000000000',
          denomination: '1000000000',
          authorized: true
        }
      ]
    } as Awaited<ReturnType<typeof getTokenFeeInfo>>);

    const first = await UniversalFeeCalculator.getExchangeRate('$TEST+0000');
    const second = await ExchangeRateService.getExchangeRate('$TEST+0000');

    expect(first.equals(new Decimal('2.5'))).toBe(true);
    expect(second.equals(new Decimal('2.5'))).toBe(true);
    expect(mockedGetTokenFeeInfo).toHaveBeenCalledTimes(1);
    expect(mockedGetTokenFeeInfo).toHaveBeenCalledWith(
      {
        contractIds: ['$TEST+0000'],
        includeRates: true,
        includeContractFees: false
      },
      {}
    );
  });

  it('passes custom GRPCConfig options and bypasses the default cache', async () => {
    mockedGetTokenFeeInfo
      .mockResolvedValueOnce({
        tokens: [{ contractId: '$TOK+0000', rate: '4000000000000000000' }]
      } as Awaited<ReturnType<typeof getTokenFeeInfo>>)
      .mockResolvedValueOnce({
        tokens: [{ contractId: '$TOK+0000', rate: '5000000000000000000' }]
      } as Awaited<ReturnType<typeof getTokenFeeInfo>>);

    const opts = { host: 'custom.validator.local' };
    const rate1 = await UniversalFeeCalculator.getExchangeRate('$TOK+0000', opts);
    const rate2 = await UniversalFeeCalculator.getExchangeRate('$TOK+0000', opts);

    expect(rate1.equals(new Decimal('4'))).toBe(true);
    expect(rate2.equals(new Decimal('5'))).toBe(true);
    expect(mockedGetTokenFeeInfo).toHaveBeenCalledTimes(2);
    expect(mockedGetTokenFeeInfo).toHaveBeenNthCalledWith(
      1,
      { contractIds: ['$TOK+0000'], includeRates: true, includeContractFees: false },
      opts
    );
    expect(ExchangeRateService.getCachedExchangeRates(['$TOK+0000']).size).toBe(0);
  });

  it('throws when the validator returns no matching token or zero/invalid rate instead of returning 1.0', async () => {
    mockedGetTokenFeeInfo.mockResolvedValueOnce({
      tokens: []
    } as Awaited<ReturnType<typeof getTokenFeeInfo>>);
    await expect(UniversalFeeCalculator.getExchangeRate('$MISSING+0000')).rejects.toThrow(
      'No exchange rate returned for contract $MISSING+0000'
    );

    mockedGetTokenFeeInfo.mockResolvedValueOnce({
      tokens: [{ contractId: '$ZERO+0000', rate: '0' }]
    } as Awaited<ReturnType<typeof getTokenFeeInfo>>);
    await expect(UniversalFeeCalculator.getExchangeRate('$ZERO+0000')).rejects.toThrow(
      'Exchange rate must be positive for contract $ZERO+0000'
    );

    mockedGetTokenFeeInfo.mockResolvedValueOnce({
      tokens: [{ contractId: '$BAD+0000', rate: 'not-a-number' }]
    } as Awaited<ReturnType<typeof getTokenFeeInfo>>);
    await expect(UniversalFeeCalculator.getExchangeRate('$BAD+0000')).rejects.toThrow(
      'Invalid exchange rate "not-a-number" returned for contract $BAD+0000'
    );
  });

  it('rethrows validator errors instead of falling back to hardcoded 1.0', async () => {
    mockedGetTokenFeeInfo.mockRejectedValueOnce(new Error('validator unavailable'));

    await expect(UniversalFeeCalculator.getExchangeRate('$ERR+0000')).rejects.toThrow(
      'validator unavailable'
    );
  });
});
