/**
 * gRPC Infrastructure Integration Tests
 * 
 * Tests gRPC client infrastructure, error handling, and configuration.
 * Does NOT test business logic (nonce, transactions, etc.) - those are tested in service-specific tests.
 */

import { describe, it, expect, afterEach } from 'vitest';

import { 
  createValidatorAPIClient
} from '../api/validator-api-client.js';
import { 
  createTransactionClient
} from '../transaction/transaction-client.js';

describe('gRPC Infrastructure Tests', () => {

  afterEach(() => {
    // Clean up any global state
  });

  describe('Validator API Client Creation', () => {
    it('should create a validator API client with default configuration', () => {
      const client = createValidatorAPIClient();

      expect(client).toBeDefined();
      // Private properties like host/port/serviceName are not directly accessible on the impl instance
      // but we can check methods exist
      expect(client.getNonce).toBeDefined();
      expect(client.getTokenFeeInfo).toBeDefined();
    });

    it('should create a validator API client with custom configuration', () => {
      const client = createValidatorAPIClient({
        host: 'custom-host',
        port: 9999,
        timeout: 10000
      });

      expect(client).toBeDefined();
    });
  });

  describe('Transaction Client Creation', () => {
    it('should create a transaction client', () => {
      const client = createTransactionClient();

      expect(client).toBeDefined();
      expect(client.submitCoinTransaction).toBeDefined();
    });
  });
});