# ignite-chainz-plugin

A third-party [Ignite](https://github.com/gretzke/ignite) plugin for
[chainz](https://github.com/marktoda/chainz). It provides two Ignite
surfaces from one container entrypoint:

- `rpc-provider` — exposes selected RPC endpoints from the chainz config.
- `signer-provider` — exposes chainz `PrivateKey` entries as sign-only
  accounts.

The plugin reads a chainz configuration file containing RPC endpoints and API
keys, then exposes each chain's *selected* RPC endpoint as an RPC option in
Ignite — chainz configs mirror chainlist's full `rpc_urls` lists, so only the
one URL the user actually picked is reported, not the whole list. It has no
other side effects: no filesystem writes, no outbound network calls of its
own — it just parses and interpolates the chainz config format onto Ignite's
chains UI.

For signing, the plugin reads the same injected config contents and supports
only keys shaped as `{ "type": "PrivateKey", "value": "<64 hex chars>" }`.
Private key values may include or omit `0x`. The signer surface derives
accounts locally and signs EIP-1559 transactions without network access.
Unsupported chainz key variants such as `EncryptedKey`, `OnePassword`, and
`Keyring` are skipped with a stderr note naming only the key type and key
name; key values are never logged.

## Configuration

| Field | Key | Type | Required | Notes |
| --- | --- | --- | --- | --- |
| chainz config file | `chainz-config` | file | yes | Path to your chainz config, defaulting to `~/.chainz.json`. The PATH itself is plaintext, non-secret config — visible and editable in Configure. Ignite reads the file at that path and provides its CONTENTS to the plugin at invocation time, gated by the same grant dimension as a secret field, since the file contains RPC/API keys. Nothing is stored in Ignite's vault. |

Once the plugin is granted file-access and the path (or its default) points
at a valid chainz config, the selected RPC endpoint appears for every chain
defined in the configuration file that has an interpolatable, http(s)
`selected_rpc`.

## Setup

### 1. Confirm your chainz config location

By default the plugin points at `~/.chainz.json`. If your config lives
elsewhere, note the path — you'll set it in step 2.

### 2. Configure the plugin in Ignite

- Settings → Plugins → Configure `chainz`
- The "chainz config file" field shows the default path (`~/.chainz.json`).
  Leave it as-is, or enter a different path and click Save.

### 3. Grant permissions

When prompted (or via Settings → Permissions), grant the `chainz` plugin
access to the file-contents scope. After granting, Ignite reads the file at
the configured path on each run and the RPC endpoints appear in
Settings → Chains → the RPC modal for any chain in your config.

## Configuration file format

The chainz config file (`~/.chainz.json`) is expected to have this shape:

```json
{
  "chains": [
    {
      "name": "Ethereum Mainnet",
      "chain_id": 1,
      "rpc_urls": [
        "https://eth.rpc.example.com",
        "https://eth-backup.rpc.example.com"
      ],
      "selected_rpc": "https://eth-primary.rpc.example.com"
    }
  ],
  "variables": {
    "INFURA_API_KEY": "your_key_here",
    "ALCHEMY_API_KEY": "another_key"
  },
  "keys": {
    "deployer": {
      "name": "deployer",
      "type": "PrivateKey",
      "value": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    }
  }
}
```

- `chains` — array of chain definitions, each with a positive integer `chain_id`,
  optional `name`, and arrays of `rpc_urls` and a `selected_rpc`.
- `variables` — object mapping variable names to values; any `${VAR_NAME}` in
  `selected_rpc` is interpolated against this map.
- Only `selected_rpc` is ever reported to Ignite. `rpc_urls` is read by
  chainz itself but ignored entirely by this plugin — those entries never
  reach the plugin-endpoints section, however many there are.
- If `selected_rpc` has an unmatched `${VAR_NAME}` or isn't an `http://`/
  `https://` URL, the chain contributes no endpoint at all (it's silently
  skipped, not an error).
- The reported entry is labeled with the chain's `name` (or `chain
  <chain_id>` if `name` is absent).
- `keys` — object mapping key names to chainz key entries. Only `PrivateKey`
  entries are exposed to Ignite as sign-only signer accounts. The account
  `id` and `label` are the key name from this object.

## Protocol

Ignite execs `node /plugin/index.js <operation>` inside the container,
writes an options JSON object to stdin, and parses the response from stdout
framed by sentinels (framing is mandatory):

```
<<<IGNITE_RESULT_BEGIN>>>{ "success": true, "data": ... }<<<IGNITE_RESULT_END>>>
```

Implemented operations:

- `getInfo` — plugin metadata (`id: chainz`, `types:
  ["rpc-provider","signer-provider"]`, `configFields` declaring the `file`
  `chainz-config` field, defaulting to `~/.chainz.json`)
- `getSupportedChains` — reads `options.config['chainz-config']` as a JSON
  string (the file's contents, injected by Ignite core — this plugin never
  reads the file itself). With no config contents or malformed JSON, returns
  `{ chains: null }` — Ignite reads `null` as "this provider needs
  configuration" and prompts the user to configure it, distinct from a
  provider that's set up correctly but genuinely has nothing to report. A
  well-formed config with no usable chain entries (e.g. an empty `chains`
  array, or one where every `selected_rpc` fails to interpolate or isn't
  http(s)) returns `{ chains: [] }` instead — that's not a configuration
  problem. With a valid config, parses the chainz format and returns
  `{ chains: [{ chainId, url, label }] }` with one entry per chain whose
  `selected_rpc` interpolated successfully to an http(s) URL.
- `getAccounts` — reads `options.config['chainz-config']`, derives addresses
  for usable `PrivateKey` entries, and returns `{ accounts: [{ id, address,
  label, capability: "sign-only" }] }`. Missing config, malformed JSON, or a
  missing `keys` object returns `{ accounts: null }`; an empty `keys` object
  returns `{ accounts: [] }`.
- `signTransaction` — signs the provided EIP-1559 transaction for the named
  key and returns `{ rawTransaction }`. Unknown or unusable keys return
  `ACCOUNT_NOT_FOUND`.

## Permissions

None declared via `permissions` — this plugin declares no `hostWrite`/`net`
permission requests, and does not touch the workspace or network itself.
It does declare a `file` config field, which requires the file-contents
grant (Settings → Permissions) before Ignite will read `chainz-config` and
inject its contents via `options.config`.

## Development

Build and run the node:test suite against the bundled output:

```bash
npm test
```

Standalone framed-protocol smoke test:

```bash
node scripts/protocol-test.mjs
```
