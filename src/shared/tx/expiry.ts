import { supportsMultisigExpiry, type TransactionContext } from '../../sign/context.js';

type ExactTimestamp = { seconds: bigint; nanos: number };

/** Dates are millisecond-precise. Use protobuf seconds/nanos for imported signed times. */
export type TransactionTimestamp = Date | ExactTimestamp;

export interface TransactionTimeOptions {
  /** Signed creation time. The builder uses the current time when omitted. */
  timestamp?: TransactionTimestamp;
  /** Signed first-inclusion deadline for an eligible multisig transaction on a compatible network. */
  expiresAt?: TransactionTimestamp;
}

export function transactionTimeOptions({ timestamp, expiresAt }: TransactionTimeOptions): TransactionTimeOptions {
  return { ...(timestamp !== undefined && { timestamp }), ...(expiresAt !== undefined && { expiresAt }) };
}

/** Reviewed multisig room terms retain the millisecond field used by existing clients. */
export interface MultisigTimeTerms extends TransactionTimeOptions {
  timestampMs: number;
}

export function multisigTransactionTimes(terms: MultisigTimeTerms, context?: TransactionContext) {
  if (!Number.isSafeInteger(terms.timestampMs) || terms.timestampMs < 0) throw new Error('Invalid multisig timestampMs');
  const fields = buildTransactionTimes({
    timestamp: terms.timestamp === undefined ? new Date(terms.timestampMs) : terms.timestamp,
    ...(terms.expiresAt !== undefined && { expiresAt: terms.expiresAt })
  }, context);
  if (timestampMilliseconds(fields.timestamp) !== terms.timestampMs) throw new Error('Reviewed timestamp and timestampMs disagree');
  return fields;
}

export function timestampMilliseconds(time: ExactTimestamp): number {
  return Number(time.seconds) * 1000 + Math.floor(time.nanos / 1_000_000);
}

const maxSeconds = 253402300799n;
const nanosPerSecond = 1_000_000_000n;
const tenMinutes = 600n * nanosPerSecond;

/** Copy a protobuf timestamp without normalizing invalid values or losing nanoseconds. */
export function transactionTimestamp(value: TransactionTimestamp, field = 'timestamp'): ExactTimestamp {
  if (value instanceof Date) {
    const millis = value.getTime();
    if (!Number.isFinite(millis) || millis < -62135596800000 || millis > 253402300799999) {
      throw new Error(`${field} must be a valid protobuf Date between years 0001 and 9999`);
    }
    const seconds = Math.floor(millis / 1000);
    return { seconds: BigInt(seconds), nanos: (millis - seconds * 1000) * 1_000_000 };
  }
  if (typeof value?.seconds !== 'bigint' || value.seconds < -62135596800n || value.seconds > maxSeconds ||
      !Number.isInteger(value.nanos) || value.nanos < 0 || value.nanos >= 1_000_000_000) {
    throw new Error(`${field} must contain valid protobuf timestamp seconds and nanos`);
  }
  return { seconds: value.seconds, nanos: value.nanos };
}

function chainNanos(value: TransactionTimestamp | undefined, field: string): bigint {
  if (value === undefined) throw new Error(`Missing ${field}`);
  const { seconds, nanos } = transactionTimestamp(value, field);
  if (seconds < 0n) throw new Error(`${field} must be a nonnegative chain timestamp`);
  return seconds * nanosPerSecond + BigInt(nanos);
}

function signedWindow(base: TransactionTimeOptions, context?: TransactionContext) {
  const issued = chainNanos(base.timestamp, 'Base transaction timestamp');
  if (base.expiresAt === undefined) return { issued, deadline: issued + tenMinutes };
  if (!supportsMultisigExpiry(context)) throw new Error('expiresAt requires a pinned compatible validator version (200044 or 200045)');
  const deadline = chainNanos(base.expiresAt, 'expiresAt');
  if (deadline < issued) throw new Error('expiresAt precedes the base transaction timestamp');
  return { issued, deadline };
}

/** Validate the signed bounds, without consulting a wall clock. */
export function assertTransactionTimeBounds(base: TransactionTimeOptions, context?: TransactionContext): void {
  signedWindow(base, context);
}

/** Check the local admission clock or signed first-inclusion block time, including both boundaries. */
export function assertTransactionTimeWindow(base: TransactionTimeOptions, reference: TransactionTimestamp, context?: TransactionContext): void {
  const { issued, deadline } = signedWindow(base, context);
  const clock = chainNanos(reference, 'reference timestamp');
  if (issued > clock + tenMinutes) throw new Error('Transaction timestamp is beyond the ten-minute future window');
  if (clock > deadline) throw new Error(base.expiresAt === undefined
    ? 'Transaction timestamp is outside the ten-minute signing window' : 'Transaction timestamp window has expired at expiresAt');
}

/** All signed time fields are set together before calculating fees. */
export function buildTransactionTimes(options: TransactionTimeOptions, context?: TransactionContext) {
  const timestamp = transactionTimestamp(options.timestamp === undefined ? new Date() : options.timestamp, 'Base transaction timestamp');
  const fields = { timestamp, ...(options.expiresAt !== undefined && { expiresAt: transactionTimestamp(options.expiresAt, 'expiresAt') }) };
  if (fields.expiresAt !== undefined || supportsMultisigExpiry(context)) assertTransactionTimeBounds(fields, context);
  return fields;
}
