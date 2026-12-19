import { fromBinary, toBinary } from '@bufbuild/protobuf';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';

import {
  MultisigWalletRegistrationSchema,
  TRANSACTION_TYPE,
  WalletRegistrationSchema
} from '../../../../proto/generated/txn_pb.js';
import {
  compareBytesUnsigned,
  deriveMultisigAddressV2,
  encodeCanonicalMultisigPolicy,
  evaluateMultisigPolicy,
  MAX_MULTISIG_COMBINATIONS,
  MAX_MULTISIG_MEMBERS,
  MAX_MULTISIG_POLICY_BYTES,
  MAX_MULTISIG_TIERS,
  MAX_MULTISIG_TOTAL_REQUIREMENTS,
  MULTISIG_DERIVATION_VERSION,
  MULTISIG_DOMAIN_V2,
  MULTISIG_SALT_BYTES,
  policyAllowsMultisigExpiry,
  sortMultisigSignatures
} from '../multisig-policy.js';
import { KEY_ALGORITHM, verifyPqcSignature } from '../pqc-algorithms.js';
import { hashWalletIdentity, WALLET_HASH } from '../wallet-address.js';

import vectors from './fixtures/falcon_wallet_vectors.json';

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

function makeAddress(index: number, fillByte = 0xbb): Uint8Array {
  const addr = new Uint8Array(32).fill(fillByte);
  addr[0] = (index >>> 8) & 0xff;
  addr[1] = index & 0xff;
  return addr;
}

function u32Be(value: number): Uint8Array {
  return Uint8Array.of(
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff
  );
}

describe('Multisig V2 canonical policy, address derivation, and M6b evaluation', () => {
  it('matches a45fabf8 falcon_wallet_vectors.json canonical_multisig_policy and signed_multisig_registration', () => {
    const wire = hexToBytes(vectors.signed_multisig_registration);
    const txn = fromBinary(MultisigWalletRegistrationSchema, wire);
    expect(toBinary(MultisigWalletRegistrationSchema, txn)).toEqual(wire);

    const base = txn.base;
    expect(base).toBeDefined();
    if (!base) throw new Error('missing base');
    expect(base.intendedType).toBe(TRANSACTION_TYPE.REGISTER_MULTISIG_TYPE);
    expect(base.signatureAlgorithm).toBe(KEY_ALGORITHM.UNSPECIFIED);
    expect(base.signature?.length ?? 0).toBe(0);
    expect(txn.walletHash).toBe(WALLET_HASH.BLAKE3_256);
    expect(txn.salt).toHaveLength(MULTISIG_SALT_BYTES);

    const policy = txn.policy;
    expect(policy).toBeDefined();
    if (!policy) throw new Error('missing policy');

    const expectedCanonical = hexToBytes(vectors.canonical_multisig_policy);
    expect(encodeCanonicalMultisigPolicy(policy)).toEqual(expectedCanonical);

    const walletAddr = base.publicKey?.walletAddress;
    expect(walletAddr).toBeDefined();
    if (!walletAddr) throw new Error('missing walletAddress');
    expect(deriveMultisigAddressV2(policy, txn.salt, txn.walletHash)).toEqual(walletAddr);

    // BaseTXN.hash verification
    const recordedHash = base.hash;
    delete base.hash;
    expect(sha3_256(toBinary(MultisigWalletRegistrationSchema, txn))).toEqual(recordedHash);

    // Verify sorted multisig signatures against owner_message preimage
    const multisigSigs = base.publicKey?.multisigSignatures ?? [];
    expect(multisigSigs).toHaveLength(2);
    const sig0 = multisigSigs[0];
    const sig1 = multisigSigs[1];
    if (!sig0 || !sig1) throw new Error('missing multisig signatures');
    expect(compareBytesUnsigned(sig0.walletAddress, sig1.walletAddress)).toBeLessThan(0);

    const memberEntries = vectors.single_wallets.map(entry => {
      const reg = fromBinary(WalletRegistrationSchema, hexToBytes(entry.signed_registration));
      const address = reg.base?.publicKey?.walletAddress;
      if (!address) throw new Error('missing single_wallet registration walletAddress');
      return {
        address,
        algo: entry.algorithm === 'FN_DSA_512' ? KEY_ALGORITHM.FN_DSA_512 : KEY_ALGORITHM.FN_DSA_1024,
        rawPk: hexToBytes(entry.raw_public_key)
      };
    });

    const policyMembers = policy.tiers.flatMap(t => t.memberAddresses);
    expect(policyMembers).toEqual(memberEntries.map(m => m.address));

    // Owner preimage: clear base.hash, base.feePayer, base.signature, base.publicKey.multisigSignatures
    const unsignedTxn = fromBinary(MultisigWalletRegistrationSchema, wire);
    if (unsignedTxn.base) {
      delete unsignedTxn.base.hash;
      delete unsignedTxn.base.feePayer;
      delete unsignedTxn.base.signature;
      if (unsignedTxn.base.publicKey) {
        unsignedTxn.base.publicKey.multisigSignatures = [];
      }
    }
    const ownerPreimage = toBinary(MultisigWalletRegistrationSchema, unsignedTxn);

    for (const sigEntry of multisigSigs) {
      const matched = memberEntries.find(
        m => compareBytesUnsigned(m.address, sigEntry.walletAddress) === 0
      );
      expect(matched).toBeDefined();
      if (!matched) throw new Error('missing matched member');
      expect(sigEntry.signatureAlgorithm).toBe(matched.algo);
      expect(
        verifyPqcSignature(sigEntry.signatureAlgorithm, matched.rawPk, ownerPreimage, sigEntry.signature)
      ).toBe(true);
    }

    // All 11 WalletHash address derivations match KAL_MULTISIG_V2 preimage
    const derivedAddrs = new Set<string>();
    for (const whId of Object.values(WALLET_HASH)) {
      const addr = deriveMultisigAddressV2(policy, txn.salt, whId);
      const expected = hashWalletIdentity(
        concatBytes(
          utf8ToBytes(MULTISIG_DOMAIN_V2),
          u32Be(MULTISIG_DERIVATION_VERSION),
          u32Be(whId),
          txn.salt,
          expectedCanonical
        ),
        whId
      );
      expect(addr).toEqual(expected);
      derivedAddrs.add(Buffer.from(addr).toString('hex'));
    }
    expect(derivedAddrs.size).toBe(11);
  });

  it('enforces canonical reordering invariance across tiers, members, requirements, and combinations', () => {
    const a = new Uint8Array(32).fill(0x11);
    const b = new Uint8Array(32).fill(0x22);
    const c = new Uint8Array(32).fill(0x33);
    const d = new Uint8Array(32).fill(0x44);
    const salt = new Uint8Array(MULTISIG_SALT_BYTES).fill(0x55);

    const p1 = {
      tiers: [
        { tierId: 1, memberAddresses: [a, b] },
        { tierId: 2, memberAddresses: [c, d] }
      ],
      combinations: [
        { requirements: [{ tierId: 1, required: 2 }] },
        {
          requirements: [
            { tierId: 1, required: 1 },
            { tierId: 2, required: 1 }
          ]
        }
      ]
    };

    const p2 = {
      tiers: [
        { tierId: 2, memberAddresses: [d, c] },
        { tierId: 1, memberAddresses: [b, a] }
      ],
      combinations: [
        {
          requirements: [
            { tierId: 2, required: 1 },
            { tierId: 1, required: 1 }
          ]
        },
        { requirements: [{ tierId: 1, required: 2 }] }
      ]
    };

    const enc1 = encodeCanonicalMultisigPolicy(p1);
    const enc2 = encodeCanonicalMultisigPolicy(p2);
    expect(enc1).toEqual(enc2);

    for (const whId of Object.values(WALLET_HASH)) {
      expect(deriveMultisigAddressV2(p1, salt, whId)).toEqual(deriveMultisigAddressV2(p2, salt, whId));
    }
  });

  it('distinguishes salts and validates salt length and walletHash', () => {
    const a = new Uint8Array(32).fill(0x11);
    const b = new Uint8Array(32).fill(0x22);
    const policy = {
      tiers: [{ tierId: 1, memberAddresses: [a, b] }],
      combinations: [{ requirements: [{ tierId: 1, required: 2 }] }]
    };
    const salt1 = new Uint8Array(MULTISIG_SALT_BYTES).fill(0x01);
    const salt2 = new Uint8Array(MULTISIG_SALT_BYTES).fill(0x02);

    for (const whId of Object.values(WALLET_HASH)) {
      expect(deriveMultisigAddressV2(policy, salt1, whId)).not.toEqual(
        deriveMultisigAddressV2(policy, salt2, whId)
      );
    }

    expect(() => deriveMultisigAddressV2(policy, new Uint8Array(31).fill(1), WALLET_HASH.SHA3_256)).toThrow();
    expect(() => deriveMultisigAddressV2(policy, new Uint8Array(33).fill(1), WALLET_HASH.SHA3_256)).toThrow();
    expect(() => deriveMultisigAddressV2(policy, salt1, 0)).toThrow();
  });

  it('rejects duplicate members (M2a), duplicate tiers/combos, invalid bounds, and malformed addresses', () => {
    const a = new Uint8Array(32).fill(0x11);
    const b = new Uint8Array(32).fill(0x22);

    // M2a: duplicate member across tiers
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [
          { tierId: 1, memberAddresses: [a] },
          { tierId: 2, memberAddresses: [a] }
        ],
        combinations: [
          {
            requirements: [
              { tierId: 1, required: 1 },
              { tierId: 2, required: 1 }
            ]
          }
        ]
      })
    ).toThrow();

    // Duplicate member within same tier
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [{ tierId: 1, memberAddresses: [a, a] }],
        combinations: [{ requirements: [{ tierId: 1, required: 1 }] }]
      })
    ).toThrow();

    // Duplicate tierId
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [
          { tierId: 1, memberAddresses: [a] },
          { tierId: 1, memberAddresses: [b] }
        ],
        combinations: [{ requirements: [{ tierId: 1, required: 1 }] }]
      })
    ).toThrow();

    // Empty tiers / combinations / tier / requirements
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [],
        combinations: [{ requirements: [{ tierId: 1, required: 1 }] }]
      })
    ).toThrow();
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [{ tierId: 1, memberAddresses: [a] }],
        combinations: []
      })
    ).toThrow();
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [{ tierId: 1, memberAddresses: [] }],
        combinations: [{ requirements: [{ tierId: 1, required: 1 }] }]
      })
    ).toThrow();
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [{ tierId: 1, memberAddresses: [a] }],
        combinations: [{ requirements: [] }]
      })
    ).toThrow();

    // Out-of-range and unknown requirements
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [{ tierId: 1, memberAddresses: [a] }],
        combinations: [{ requirements: [{ tierId: 1, required: 0 }] }]
      })
    ).toThrow();
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [{ tierId: 1, memberAddresses: [a] }],
        combinations: [{ requirements: [{ tierId: 1, required: 2 }] }]
      })
    ).toThrow();
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [{ tierId: 1, memberAddresses: [a] }],
        combinations: [{ requirements: [{ tierId: 99, required: 1 }] }]
      })
    ).toThrow();

    // Duplicate tierId inside combination and duplicate combinations
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [{ tierId: 1, memberAddresses: [a, b] }],
        combinations: [
          {
            requirements: [
              { tierId: 1, required: 1 },
              { tierId: 1, required: 1 }
            ]
          }
        ]
      })
    ).toThrow();
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [{ tierId: 1, memberAddresses: [a, b] }],
        combinations: [
          { requirements: [{ tierId: 1, required: 1 }] },
          { requirements: [{ tierId: 1, required: 1 }] }
        ]
      })
    ).toThrow();

    // Malformed address length rejected
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [{ tierId: 1, memberAddresses: [new Uint8Array(31).fill(0x11)] }],
        combinations: [{ requirements: [{ tierId: 1, required: 1 }] }]
      })
    ).toThrow();
  });

  it('enforces M8a caps (128 members, 128 tiers, 128 combos, 1024 total requirements, 128 KiB)', () => {
    expect(MAX_MULTISIG_TIERS).toBe(128);
    expect(MAX_MULTISIG_MEMBERS).toBe(128);
    expect(MAX_MULTISIG_COMBINATIONS).toBe(128);
    expect(MAX_MULTISIG_TOTAL_REQUIREMENTS).toBe(1024);
    expect(MAX_MULTISIG_POLICY_BYTES).toBe(131_072);

    const members128 = Array.from({ length: 128 }, (_, i) => makeAddress(i, 0xbb));
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [{ tierId: 1, memberAddresses: members128 }],
        combinations: [{ requirements: [{ tierId: 1, required: 1 }] }]
      })
    ).not.toThrow();

    // 129th member rejected
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [{ tierId: 1, memberAddresses: [...members128, new Uint8Array(32).fill(0xcc)] }],
        combinations: [{ requirements: [{ tierId: 1, required: 1 }] }]
      })
    ).toThrow();

    // 128 tiers OK; 129 tiers rejected
    const tiers128 = members128.map((addr, i) => ({ tierId: i, memberAddresses: [addr] }));
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: tiers128,
        combinations: [{ requirements: [{ tierId: 0, required: 1 }] }]
      })
    ).not.toThrow();
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [...tiers128, { tierId: 128, memberAddresses: [new Uint8Array(32).fill(0xdd)] }],
        combinations: [{ requirements: [{ tierId: 0, required: 1 }] }]
      })
    ).toThrow();

    // 1024 exact total requirements OK; 1025 rejected
    const t1 = Array.from({ length: 64 }, (_, i) => makeAddress(i, 0x01));
    const t2 = Array.from({ length: 64 }, (_, i) => makeAddress(i, 0x02));
    const combosExact = Array.from({ length: 16 }, (_, idx) => {
      const k = idx + 1;
      return {
        requirements: [
          { tierId: 1, required: 64 - k },
          { tierId: 2, required: k }
        ]
      };
    });
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [
          { tierId: 1, memberAddresses: t1 },
          { tierId: 2, memberAddresses: t2 }
        ],
        combinations: combosExact
      })
    ).not.toThrow();
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: [
          { tierId: 1, memberAddresses: t1 },
          { tierId: 2, memberAddresses: t2 }
        ],
        combinations: [...combosExact, { requirements: [{ tierId: 1, required: 1 }] }]
      })
    ).toThrow();

    // 128 combinations OK; 129 rejected
    const combos128 = Array.from({ length: 128 }, (_, i) => ({
      requirements: [{ tierId: i, required: 1 }]
    }));
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: tiers128,
        combinations: combos128
      })
    ).not.toThrow();
    expect(() =>
      encodeCanonicalMultisigPolicy({
        tiers: tiers128,
        combinations: [
          ...combos128,
          {
            requirements: [
              { tierId: 0, required: 1 },
              { tierId: 1, required: 1 }
            ]
          }
        ]
      })
    ).toThrow();
  });

  it('evaluates policy satisfaction and M6b expiresAt eligibility accurately', () => {
    const a = makeAddress(1);
    const b = makeAddress(2);
    const c = makeAddress(3);

    // 1-of-2 policy only: extra 2nd signer does NOT qualify for expiresAt
    const singleOnly = {
      tiers: [{ tierId: 1, memberAddresses: [a, b] }],
      combinations: [{ requirements: [{ tierId: 1, required: 1 }] }]
    };
    expect(policyAllowsMultisigExpiry(singleOnly)).toBe(false);
    expect(evaluateMultisigPolicy(singleOnly, [a])).toEqual({
      satisfied: true,
      signerCount: 1,
      satisfiedCombinations: [0],
      qualifiesForExpiry: false
    });
    expect(evaluateMultisigPolicy(singleOnly, [a, b])).toEqual({
      satisfied: true,
      signerCount: 2,
      satisfiedCombinations: [0],
      qualifiesForExpiry: false
    });

    // Mixed policy: tier 1 (1-of-1) OR tier 2 (2-of-2)
    const mixed = {
      tiers: [
        { tierId: 1, memberAddresses: [a] },
        { tierId: 2, memberAddresses: [b, c] }
      ],
      combinations: [
        { requirements: [{ tierId: 1, required: 1 }] },
        { requirements: [{ tierId: 2, required: 2 }] }
      ]
    };
    expect(policyAllowsMultisigExpiry(mixed)).toBe(true);
    // [a, b] has 2 signers, but only combo 0 (required=1) is satisfied -> qualifiesForExpiry: false
    expect(evaluateMultisigPolicy(mixed, [a, b])).toEqual({
      satisfied: true,
      signerCount: 2,
      satisfiedCombinations: [0],
      qualifiesForExpiry: false
    });
    // [b, c] satisfies combo 1 (required=2) with 2 signers -> qualifiesForExpiry: true
    expect(evaluateMultisigPolicy(mixed, [b, c])).toEqual({
      satisfied: true,
      signerCount: 2,
      satisfiedCombinations: [1],
      qualifiesForExpiry: true
    });
    // [b] alone is not satisfied
    expect(evaluateMultisigPolicy(mixed, [b])).toEqual({
      satisfied: false,
      signerCount: 1,
      satisfiedCombinations: [],
      qualifiesForExpiry: false
    });

    // Rejects duplicate or non-member signer
    expect(() => evaluateMultisigPolicy(mixed, [a, a])).toThrow();
    expect(() => evaluateMultisigPolicy(mixed, [makeAddress(99)])).toThrow();
  });

  it('sorts multisig signatures ascending by raw walletAddress and rejects duplicates', () => {
    const addr1 = makeAddress(1);
    const addr2 = makeAddress(2);
    const addr3 = makeAddress(3);

    const sorted = sortMultisigSignatures([
      { walletAddress: addr3, signatureAlgorithm: KEY_ALGORITHM.ML_DSA_44 },
      { walletAddress: addr1, signatureAlgorithm: KEY_ALGORITHM.FN_DSA_512 },
      { walletAddress: addr2, signatureAlgorithm: KEY_ALGORITHM.FN_DSA_1024 }
    ]);
    expect(sorted.map(s => s.walletAddress)).toEqual([addr1, addr2, addr3]);

    expect(() =>
      sortMultisigSignatures([
        { walletAddress: addr1, signatureAlgorithm: KEY_ALGORITHM.FN_DSA_512 },
        { walletAddress: addr1.slice(), signatureAlgorithm: KEY_ALGORITHM.ML_DSA_44 }
      ])
    ).toThrow();

    expect(() =>
      sortMultisigSignatures([{ walletAddress: new Uint8Array(31), signatureAlgorithm: 1 }])
    ).toThrow();
  });
});
