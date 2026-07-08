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

// Result framing sentinels (mirrors @ignite/plugin-types utils/protocol).
const RESULT_BEGIN = '<<<IGNITE_RESULT_BEGIN>>>';
const RESULT_END = '<<<IGNITE_RESULT_END>>>';

const PLUGIN_VERSION = '0.1.0';
const META = {
  id: 'chainz',
  type: 'rpc-provider',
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
  const configStr =
    options && options.config && typeof options.config['chainz-config'] === 'string'
      ? options.config['chainz-config'].trim()
      : '';

  if (!configStr) {
    // No config contents at all — the user hasn't pointed this at a real
    // file yet. null tells Ignite "needs configuration", distinct from a
    // well-formed config that legitimately has nothing usable.
    return ok({ chains: null });
  }

  let config;
  try {
    config = JSON.parse(configStr);
  } catch {
    // Malformed JSON also means "fix your configuration" — same signal as
    // missing contents, never an error response.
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
    const rpcUrls = Array.isArray(chainEntry.rpc_urls) ? chainEntry.rpc_urls : [];
    const selectedRpc = chainEntry.selected_rpc;
    const variables = config.variables || {};

    // Collect all URLs (selected + remaining) with deduplication.
    const urlSet = new Set();
    const orderedUrls = [];

    // Process selected_rpc first, if it exists.
    if (selectedRpc && typeof selectedRpc === 'string') {
      const interpolated = interpolateUrl(selectedRpc, variables);
      if (interpolated !== null && interpolated.startsWith('https://')) {
        orderedUrls.push({
          url: interpolated,
          label: `${chainName} (selected)`,
          isSelected: true,
        });
        urlSet.add(interpolated);
      }
    }

    // Process remaining rpc_urls.
    for (const url of rpcUrls) {
      if (typeof url !== 'string') continue;
      const interpolated = interpolateUrl(url, variables);
      // Skip if interpolation failed (unmatched variable) or not https.
      if (interpolated === null || !interpolated.startsWith('https://')) {
        continue;
      }
      // Skip if already added (dedup).
      if (urlSet.has(interpolated)) {
        continue;
      }
      orderedUrls.push({
        url: interpolated,
        label: chainName,
        isSelected: false,
      });
      urlSet.add(interpolated);
    }

    // Emit chains in order: selected first, then remaining.
    for (const entry of orderedUrls) {
      chains.push({
        chainId,
        url: entry.url,
        label: entry.label,
      });
    }
  }

  return ok({ chains });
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

main();
