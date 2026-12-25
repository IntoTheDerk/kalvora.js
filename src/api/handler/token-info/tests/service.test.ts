import { create } from '@bufbuild/protobuf';
import type { Transport } from '@connectrpc/connect';
import { createGrpcWebTransport } from '@connectrpc/connect-web';
import { Decimal } from 'decimal.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TokenFeeInfoResponseSchema } from '../../../../../proto/generated/kal_api_pb.js';
import { ExchangeRateService } from '../../../../shared/fee-calculators/exchange-rate-service.js';
import type { GRPCConfig } from '../../../../types/index.js';
import { tokenInfoHandler } from '../service.js';

vi.unmock('@connectrpc/connect');
vi.mock('@connectrpc/connect-web', () => ({
  createGrpcWebTransport: vi.fn()
}));

const mockedCreateGrpcWebTransport = vi.mocked(createGrpcWebTransport);

const CONTRACT_ID = '$TOK+0000';
const RATE_4 = '4000000000000000000';
const RATE_5 = '5000000000000000000';
const RATE_6 = '6000000000000000000';

function makeRateResponse(contractId: string, rate: string) {
  return create(TokenFeeInfoResponseSchema, {
    tokens: [
      {
        contractId,
        rate,
        denomination: '1000000000',
        authorized: true
      }
    ]
  });
}

function makeStubTransport(
  impl: (baseUrl: string) => Promise<ReturnType<typeof makeRateResponse>> | ReturnType<typeof makeRateResponse>,
  baseUrl: string
): Transport {
  return {
    unary: async (method) => ({
      service: method.parent,
      method,
      stream: false,
      header: new Headers(),
      trailer: new Headers(),
      message: await impl(baseUrl)
    }),
    stream: async () => {
      throw new Error('stream not implemented in test stub');
    }
  };
}

describe('TokenInfoHandler and ExchangeRateService cache isolation (real handler, mocked transport)', () => {
  const callsByBaseUrl = new Map<string, number>();
  let responders = new Map<string, () => Promise<ReturnType<typeof makeRateResponse>>>();

  beforeEach(() => {
    tokenInfoHandler.clearCache();
    ExchangeRateService.clearCache();
    callsByBaseUrl.clear();
    responders = new Map();

    mockedCreateGrpcWebTransport.mockReset();
    mockedCreateGrpcWebTransport.mockImplementation((opts) => {
      const baseUrl = opts.baseUrl;
      return makeStubTransport(async (url) => {
        callsByBaseUrl.set(url, (callsByBaseUrl.get(url) ?? 0) + 1);
        const responder = responders.get(url);
        if (!responder) {
          throw new Error(`Unexpected transport call to ${url}`);
        }
        return responder();
      }, baseUrl);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('isolates custom -> default lookups across both cache layers', async () => {
    const defaultUrl = 'https://kal-proto.visiondynamics.ch';
    const customUrl = 'https://custom.validator.local';

    responders.set(customUrl, async () => makeRateResponse(CONTRACT_ID, RATE_4));
    responders.set(defaultUrl, async () => makeRateResponse(CONTRACT_ID, RATE_5));

    const customRate = await ExchangeRateService.getExchangeRate(CONTRACT_ID, {
      host: 'custom.validator.local'
    });
    const defaultRate = await ExchangeRateService.getExchangeRate(CONTRACT_ID);
    const cachedDefaultRate = await ExchangeRateService.getExchangeRate(CONTRACT_ID);

    expect(customRate.equals(new Decimal('4'))).toBe(true);
    expect(defaultRate.equals(new Decimal('5'))).toBe(true);
    expect(cachedDefaultRate.equals(new Decimal('5'))).toBe(true);
    expect(callsByBaseUrl.get(customUrl)).toBe(1);
    expect(callsByBaseUrl.get(defaultUrl)).toBe(1);
  });

  it('isolates default -> custom lookups across both cache layers', async () => {
    const defaultUrl = 'https://kal-proto.visiondynamics.ch';
    const customUrl = 'https://custom.validator.local';

    responders.set(defaultUrl, async () => makeRateResponse(CONTRACT_ID, RATE_5));
    responders.set(customUrl, async () => makeRateResponse(CONTRACT_ID, RATE_4));

    const defaultRate = await ExchangeRateService.getExchangeRate(CONTRACT_ID);
    const customRate = await ExchangeRateService.getExchangeRate(CONTRACT_ID, {
      host: 'custom.validator.local'
    });
    const defaultRateAgain = await ExchangeRateService.getExchangeRate(CONTRACT_ID);

    expect(defaultRate.equals(new Decimal('5'))).toBe(true);
    expect(customRate.equals(new Decimal('4'))).toBe(true);
    expect(defaultRateAgain.equals(new Decimal('5'))).toBe(true);
    expect(callsByBaseUrl.get(defaultUrl)).toBe(1);
    expect(callsByBaseUrl.get(customUrl)).toBe(1);
  });

  it('isolates customA -> customB lookups including distinct custom transports', async () => {
    const customAUrl = 'https://validator-a.local';
    const customBUrl = 'https://validator-b.local';

    responders.set(customAUrl, async () => makeRateResponse(CONTRACT_ID, RATE_4));
    responders.set(customBUrl, async () => makeRateResponse(CONTRACT_ID, RATE_6));

    const params = {
      contractIds: [CONTRACT_ID],
      includeRates: true,
      includeContractFees: false
    };

    const resA = await tokenInfoHandler.getTokenFeeInfo(params, { host: 'validator-a.local' });
    const resB = await tokenInfoHandler.getTokenFeeInfo(params, { host: 'validator-b.local' });

    expect(resA.tokens[0]?.rate).toBe(RATE_4);
    expect(resB.tokens[0]?.rate).toBe(RATE_6);
    expect(callsByBaseUrl.get(customAUrl)).toBe(1);
    expect(callsByBaseUrl.get(customBUrl)).toBe(1);
    expect(tokenInfoHandler.getCacheStats().size).toBe(0);

    // Distinct direct Transport objects sharing the same params also never collide
    const transportA = makeStubTransport(() => makeRateResponse(CONTRACT_ID, RATE_4), 'transport-a');
    const transportB = makeStubTransport(() => makeRateResponse(CONTRACT_ID, RATE_6), 'transport-b');

    const directA = await ExchangeRateService.getExchangeRate(CONTRACT_ID, { transport: transportA });
    const directB = await ExchangeRateService.getExchangeRate(CONTRACT_ID, { transport: transportB });

    expect(directA.equals(new Decimal('4'))).toBe(true);
    expect(directB.equals(new Decimal('6'))).toBe(true);
    expect(tokenInfoHandler.getCacheStats().size).toBe(0);
    expect(ExchangeRateService.getCachedExchangeRates([CONTRACT_ID]).size).toBe(0);
  });

  it('does not pollute or hit the default cache when options contain own undefined, non-enumerable, symbol, or inherited keys', async () => {
    const defaultUrl = 'https://kal-proto.visiondynamics.ch';
    const rates = [RATE_4, RATE_6, RATE_5, RATE_4, RATE_5];
    let defaultCalls = 0;

    responders.set(defaultUrl, async () => {
      const rate = rates[defaultCalls] ?? RATE_5;
      defaultCalls += 1;
      return makeRateResponse(CONTRACT_ID, rate);
    });

    const ownUndefined = { foo: undefined } as GRPCConfig;
    const nonEnumerableConfig = Object.defineProperty({}, 'host', {
      value: 'non-enumerable.validator.local',
      enumerable: false
    }) as GRPCConfig;
    const inheritedConfig = Object.create({ host: 'inherited.validator.local' }) as GRPCConfig;
    const symbolKey = Symbol('custom');
    const symbolConfig = { [symbolKey]: true } as GRPCConfig;

    const first = await ExchangeRateService.getExchangeRate(CONTRACT_ID, ownUndefined);
    const fromNonEnumerable = await ExchangeRateService.getExchangeRate(CONTRACT_ID, nonEnumerableConfig);
    const fromInherited = await ExchangeRateService.getExchangeRate(CONTRACT_ID, inheritedConfig);
    const fromSymbol = await ExchangeRateService.getExchangeRate(CONTRACT_ID, symbolConfig);
    const defaultRate = await ExchangeRateService.getExchangeRate(CONTRACT_ID);

    expect(first.equals(new Decimal('4'))).toBe(true);
    expect(fromNonEnumerable.equals(new Decimal('6'))).toBe(true);
    expect(fromInherited.equals(new Decimal('5'))).toBe(true);
    expect(fromSymbol.equals(new Decimal('4'))).toBe(true);
    expect(defaultRate.equals(new Decimal('5'))).toBe(true);
    expect(callsByBaseUrl.get(defaultUrl)).toBe(5);
    expect(tokenInfoHandler.getCacheStats().size).toBe(0);
    expect(ExchangeRateService.getCachedExchangeRates([CONTRACT_ID]).get(CONTRACT_ID)?.toFixed()).toBe('5');

    const params = {
      contractIds: [CONTRACT_ID],
      includeRates: true,
      includeContractFees: false
    };
    await tokenInfoHandler.getTokenFeeInfo(params, ownUndefined);
    await tokenInfoHandler.getTokenFeeInfo(params, nonEnumerableConfig);
    await tokenInfoHandler.getTokenFeeInfo(params, inheritedConfig);
    await tokenInfoHandler.getTokenFeeInfo(params, symbolConfig);
    expect(tokenInfoHandler.getCacheStats().size).toBe(0);

    await tokenInfoHandler.getTokenFeeInfo(params);
    expect(tokenInfoHandler.getCacheStats().size).toBe(1);
    expect(callsByBaseUrl.get(defaultUrl)).toBe(10);
  });

  it('does not poison either cache when a lookup rejects', async () => {
    const defaultUrl = 'https://kal-proto.visiondynamics.ch';
    let attempt = 0;

    responders.set(defaultUrl, async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('transient validator failure');
      }
      return makeRateResponse(CONTRACT_ID, RATE_5);
    });

    await expect(ExchangeRateService.getExchangeRate(CONTRACT_ID)).rejects.toThrow(
      'transient validator failure'
    );
    expect(tokenInfoHandler.getCacheStats().size).toBe(0);
    expect(ExchangeRateService.getCachedExchangeRates([CONTRACT_ID]).size).toBe(0);

    const recovered = await ExchangeRateService.getExchangeRate(CONTRACT_ID);
    expect(recovered.equals(new Decimal('5'))).toBe(true);
    expect(callsByBaseUrl.get(defaultUrl)).toBe(2);
  });

  it('retries immediately after a missing token response and succeeds once the validator recovers', async () => {
    const defaultUrl = 'https://kal-proto.visiondynamics.ch';
    let attempt = 0;

    responders.set(defaultUrl, async () => {
      attempt += 1;
      if (attempt === 1) {
        return create(TokenFeeInfoResponseSchema, { tokens: [] });
      }
      return makeRateResponse(CONTRACT_ID, RATE_5);
    });

    await expect(ExchangeRateService.getExchangeRate(CONTRACT_ID)).rejects.toThrow(
      `No exchange rate returned for contract ${CONTRACT_ID}`
    );
    expect(tokenInfoHandler.getCacheStats().size).toBe(0);
    expect(ExchangeRateService.getCachedExchangeRates([CONTRACT_ID]).size).toBe(0);

    const recovered = await ExchangeRateService.getExchangeRate(CONTRACT_ID);
    expect(recovered.equals(new Decimal('5'))).toBe(true);
    expect(callsByBaseUrl.get(defaultUrl)).toBe(2);
    expect(tokenInfoHandler.getCacheStats().size).toBe(0);
    expect(ExchangeRateService.getCachedExchangeRates([CONTRACT_ID]).get(CONTRACT_ID)?.toFixed()).toBe('5');
  });

  it('retries immediately after a "0" rate response and succeeds once the validator recovers', async () => {
    const defaultUrl = 'https://kal-proto.visiondynamics.ch';
    let attempt = 0;

    responders.set(defaultUrl, async () => {
      attempt += 1;
      return makeRateResponse(CONTRACT_ID, attempt === 1 ? '0' : RATE_5);
    });

    await expect(ExchangeRateService.getExchangeRate(CONTRACT_ID)).rejects.toThrow(
      `Exchange rate must be positive for contract ${CONTRACT_ID}, got "0"`
    );
    expect(tokenInfoHandler.getCacheStats().size).toBe(0);
    expect(ExchangeRateService.getCachedExchangeRates([CONTRACT_ID]).size).toBe(0);

    const recovered = await ExchangeRateService.getExchangeRate(CONTRACT_ID);
    expect(recovered.equals(new Decimal('5'))).toBe(true);
    expect(callsByBaseUrl.get(defaultUrl)).toBe(2);
    expect(tokenInfoHandler.getCacheStats().size).toBe(0);
    expect(ExchangeRateService.getCachedExchangeRates([CONTRACT_ID]).get(CONTRACT_ID)?.toFixed()).toBe('5');
  });

  it('retries immediately after a "1e18" rate response and succeeds once the validator recovers', async () => {
    const defaultUrl = 'https://kal-proto.visiondynamics.ch';
    let attempt = 0;

    responders.set(defaultUrl, async () => {
      attempt += 1;
      return makeRateResponse(CONTRACT_ID, attempt === 1 ? '1e18' : RATE_5);
    });

    await expect(ExchangeRateService.getExchangeRate(CONTRACT_ID)).rejects.toThrow(
      `Invalid exchange rate "1e18" returned for contract ${CONTRACT_ID}`
    );
    expect(tokenInfoHandler.getCacheStats().size).toBe(0);
    expect(ExchangeRateService.getCachedExchangeRates([CONTRACT_ID]).size).toBe(0);

    const recovered = await ExchangeRateService.getExchangeRate(CONTRACT_ID);
    expect(recovered.equals(new Decimal('5'))).toBe(true);
    expect(callsByBaseUrl.get(defaultUrl)).toBe(2);
    expect(tokenInfoHandler.getCacheStats().size).toBe(0);
    expect(ExchangeRateService.getCachedExchangeRates([CONTRACT_ID]).get(CONTRACT_ID)?.toFixed()).toBe('5');
  });

  it('ignores and evicts expired entries from both caches', async () => {
    vi.useFakeTimers();
    const defaultUrl = 'https://kal-proto.visiondynamics.ch';
    const rates = [RATE_4, RATE_5, RATE_6, RATE_5];
    let call = 0;

    responders.set(defaultUrl, async () => {
      const rate = rates[call] ?? RATE_5;
      call += 1;
      return makeRateResponse(CONTRACT_ID, rate);
    });

    const params = {
      contractIds: [CONTRACT_ID],
      includeRates: true,
      includeContractFees: false
    };

    const first = await tokenInfoHandler.getTokenFeeInfo(params);
    expect(first.tokens[0]?.rate).toBe(RATE_4);
    expect(callsByBaseUrl.get(defaultUrl)).toBe(1);

    vi.advanceTimersByTime(2001);

    const second = await tokenInfoHandler.getTokenFeeInfo(params);
    expect(second.tokens[0]?.rate).toBe(RATE_5);
    expect(callsByBaseUrl.get(defaultUrl)).toBe(2);

    const rate1 = await ExchangeRateService.getExchangeRate(CONTRACT_ID);
    expect(rate1.equals(new Decimal('6'))).toBe(true);
    expect(callsByBaseUrl.get(defaultUrl)).toBe(3);

    vi.advanceTimersByTime(300001);
    expect(ExchangeRateService.getCachedExchangeRates([CONTRACT_ID]).size).toBe(0);

    const rate2 = await ExchangeRateService.getExchangeRate(CONTRACT_ID);
    expect(rate2.equals(new Decimal('5'))).toBe(true);
    expect(callsByBaseUrl.get(defaultUrl)).toBe(4);
  });
});
