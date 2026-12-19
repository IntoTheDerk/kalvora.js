import { create, toBinary } from '@bufbuild/protobuf';
import { describe, expect, it } from 'vitest';

import { BaseTXNSchema } from '../../../../proto/generated/txn_pb.js';
import { pinNetwork } from '../../../client/networks.js';
import { configureTransactionContext, supportsMultisigExpiry } from '../../../sign/context.js';
import { assertTransactionTimeBounds, assertTransactionTimeWindow, buildTransactionTimes } from '../expiry.js';

const context = { chainId: new Uint8Array(32), validatorVersion: 200044 };
const timestamp = { seconds: 1n, nanos: 0 };
const expiresAt = { seconds: 172801n, nanos: 1 };

describe('v47 signed timestamps', () => {
  it('matches both validator wire vectors exactly', () => {
    const encode = (times: ReturnType<typeof buildTransactionTimes>) =>
      Buffer.from(toBinary(BaseTXNSchema, create(BaseTXNSchema, times))).toString('hex');
    expect(encode(buildTransactionTimes({ timestamp }, context))).toBe('1a020801');
    expect(encode(buildTransactionTimes({ timestamp, expiresAt }, context))).toBe('1a0208019a01060881c60a1001');
  });

  it('accepts an explicit deadline only for known versions of the pinned chain', () => {
    const pin = pinNetwork('protonet', 'kal_proto', '11'.repeat(32), 200044);
    expect(supportsMultisigExpiry(pin.grpc.transactionContext)).toBe(true);
    for (const validatorVersion of [200043, 200050, 47]) {
      expect(() => buildTransactionTimes({ timestamp, expiresAt }, { ...context, validatorVersion })).toThrow('compatible');
    }
    for (const validatorVersion of [200044, 200045, 200046, 200048, 200049]) {
      expect(supportsMultisigExpiry({ ...context, validatorVersion })).toBe(true);
    }
    configureTransactionContext(context);
    try {
      expect(() => buildTransactionTimes({ timestamp, expiresAt })).not.toThrow();
      expect(supportsMultisigExpiry({ chainId: 'aa'.repeat(32) })).toBe(false);
      expect(supportsMultisigExpiry({ ...context, validatorVersion: 200045 })).toBe(true);
    } finally {
      configureTransactionContext(undefined);
    }
    expect(() => buildTransactionTimes({ timestamp, expiresAt })).toThrow('compatible');
  });

  it('compares both ten-minute boundaries and the explicit deadline to the nanosecond', () => {
    const issued = { seconds: 1000n, nanos: 783 };
    for (const base of [{ timestamp: issued }, { timestamp: issued, expiresAt }]) {
      expect(() => assertTransactionTimeWindow(base, { seconds: 400n, nanos: 783 }, context)).not.toThrow();
      expect(() => assertTransactionTimeWindow(base, { seconds: 400n, nanos: 782 }, context)).toThrow('future');
    }
    expect(() => assertTransactionTimeWindow({ timestamp: issued }, { seconds: 1600n, nanos: 783 }, context)).not.toThrow();
    expect(() => assertTransactionTimeWindow({ timestamp: issued }, { seconds: 1600n, nanos: 784 }, context)).toThrow('ten-minute');
    expect(() => assertTransactionTimeWindow({ timestamp, expiresAt }, expiresAt, context)).not.toThrow();
    expect(() => assertTransactionTimeWindow({ timestamp, expiresAt }, { ...expiresAt, nanos: 2 }, context)).toThrow('expired');
    expect(() => assertTransactionTimeWindow({ timestamp, expiresAt: timestamp }, timestamp, context)).not.toThrow();
  });

  it('requires canonical nonnegative chain times through year 9999 and an ordered deadline', () => {
    const maximum = { seconds: 253402300799n, nanos: 999999999 };
    expect(() => assertTransactionTimeWindow({ timestamp: maximum }, maximum, context)).not.toThrow();
    for (const invalid of [{ seconds: -1n, nanos: 0 }, { seconds: maximum.seconds + 1n, nanos: 0 },
      { seconds: 0n, nanos: 1e9 }, { seconds: 0n, nanos: -1 }, { seconds: 0n, nanos: 0.5 }]) {
      expect(() => assertTransactionTimeBounds({ timestamp: invalid }, context)).toThrow();
      expect(() => assertTransactionTimeBounds({ timestamp, expiresAt: invalid }, context)).toThrow();
      expect(() => assertTransactionTimeWindow({ timestamp }, invalid, context)).toThrow();
    }
    expect(() => assertTransactionTimeBounds({}, context)).toThrow('Missing');
    expect(() => assertTransactionTimeBounds({ timestamp: expiresAt, expiresAt: { ...expiresAt, nanos: 0 } }, context)).toThrow('precedes');
  });
});
