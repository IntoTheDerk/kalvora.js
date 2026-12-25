/**
 * Exchange Rate Service
 * Provides exchange rate functionality without circular dependencies
 */

import { Decimal } from 'decimal.js';

import { fetchTokenFeeInfoUncached } from '../../api/handler/token-info/service.js';
import type { GRPCConfig } from '../../types/index.js';
import { logger } from '../monitoring/index.js';

const RATE_SCALE_DIGITS = 18;
const UNSIGNED_INT_PATTERN = /^\d+$/;

function isDefaultGrpcConfig(options: GRPCConfig): boolean {
  return (
    typeof options === 'object' &&
    options !== null &&
    Object.getPrototypeOf(options) === Object.prototype &&
    Reflect.ownKeys(options).length === 0
  );
}

function parseScaledRate(rawRate: string, contractId: string): Decimal {
  if (typeof rawRate !== 'string' || !UNSIGNED_INT_PATTERN.test(rawRate)) {
    throw new Error(`Invalid exchange rate "${rawRate}" returned for contract ${contractId}`);
  }

  const normalized = rawRate.replace(/^0+/, '');
  if (normalized.length === 0) {
    throw new Error(`Exchange rate must be positive for contract ${contractId}, got "${rawRate}"`);
  }

  // Shift the decimal point as a string so Decimal preserves every significant digit regardless of precision settings.
  const scaled =
    normalized.length <= RATE_SCALE_DIGITS
      ? `0.${normalized.padStart(RATE_SCALE_DIGITS, '0')}`
      : `${normalized.slice(0, -RATE_SCALE_DIGITS)}.${normalized.slice(-RATE_SCALE_DIGITS)}`;

  return new Decimal(scaled.replace(/0+$/, '').replace(/\.$/, ''));
}

/**
 * Exchange rate cache entry
 */
interface ExchangeRateCacheEntry {
  rate: Decimal;
  timestamp: number;
}

/**
 * Exchange Rate Service
 * Handles exchange rate fetching and caching
 */
export class ExchangeRateService {
  private static cache: Map<string, ExchangeRateCacheEntry> = new Map();
  private static cacheTimeout = 300000; // 5 minutes

  /**
   * Get exchange rate (USD per token) for a contract ID from the validator fee-info API.
   */
  static async getExchangeRate(contractId: string, options: GRPCConfig = {}): Promise<Decimal> {
    if (!contractId || typeof contractId !== 'string') {
      throw new Error('Contract ID must be a non-empty string');
    }

    const useDefaultCache = isDefaultGrpcConfig(options);

    if (useDefaultCache) {
      const cached = this.cache.get(contractId);
      if (cached) {
        if (Date.now() - cached.timestamp < this.cacheTimeout) {
          return cached.rate;
        }
        this.cache.delete(contractId);
      }
    }

    try {
      const response = await fetchTokenFeeInfoUncached({
        contractIds: [contractId],
        includeRates: true,
        includeContractFees: false
      }, options);

      const token = response.tokens.find(t => t.contractId === contractId);
      if (!token || !token.rate) {
        throw new Error(`No exchange rate returned for contract ${contractId}`);
      }

      // Validator returns unsigned integer rates scaled by 1e18 = $1.00 USD
      const rate = parseScaledRate(token.rate, contractId);

      if (useDefaultCache) {
        this.cache.set(contractId, {
          rate,
          timestamp: Date.now()
        });
      }

      return rate;
    } catch (error) {
      logger.warn('Failed to fetch exchange rate', {
        contractId,
        error: error instanceof Error ? error.message : String(error),
        operation: 'fetchExchangeRate'
      });
      throw error;
    }
  }

  /**
   * Clear the exchange rate cache
   */
  static clearCache(): void {
    this.cache.clear();
  }

  /**
   * Get cached exchange rates for multiple contract IDs
   */
  static getCachedExchangeRates(contractIds: string[]): Map<string, Decimal> {
    const rates = new Map<string, Decimal>();
    const now = Date.now();

    for (const contractId of contractIds) {
      const cached = this.cache.get(contractId);
      if (cached && (now - cached.timestamp) < this.cacheTimeout) {
        rates.set(contractId, cached.rate);
      }
    }

    return rates;
  }
}
