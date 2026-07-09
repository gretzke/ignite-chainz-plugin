import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  isAddressEqual,
  parseTransaction,
  recoverTransactionAddress,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';

const require = createRequire(import.meta.url);
const plugin = require('../dist/index.js');

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixtureConfig = readFileSync(
  join(__dirname, 'fixtures', 'chainz-fixture.json'),
  'utf8'
);

const mnemonic = 'test test test test test test test test test test test junk';
const expectedAccount5 = mnemonicToAccount(mnemonic, { accountIndex: 5 });
const expectedAccount6 = mnemonicToAccount(mnemonic, { accountIndex: 6 });

function options(configText = fixtureConfig) {
  return { config: { 'chainz-config': configText } };
}

test('getInfo declares rpc-provider and signer-provider types', () => {
  const response = plugin.getInfo();

  assert.equal(response.success, true);
  assert.deepEqual(response.data.types, ['rpc-provider', 'signer-provider']);
  assert.equal(response.data.type, undefined);
});

test('getAccounts derives PrivateKey accounts and skips unsupported keys', () => {
  const response = plugin.getAccounts(options());

  assert.equal(response.success, true);
  assert.equal(response.data.accounts.length, 2);
  assert.deepEqual(
    response.data.accounts.map((account) => account.id),
    ['anvil-account-5', 'anvil-account-6']
  );
  assert.ok(
    isAddressEqual(response.data.accounts[0].address, expectedAccount5.address)
  );
  assert.ok(
    isAddressEqual(response.data.accounts[1].address, expectedAccount6.address)
  );
  assert.equal(response.data.accounts[0].label, 'anvil-account-5');
  assert.equal(response.data.accounts[1].capability, 'sign-only');
  assert.equal(
    response.data.accounts.some((account) => account.id === 'vault-key'),
    false
  );
});

test('getAccounts returns accounts:null on malformed JSON', () => {
  const response = plugin.getAccounts(options('{'));

  assert.deepEqual(response, { success: true, data: { accounts: null } });
});

test('signTransaction signs an EIP-1559 transaction for the selected account', async () => {
  const tx = {
    chainId: 31337,
    to: null,
    data: '0x',
    value: '0x0',
    nonce: 0,
    gas: '0x5208',
    maxFeePerGas: '0x3b9aca00',
    maxPriorityFeePerGas: '0x05f5e100',
  };

  const response = await plugin.signTransaction({
    ...options(),
    accountId: 'anvil-account-5',
    tx,
  });

  assert.equal(response.success, true);
  assert.match(response.data.rawTransaction, /^0x[0-9a-f]+$/i);

  const parsed = parseTransaction(response.data.rawTransaction);
  assert.equal(parsed.type, 'eip1559');
  assert.equal(parsed.chainId, tx.chainId);
  assert.equal(parsed.nonce, tx.nonce);
  assert.equal(parsed.gas, BigInt(tx.gas));
  assert.equal(parsed.maxFeePerGas, BigInt(tx.maxFeePerGas));
  assert.equal(parsed.maxPriorityFeePerGas, BigInt(tx.maxPriorityFeePerGas));

  const sender = await recoverTransactionAddress({
    serializedTransaction: response.data.rawTransaction,
  });
  assert.ok(isAddressEqual(sender, expectedAccount5.address));
});

test('signTransaction returns ACCOUNT_NOT_FOUND for unknown accounts', async () => {
  const response = await plugin.signTransaction({
    ...options(),
    accountId: 'missing-account',
    tx: {
      chainId: 31337,
      to: null,
      data: '0x',
      value: '0x0',
      nonce: 0,
      gas: '0x5208',
      maxFeePerGas: '0x3b9aca00',
      maxPriorityFeePerGas: '0x05f5e100',
    },
  });

  assert.deepEqual(response, {
    success: false,
    error: {
      code: 'ACCOUNT_NOT_FOUND',
      message: 'No usable key for account missing-account',
    },
  });
});

test('getSupportedChains still returns chains from the fixture config', () => {
  const response = plugin.getSupportedChains(options());

  assert.equal(response.success, true);
  assert.deepEqual(response.data.chains, [
    {
      chainId: 31337,
      url: 'http://127.0.0.1:8545/fixture',
      label: 'Anvil',
    },
  ]);
});
