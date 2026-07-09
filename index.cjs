#!/usr/bin/env node
// Ignite third-party RPC-provider plugin for chainz.
//
// Protocol (see Ignite's pluginTransport / plugin-runner / finalizeImage,
// and ../ignite-waffle-plugin/index.cjs for a fully worked example):
//   - The operation name is the last argv element.
//   - Options arrive as a JSON object on stdin (read to EOF).
//   - The PluginResponse JSON is written to stdout framed by sentinels:
//       <<<IGNITE_RESULT_BEGIN>>>{...}<<<IGNITE_RESULT_END>>>
//     Framing is mandatory — there is no bare-JSON fallback.
//   - Everything else on stdout is streamed into user-visible job logs
//     (the sentinel block is filtered out).
//
// This plugin declares a `file` config field pointing at a user's chainz
// configuration file (RPC URLs and API keys) on the host, defaulting to
// ~/.chainz.json. The PATH is plaintext, non-secret config, editable in
// Configure; Ignite reads the file at that path and passes its CONTENTS in
// on stdin as `options.config['chainz-config']`, gated by the same
// secret-scope grant dimension as a `secret` field — this plugin never
// reads the file itself and never sees the path outside what Ignite injects.

const fs = require('fs');
const { privateKeyToAccount } = require('viem/accounts');

// Result framing sentinels (mirrors @ignite/plugin-types utils/protocol).
const RESULT_BEGIN = '<<<IGNITE_RESULT_BEGIN>>>';
const RESULT_END = '<<<IGNITE_RESULT_END>>>';

const PLUGIN_VERSION = '0.1.0';
const META = {
  id: 'chainz',
  types: ['rpc-provider', 'signer-provider'],
  name: 'chainz',
  version: PLUGIN_VERSION,
  baseImage: `ignite/installed_chainz:${PLUGIN_VERSION}`,
  permissions: [],
  configFields: [
    {
      key: 'chainz-config',
      label: 'chainz config file',
      type: 'file',
      default: '~/.chainz.json',
      required: true,
      description:
        'Path to your chainz config. Ignite reads the file and provides its contents to the plugin — requires the file-access grant since the file contains RPC/API keys.',
    },
  ],
};

function ok(data) {
  return { success: true, data };
}

function fail(code, message, details) {
  return {
    success: false,
    error: details ? { code, message, details } : { code, message },
  };
}

function getInfo() {
  return ok(META);
}

function getConfigString(options) {
  return options &&
    options.config &&
    typeof options.config['chainz-config'] === 'string'
    ? options.config['chainz-config'].trim()
    : '';
}

function parseChainzConfig(options) {
  const configStr = getConfigString(options);
  if (!configStr) {
    return null;
  }

  try {
    const config = JSON.parse(configStr);
    return config && typeof config === 'object' ? config : null;
  } catch {
    return null;
  }
}

// Returns the interpolated URL, or null when any ${VAR} has no matching
// variable — such URLs must be skipped entirely, never emitted.
function interpolateUrl(url, variables) {
  let missing = false;
  const interpolated = url.replace(/\$\{([^}]+)\}/g, (match, varName) => {
    const value = variables[varName];
    if (typeof value !== 'string') {
      missing = true;
      return match; // placeholder retained; result discarded via the flag
    }
    return value;
  });
  return missing ? null : interpolated;
}

function getSupportedChains(options) {
  const config = parseChainzConfig(options);

  if (!config) {
    // No config contents, or malformed JSON — the user hasn't pointed this
    // at a usable file yet. null tells Ignite "needs configuration",
    // distinct from a well-formed config that legitimately has nothing usable.
    return ok({ chains: null });
  }

  if (!Array.isArray(config.chains)) {
    // Well-formed JSON, just nothing usable in it — genuinely empty, not a
    // configuration problem.
    return ok({ chains: [] });
  }

  const chains = [];
  for (const chainEntry of config.chains) {
    if (!chainEntry || typeof chainEntry.chain_id !== 'number') {
      continue;
    }
    const chainId = chainEntry.chain_id;
    if (!Number.isInteger(chainId) || chainId <= 0) {
      continue;
    }

    const chainName = chainEntry.name || `chain ${chainId}`;
    const selectedRpc = chainEntry.selected_rpc;
    const variables = config.variables || {};

    // chainz configs mirror chainlist's full rpc_urls lists, which would
    // otherwise flood the plugin-endpoints section with entries the user
    // never chose. Only the chain's selected_rpc is ever reported;
    // non-selected rpc_urls are ignored entirely.
    if (typeof selectedRpc !== 'string') {
      continue;
    }
    const interpolated = interpolateUrl(selectedRpc, variables);
    if (interpolated === null || !/^https?:\/\//.test(interpolated)) {
      // Un-interpolatable (unmatched ${VAR}) or not http(s) — this chain
      // contributes nothing.
      continue;
    }
    chains.push({
      chainId,
      url: interpolated,
      label: chainName,
    });
  }

  return ok({ chains });
}

function normalizeKey(privateKey) {
  if (typeof privateKey !== 'string') {
    return null;
  }
  const trimmed = privateKey.trim();
  const hex = trimmed.startsWith('0x') ? trimmed : `0x${trimmed}`;
  return /^0x[0-9a-fA-F]{64}$/.test(hex) ? hex : null;
}

function logUnsupportedKeyType(type, keyName) {
  process.stderr.write(`unsupported key type ${String(type)} for key ${keyName}\n`);
}

function getUsablePrivateKey(keys, keyName, logInvalid) {
  const key = keys[keyName];
  if (!key || typeof key !== 'object' || key.type !== 'PrivateKey') {
    if (logInvalid && key && typeof key === 'object') {
      logUnsupportedKeyType(key.type, keyName);
    }
    return null;
  }

  const normalized = normalizeKey(key.value);
  if (!normalized) {
    if (logInvalid) {
      logUnsupportedKeyType(key.type, keyName);
    }
    return null;
  }

  return normalized;
}

function getAccounts(options) {
  const config = parseChainzConfig(options);
  if (!config || !config.keys || typeof config.keys !== 'object' || Array.isArray(config.keys)) {
    return ok({ accounts: null });
  }

  const accounts = [];
  for (const keyName of Object.keys(config.keys)) {
    const key = config.keys[keyName];
    if (!key || typeof key !== 'object' || key.type !== 'PrivateKey') {
      logUnsupportedKeyType(key && typeof key === 'object' ? key.type : undefined, keyName);
      continue;
    }

    const privateKey = getUsablePrivateKey(config.keys, keyName, true);
    if (!privateKey) {
      continue;
    }

    accounts.push({
      id: keyName,
      address: privateKeyToAccount(privateKey).address,
      label: keyName,
      capability: 'sign-only',
    });
  }

  return ok({ accounts });
}

async function signTransaction(options) {
  const config = parseChainzConfig(options);
  const keys =
    config && config.keys && typeof config.keys === 'object' && !Array.isArray(config.keys)
      ? config.keys
      : {};
  const accountId = String(options && options.accountId);
  const privateKey = getUsablePrivateKey(keys, accountId, false);
  if (!privateKey) {
    return fail(
      'ACCOUNT_NOT_FOUND',
      `No usable key for account ${accountId}`
    );
  }

  const tx = options.tx;
  const rawTransaction = await privateKeyToAccount(privateKey).signTransaction({
    chainId: tx.chainId,
    to: tx.to ?? undefined,
    data: tx.data,
    value: BigInt(tx.value),
    nonce: tx.nonce,
    gas: BigInt(tx.gas),
    maxFeePerGas: BigInt(tx.maxFeePerGas),
    maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas),
    type: 'eip1559',
  });

  return ok({ rawTransaction });
}

// --- CLI runner ---

function readOptions() {
  let input = '';
  try {
    input = fs.readFileSync(0, 'utf8');
  } catch {
    input = '';
  }
  if (!input.trim()) return {};
  try {
    return JSON.parse(input);
  } catch {
    return {};
  }
}

const OPERATIONS = {
  getInfo,
  getSupportedChains,
  getAccounts,
  signTransaction,
};

async function main() {
  const op = process.argv[process.argv.length - 1];
  const handler = OPERATIONS[op];
  let response;
  if (!handler) {
    response = fail(
      'OPERATION_NOT_IMPLEMENTED',
      `Unknown operation: ${op}`
    );
  } else {
    const options = readOptions();
    try {
      response = await handler(options);
    } catch (error) {
      response = fail(
        'PLUGIN_ERROR',
        error instanceof Error ? error.message : String(error)
      );
    }
  }
  process.stdout.write(
    `\n${RESULT_BEGIN}${JSON.stringify(response)}${RESULT_END}\n`
  );
}

if (require.main === module) {
  main();
}

module.exports = OPERATIONS;
