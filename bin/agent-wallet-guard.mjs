#!/usr/bin/env node
// Command line for agent-wallet-guard. Educational software: read DISCLAIMER.md first.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Guard, loadPolicyFile, createGuardServer, listenLocal } from '../src/index.mjs';

const USAGE = `agent-wallet-guard - educational reference kit. Not financial advice. No warranty.

Usage:
  agent-wallet-guard check-policy <policy.json>
      Validate a policy file and print, in plain words, what it allows.

  agent-wallet-guard serve --policy <policy.json> --state <dir> --backend <module.mjs> [--port 8790]
      Run the guard on 127.0.0.1. Needs two environment variables, each at least
      32 characters and different from each other:
        AWG_AGENT_TOKEN   given to the autonomous agent
        AWG_ADMIN_TOKEN   kept by the human operator
      The backend module must export createBackend(policy) and createSimulator(policy).
      See docs/POLICY.md for both contracts.
`;

function describe(policy) {
  const lines = [`Policy hash: ${policy.hash}`, `Intents older than ${policy.maxIntentAgeSeconds}s are refused.`, ''];
  for (const c of Object.values(policy.chains)) {
    lines.push(`Chain "${c.name}" (${c.kind})`);
    lines.push(`  base token:            ${c.baseToken}`);
    lines.push(`  tokens tradable:       ${c.allowedTokens ? c.allowedTokens.join(', ') : 'any token'}`);
    lines.push(`  max input per buy:     ${c.maxInputPerTrade} (smallest units of the base token)`);
    lines.push(`  max buys per 24 hours: ${c.rollingDayInputLimit}`);
    lines.push(`  max buys, lifetime:    ${c.lifetimeInputLimit ?? 'NO LIFETIME LIMIT'}`);
    lines.push(`  max native coin spent per transaction: ${c.maxNativeSpend}`);
    lines.push(`  max native coin spent per 24 hours, all transactions: ${c.rollingDayNativeLimit}`);
    if (c.kind === 'solana') {
      lines.push(`  max priority fee:      ${c.maxPriorityFeeLamports} lamports`);
      lines.push(`  signers allowed:       ${c.maxSigners}; wallet must pay fee: ${c.requireFeePayer}; lookup tables: ${c.allowLookupTables}`);
      for (const [id, r] of Object.entries(c.allowedPrograms)) {
        lines.push(`  program ${id}${r.swap ? ' [swap]' : ''} ${r.label}`);
        lines.push(`      instructions: ${r.allowDataPrefixes ? 'only data starting with ' + r.allowDataPrefixes.join(', ') : 'all'}`);
      }
    } else {
      lines.push(`  chain id:              ${c.chainId}`);
      lines.push(`  max gas fee:           ${c.maxFeeWei} wei; max native value sent: ${c.maxNativeValue} wei`);
      for (const [addr, r] of Object.entries(c.allowedContracts)) lines.push(`  contract ${addr} ${r.label}\n      functions: ${r.selectors.join(', ')}`);
      lines.push(`  approvals may be given to: ${c.allowedSpenders.join(', ') || 'nobody'}`);
    }
    lines.push('');
  }
  lines.push('Everything not listed above is refused.');
  return lines.join('\n');
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'check-policy' && rest.length === 1) {
    console.log(describe(loadPolicyFile(rest[0])));
    return;
  }
  if (command === 'serve') {
    const { values } = parseArgs({ args: rest, options: { policy: { type: 'string' }, state: { type: 'string' }, backend: { type: 'string' }, port: { type: 'string', default: '8790' } } });
    if (!values.policy || !values.state || !values.backend) throw new Error('serve needs --policy, --state and --backend');
    for (const name of ['AWG_AGENT_TOKEN', 'AWG_ADMIN_TOKEN']) {
      if ((process.env[name] ?? '').length < 32) throw new Error(`environment variable ${name} must be set to at least 32 characters`);
    }
    if (process.env.AWG_AGENT_TOKEN === process.env.AWG_ADMIN_TOKEN) throw new Error('AWG_AGENT_TOKEN and AWG_ADMIN_TOKEN must be different');
    const policy = loadPolicyFile(values.policy);
    const mod = await import(pathToFileURL(path.resolve(values.backend)).href);
    if (typeof mod.createBackend !== 'function') throw new Error('backend module must export createBackend(policy)');
    const backend = await mod.createBackend(policy);
    if (typeof mod.createSimulator !== 'function') throw new Error('backend module must export createSimulator(policy)');
    const simulator = await mod.createSimulator(policy);
    const guard = new Guard({ policy, backend, simulator, stateDir: values.state });
    const server = createGuardServer({ guard, agentToken: process.env.AWG_AGENT_TOKEN, adminToken: process.env.AWG_ADMIN_TOKEN });
    const port = await listenLocal(server, Number(values.port));
    console.log(describe(policy));
    console.log(`\nKill switch is ${guard.status().killSwitch ? 'ON (buys blocked)' : 'OFF'}.`);
    console.log(`Guard listening on http://127.0.0.1:${port} (loopback only).`);
    const shutdown = () => { server.close(() => { guard.close(); process.exit(0); }); server.closeAllConnections(); };
    process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
    return;
  }
  console.log(USAGE);
  process.exitCode = command ? 1 : 0;
}

main().catch((e) => { console.error(`agent-wallet-guard: ${e.message}`); process.exit(1); });
