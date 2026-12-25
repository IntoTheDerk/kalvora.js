import { Decimal } from 'decimal.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchTokenFeeInfoUncached } from '../../../api/handler/token-info/service.js';
import { ExchangeRateService } from '../exchange-rate-service.js';
import { UniversalFeeCalculator } from '../universal-fee-calculator.js';

vi.mock('../../../api/handler/token-info/service.js', () => ({
  fetchTokenFeeInfoUncached: vi.fn()
}));

const mockedGetTokenFeeInfo = vi.mocked(fetchTokenFeeInfoUncached);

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
    } as Awaited<ReturnType<typeof fetchTokenFeeInfoUncached>>);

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
      } as Awaited<ReturnType<typeof fetchTokenFeeInfoUncached>>)
      .mockResolvedValueOnce({
        tokens: [{ contractId: '$TOK+0000', rate: '5000000000000000000' }]
      } as Awaited<ReturnType<typeof fetchTokenFeeInfoUncached>>);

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
    } as Awaited<ReturnType<typeof fetchTokenFeeInfoUncached>>);
    await expect(UniversalFeeCalculator.getExchangeRate('$MISSING+0000')).rejects.toThrow(
      'No exchange rate returned for contract $MISSING+0000'
    );

    mockedGetTokenFeeInfo.mockResolvedValueOnce({
      tokens: [{ contractId: '$ZERO+0000', rate: '0' }]
    } as Awaited<ReturnType<typeof fetchTokenFeeInfoUncached>>);
    await expect(UniversalFeeCalculator.getExchangeRate('$ZERO+0000')).rejects.toThrow(
      'Exchange rate must be positive for contract $ZERO+0000'
    );

    mockedGetTokenFeeInfo.mockResolvedValueOnce({
      tokens: [{ contractId: '$BAD+0000', rate: 'not-a-number' }]
    } as Awaited<ReturnType<typeof fetchTokenFeeInfoUncached>>);
    await expect(UniversalFeeCalculator.getExchangeRate('$BAD+0000')).rejects.toThrow(
      'Invalid exchange rate "not-a-number" returned for contract $BAD+0000'
    );

    mockedGetTokenFeeInfo.mockResolvedValueOnce({
      tokens: [{ contractId: '$EMPTY+0000', rate: '' }]
    } as Awaited<ReturnType<typeof fetchTokenFeeInfoUncached>>);
    await expect(UniversalFeeCalculator.getExchangeRate('$EMPTY+0000')).rejects.toThrow(
      'No exchange rate returned for contract $EMPTY+0000'
    );

    mockedGetTokenFeeInfo.mockResolvedValueOnce({
      tokens: [{ contractId: '$ZEROS+0000', rate: '0000' }]
    } as Awaited<ReturnType<typeof fetchTokenFeeInfoUncached>>);
    await expect(UniversalFeeCalculator.getExchangeRate('$ZEROS+0000')).rejects.toThrow(
      'Exchange rate must be positive for contract $ZEROS+0000'
    );
  });

  it('rejects fractional, exponent, signed, and whitespace exchange rate strings', async () => {
    const invalidRates = [
      '1.5',
      '1000000000000000000.0',
      '1e18',
      '1E18',
      '+1000000000000000000',
      '-1000000000000000000',
      ' 1000000000000000000',
      '1000000000000000000 ',
      '1000000000000000000\n',
      '\t1000000000000000000',
      '   '
    ];

    for (const invalidRate of invalidRates) {
      mockedGetTokenFeeInfo.mockResolvedValueOnce({
        tokens: [{ contractId: '$INVALID+0000', rate: invalidRate }]
      } as Awaited<ReturnType<typeof fetchTokenFeeInfoUncached>>);

      await expect(ExchangeRateService.getExchangeRate('$INVALID+0000')).rejects.toThrow(
        `Invalid exchange rate "${invalidRate}" returned for contract $INVALID+0000`
      );
    }

    expect(ExchangeRateService.getCachedExchangeRates(['$INVALID+0000']).size).toBe(0);
  });

  it('preserves full precision when scaling unsigned integers with more than 20 significant digits', async () => {
    const rawRate = '1234567890123456789012345678901234567891'; // 40 significant digits
    const expected = '1234567890123456789012.345678901234567891';

    mockedGetTokenFeeInfo.mockResolvedValueOnce({
      tokens: [{ contractId: '$HIGHPREC+0000', rate: rawRate }]
    } as Awaited<ReturnType<typeof fetchTokenFeeInfoUncached>>);

    const rate = await ExchangeRateService.getExchangeRate('$HIGHPREC+0000');

    expect(rate.toFixed()).toBe(expected);
    expect(rate.equals(new Decimal(expected))).toBe(true);
  });

  it('scales sub-dollar and exact integer unsigned rates accurately without rounding', async () => {
    mockedGetTokenFeeInfo
      .mockResolvedValueOnce({
        tokens: [{ contractId: '$TINY+0000', rate: '1' }]
      } as Awaited<ReturnType<typeof fetchTokenFeeInfoUncached>>)
      .mockResolvedValueOnce({
        tokens: [{ contractId: '$INT+0000', rate: '120000000000000000000' }]
      } as Awaited<ReturnType<typeof fetchTokenFeeInfoUncached>>)
      .mockResolvedValueOnce({
        tokens: [{ contractId: '$LEADZERO+0000', rate: '002500000000000000000' }]
      } as Awaited<ReturnType<typeof fetchTokenFeeInfoUncached>>);

    const tiny = await ExchangeRateService.getExchangeRate('$TINY+0000');
    const whole = await ExchangeRateService.getExchangeRate('$INT+0000');
    const leadZero = await ExchangeRateService.getExchangeRate('$LEADZERO+0000');

    expect(tiny.toFixed()).toBe('0.000000000000000001');
    expect(whole.toFixed()).toBe('120');
    expect(leadZero.toFixed()).toBe('2.5');
  });

  it('bypasses cache for objects with own undefined properties or inherited properties', async () => {
    mockedGetTokenFeeInfo
      .mockResolvedValueOnce({
        tokens: [{ contractId: '$OPT+0000', rate: '4000000000000000000' }]
      } as Awaited<ReturnType<typeof fetchTokenFeeInfoUncached>>)
      .mockResolvedValueOnce({
        tokens: [{ contractId: '$OPT+0000', rate: '5000000000000000000' }]
      } as Awaited<ReturnType<typeof fetchTokenFeeInfoUncached>>)
      .mockResolvedValueOnce({
        tokens: [{ contractId: '$OPT+0000', rate: '6000000000000000000' }]
      } as Awaited<ReturnType<typeof fetchTokenFeeInfoUncached>>);

    const ownUndefined = { foo: undefined } as Parameters<typeof ExchangeRateService.getExchangeRate>[1];
    const inherited = Object.create({ host: 'inherited.validator.local' }) as Parameters<typeof ExchangeRateService.getExchangeRate>[1];

    const r1 = await ExchangeRateService.getExchangeRate('$OPT+0000', ownUndefined);
    const r2 = await ExchangeRateService.getExchangeRate('$OPT+0000', inherited);
    const r3 = await ExchangeRateService.getExchangeRate('$OPT+0000');

    expect(r1.toFixed()).toBe('4');
    expect(r2.toFixed()).toBe('5');
    expect(r3.toFixed()).toBe('6');
    expect(mockedGetTokenFeeInfo).toHaveBeenCalledTimes(3);
  });

  it('rethrows validator errors instead of falling back to hardcoded 1.0', async () => {
    mockedGetTokenFeeInfo.mockRejectedValueOnce(new Error('validator unavailable'));

    await expect(UniversalFeeCalculator.getExchangeRate('$ERR+0000')).rejects.toThrow(
      'validator unavailable'
    );
  });
});
