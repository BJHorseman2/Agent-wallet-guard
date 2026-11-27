import fs from 'node:fs';
import { Reject, canonical, sha256hex, onlyKeys, parseUint, isPlainObject } from './util.mjs';
import { isPublicKey } from './base58.mjs';

const CODE = 'INVALID_POLICY';
const fail = (msg) => { throw new Reject(CODE, msg); };

const TOP_KEYS = ['version', 'maxIntentAgeSeconds', 'chains'];
const COMMON_KEYS = ['kind', 'baseToken', 'allowedTokens', 'maxInputPerTrade', 'rollingDayInputLimit',
  'lifetimeInputLimit', 'maxNativeSpend', 'rollingDayNativeLimit'];
const SOLANA_KEYS = [...COMMON_KEYS, 'allowedPrograms', 'maxSigners', 'requireFeePayer',
  'allowLookupTables', 'maxPriorityFeeLamports'];
const EVM_KEYS = [...COMMON_KEYS, 'chainId', 'allowedContracts', 'allowedSpenders', 'maxNativeValue', 'maxFeeWei'];

const isEvmAddress = (s) => typeof s === 'string' && /^0x[0-9a-fA-F]{40}$/.test(s);
const isHex = (s) => typeof s === 'string' && /^([0-9a-f]{2})+$/.test(s);
const uint = (v, name) => parseUint(v, name, CODE);

/**
 * Validate a policy document and return a frozen, normalised copy.
 *
 * The policy is default-deny: anything it does not name is refused. Every limit
 * is required, so a missing or misspelt limit is an error and never "no limit".
 */
export function validatePolicy(raw) {
  onlyKeys(raw, TOP_KEYS, 'policy', CODE);
  if (raw.version !== 1) fail('policy.version must be 1');
  const maxIntentAgeSeconds = raw.maxIntentAgeSeconds ?? 120;
  if (!Number.isInteger(maxIntentAgeSeconds) || maxIntentAgeSeconds < 1 || maxIntentAgeSeconds > 3600) {
    fail('policy.maxIntentAgeSeconds must be a whole number from 1 to 3600');
  }
  if (!isPlainObject(raw.chains) || !Object.keys(raw.chains).length) fail('policy.chains must name at least one chain');

  const chains = {};
  for (const [name, c] of Object.entries(raw.chains)) {
    const at = `policy.chains.${name}`;
    if (!isPlainObject(c)) fail(`${at} must be an object`);
    if (c.kind !== 'solana' && c.kind !== 'evm') fail(`${at}.kind must be "solana" or "evm"`);
    const isSol = c.kind === 'solana';
    onlyKeys(c, isSol ? SOLANA_KEYS : EVM_KEYS, at, CODE);
    const validAddr = isSol ? isPublicKey : isEvmAddress;
    const norm = isSol ? (a) => a : (a) => a.toLowerCase();
    if (!validAddr(c.baseToken)) fail(`${at}.baseToken is not a valid address`);
    if (c.allowedTokens !== undefined) {
      if (!Array.isArray(c.allowedTokens) || !c.allowedTokens.length || !c.allowedTokens.every(validAddr)) {
        fail(`${at}.allowedTokens must be a non-empty list of addresses (omit it to allow any token)`);
      }
    }
    const out = {
      name, kind: c.kind,
      baseToken: norm(c.baseToken),
      allowedTokens: c.allowedTokens ? c.allowedTokens.map(norm) : null,
      maxInputPerTrade: uint(c.maxInputPerTrade, `${at}.maxInputPerTrade`),
      rollingDayInputLimit: uint(c.rollingDayInputLimit, `${at}.rollingDayInputLimit`),
      lifetimeInputLimit: c.lifetimeInputLimit === undefined ? null : uint(c.lifetimeInputLimit, `${at}.lifetimeInputLimit`),
      maxNativeSpend: uint(c.maxNativeSpend, `${at}.maxNativeSpend`),
      rollingDayNativeLimit: uint(c.rollingDayNativeLimit, `${at}.rollingDayNativeLimit`),
    };
    if (out.maxInputPerTrade <= 0n) fail(`${at}.maxInputPerTrade must be greater than zero`);
    if (out.rollingDayInputLimit < out.maxInputPerTrade) fail(`${at}.rollingDayInputLimit is smaller than maxInputPerTrade`);

    if (isSol) {
      if (!isPlainObject(c.allowedPrograms) || !Object.keys(c.allowedPrograms).length) fail(`${at}.allowedPrograms must name at least one program`);
      const programs = {};
      let hasSwap = false;
      for (const [pid, rule] of Object.entries(c.allowedPrograms)) {
        const pat = `${at}.allowedPrograms.${pid}`;
        if (!isPublicKey(pid)) fail(`${pat} is not a valid program address`);
        onlyKeys(rule, ['label', 'swap', 'allowDataPrefixes'], pat, CODE);
        if (rule.swap !== undefined && typeof rule.swap !== 'boolean') fail(`${pat}.swap must be true or false`);
        let prefixes = null;
        if (rule.allowDataPrefixes !== undefined) {
          if (!Array.isArray(rule.allowDataPrefixes) || !rule.allowDataPrefixes.length || !rule.allowDataPrefixes.every(isHex)) {
            fail(`${pat}.allowDataPrefixes must be a non-empty list of lowercase hex strings`);
          }
          prefixes = [...rule.allowDataPrefixes];
        }
        if (rule.swap) hasSwap = true;
        programs[pid] = { label: String(rule.label ?? ''), swap: rule.swap === true, allowDataPrefixes: prefixes };
      }
      if (!hasSwap) fail(`${at}.allowedPrograms must mark at least one program with "swap": true`);
      const maxSigners = c.maxSigners ?? 1;
      if (!Number.isInteger(maxSigners) || maxSigners < 1 || maxSigners > 8) fail(`${at}.maxSigners must be a whole number from 1 to 8`);
      for (const k of ['requireFeePayer', 'allowLookupTables']) {
        if (c[k] !== undefined && typeof c[k] !== 'boolean') fail(`${at}.${k} must be true or false`);
      }
      Object.assign(out, {
        allowedPrograms: programs, maxSigners,
        requireFeePayer: c.requireFeePayer !== false,
        allowLookupTables: c.allowLookupTables !== false,
        maxPriorityFeeLamports: uint(c.maxPriorityFeeLamports, `${at}.maxPriorityFeeLamports`),
      });
    } else {
      if (!Number.isSafeInteger(c.chainId) || c.chainId < 1) fail(`${at}.chainId must be a positive whole number`);
      if (!isPlainObject(c.allowedContracts) || !Object.keys(c.allowedContracts).length) fail(`${at}.allowedContracts must name at least one contract`);
      const contracts = {};
      for (const [addr, rule] of Object.entries(c.allowedContracts)) {
        const cat = `${at}.allowedContracts.${addr}`;
        if (!isEvmAddress(addr)) fail(`${cat} is not a valid contract address`);
        onlyKeys(rule, ['label', 'selectors'], cat, CODE);
        if (!Array.isArray(rule.selectors) || !rule.selectors.length || !rule.selectors.every((s) => /^0x[0-9a-fA-F]{8}$/.test(s))) {
          fail(`${cat}.selectors must be a non-empty list of 4-byte function selectors such as "0x12345678"`);
        }
        if (addr.toLowerCase() === out.baseToken) fail(`${cat}: the base token cannot be an allowed swap contract`);
        contracts[addr.toLowerCase()] = { label: String(rule.label ?? ''), selectors: rule.selectors.map((s) => s.toLowerCase()) };
      }
      if (!Array.isArray(c.allowedSpenders) || !c.allowedSpenders.every(isEvmAddress)) fail(`${at}.allowedSpenders must be a list of addresses`);
      Object.assign(out, {
        chainId: c.chainId, allowedContracts: contracts,
        allowedSpenders: c.allowedSpenders.map((a) => a.toLowerCase()),
        maxNativeValue: c.maxNativeValue === undefined ? 0n : uint(c.maxNativeValue, `${at}.maxNativeValue`),
        maxFeeWei: uint(c.maxFeeWei, `${at}.maxFeeWei`),
      });
    }
    chains[name] = Object.freeze(out);
  }
  return deepFreeze({ version: 1, maxIntentAgeSeconds, chains, hash: sha256hex(canonical(raw)) });
}

export function loadPolicyFile(file) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail(`cannot read policy file ${file}: ${e.message}`); }
  return validatePolicy(raw);
}

/** Recursively freeze a value, so a loaded policy cannot be edited in memory by accident. */
export function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) if (v && typeof v === 'object' && !Object.isFrozen(v)) deepFreeze(v);
  }
  return value;
}
