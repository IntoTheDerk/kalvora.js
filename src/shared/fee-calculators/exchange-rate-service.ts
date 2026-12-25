/**
 * Exchange Rate Service
 * Provides exchange rate functionality without circular dependencies
 */

import { Decimal } from 'decimal.js';

import { getTokenFeeInfo } from '../../api/handler/token-info/service.js';
import type { GRPCConfig } from '../../types/index.js';
import { logger } from '../monitoring/index.js';

const RATE_SCALE = new Decimal(10).pow(18);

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

    const useDefaultCache = Object.keys(options).length === 0;
    const now = Date.now();

    if (useDefaultCache) {
      const cached = this.cache.get(contractId);
      if (cached && (now - cached.timestamp) < this.cacheTimeout) {
        return cached.rate;
      }
    }

    try {
      const response = await getTokenFeeInfo({
        contractIds: [contractId],
        includeRates: true,
        includeContractFees: false
      }, options);

      const token = response.tokens.find(t => t.contractId === contractId);
      if (!token || !token.rate) {
        throw new Error(`No exchange rate returned for contract ${contractId}`);
      }

      let rawRate: Decimal;
      try {
        rawRate = new Decimal(token.rate);
      } catch {
        throw new Error(`Invalid exchange rate "${token.rate}" returned for contract ${contractId}`);
      }

      if (!rawRate.isFinite() || rawRate.lte(0)) {
        throw new Error(`Exchange rate must be positive for contract ${contractId}, got "${token.rate}"`);
      }

      // Validator returns rates scaled by 1e18 = $1.00 USD
      const rate = rawRate.div(RATE_SCALE);

      if (useDefaultCache) {
        this.cache.set(contractId, {
          rate,
          timestamp: now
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
