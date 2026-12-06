import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LazorKitClient, serializeDeferredPayload } from '@lazorkit/sdk-legacy'
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, decodeInitializeAccount3Instruction,
  decodeSetAuthorityInstruction, decodeTransferCheckedInstruction, AuthorityType } from '@solana/spl-token'
import { Keypair, PublicKey, SystemInstruction, Transaction, TransactionMessage, VersionedTransaction, type Connection } from '@solana/web3.js'
import { classifyReply } from '../src/api'
import { buildCreate, buildSend, buildSwapProbe, buildVaultSolTransfer, buildVaultTransfer, parseAmount } from '../src/transactions'
import { assertUnsignedSwapProbe, LAZORKIT } from '../src/swap-wire'

const payer = Keypair.generate()
const owner = Keypair.generate()
const vault = PublicKey.findProgramAddressSync([Buffer.from('test-vault')], LAZORKIT)[0]
const mint = Keypair.generate().publicKey
const source = Keypair.generate().publicKey
const blockhash = Keypair.generate().publicKey.toBase58()
const mintData = Buffer.alloc(82)
mintData[44] = 6
mintData[45] = 1
const sourceData = Buffer.alloc(165)
mint.toBuffer().copy(sourceData)
owner.publicKey.toBuffer().copy(sourceData, 32)
sourceData.writeBigUInt64LE(5_000_000n, 64)
sourceData[108] = 1
const fundedRpc = {
  getAccountInfo: async (key: PublicKey) => key.equals(mint) ? { owner: TOKEN_PROGRAM_ID, data: mintData }
    : key.equals(source) ? { owner: TOKEN_PROGRAM_ID, data: sourceData } : null,
  getLatestBlockhash: async () => ({ blockhash }),
  getMinimumBalanceForRentExemption: async () => 2_039_280,
} as unknown as Connection
const funding = {
  publicKey: owner.publicKey,
  async connect() { return { publicKey: owner.publicKey } },
  async signTransaction(transaction: Transaction) {
    // Rebuild as an adapter that does not retain the account's existing signature.
    const signed = Transaction.from(transaction.serialize({ requireAllSignatures: false }))
    signed.signatures.forEach(signature => { signature.signature = null })
    signed.partialSign(owner)
    return signed
  },
}

test('account creation leaves only Altude unsigned, with owner and close authority distinct', async () => {
  const created = await buildCreate(fundedRpc, payer.publicKey, owner.publicKey, funding, mint)
  const tx = Transaction.from(Buffer.from(created.wire, 'base64'))
  assert.ok(tx.verifySignatures(false))
  assert.equal(tx.signatures.filter(signature => !signature.signature).length, 1)
  assert.equal(tx.signatures[0].publicKey.toBase58(), payer.publicKey.toBase58())
  const initialize = decodeInitializeAccount3Instruction(tx.instructions[1])
  assert.equal(initialize.keys.account.pubkey.toBase58(), created.address)
  assert.ok(initialize.data.owner.equals(owner.publicKey))
  const close = decodeSetAuthorityInstruction(tx.instructions[2])
  assert.equal(close.data.authorityType, AuthorityType.CloseAccount)
  assert.ok(close.data.newAuthority?.equals(payer.publicKey))
})

test('send creates only the vault ATA and transfers the exact amount from the funded source', async () => {
  const wire = await buildSend(fundedRpc, payer.publicKey, owner.publicKey, funding, source, mint, vault, '0.125')
  const tx = Transaction.from(Buffer.from(wire, 'base64'))
  const transfer = decodeTransferCheckedInstruction(tx.instructions[1])
  assert.equal(transfer.data.amount, 125_000n)
  assert.ok(transfer.keys.source.pubkey.equals(source))
  assert.ok(transfer.keys.destination.pubkey.equals(getAssociatedTokenAddressSync(mint, vault, true)))
  assert.ok(tx.verifySignatures(false))
  await assert.rejects(buildSend(fundedRpc, payer.publicKey, owner.publicKey, funding, source, mint, vault, '5.01'), /Fund the source/)
  assert.throws(() => parseAmount('1e-3', 6), /positive amount/)
})

test('vault send uses the vault as SPL authority and its funded canonical source', async () => {
  const from = getAssociatedTokenAddressSync(mint, vault, true)
  const to = getAssociatedTokenAddressSync(mint, owner.publicKey)
  const fromData = Buffer.from(sourceData)
  vault.toBuffer().copy(fromData, 32)
  const connection = { getAccountInfo: async (key: PublicKey) => ({ owner: TOKEN_PROGRAM_ID,
    data: key.equals(mint) ? mintData : key.equals(from) ? fromData : sourceData }) } as unknown as Connection
  const send = decodeTransferCheckedInstruction(await buildVaultTransfer(connection, vault, owner.publicKey, mint, '0.01'))
  assert.ok(send.keys.source.pubkey.equals(from))
  assert.ok(send.keys.destination.pubkey.equals(to))
  assert.ok(send.keys.owner.pubkey.equals(vault))
  assert.equal(send.data.amount, 10_000n)
  await assert.rejects(buildVaultTransfer(connection, vault, owner.publicKey, mint, '5.01'), /Fund the Lazorkit vault/)
})

test('native vault send passes a regular SOL transfer to Lazorkit', () => {
  const ix = buildVaultSolTransfer(vault, owner.publicKey, '0.001')
  assert.deepEqual(SystemInstruction.decodeTransfer(ix), {
    fromPubkey: vault, toPubkey: owner.publicKey, lamports: 1_000_000n,
  })
  assert.throws(() => buildVaultSolTransfer(vault, vault, '0.001'), /recipient/)
  assert.throws(() => buildVaultSolTransfer(vault, owner.publicKey, '0.0000000001'), /9 decimals/)
})

test('swap probe uses the finalized refund address and fresh blockhash without a payer signature', async () => {
  const wallet = Keypair.generate().publicKey
  const deferred = Keypair.generate().publicKey
  const refund = Keypair.generate().publicKey
  const auth = Buffer.alloc(176)
  auth[0] = 4
  auth[1] = 1
  wallet.toBuffer().copy(auth, 72)
  refund.toBuffer().copy(auth, 136)
  auth.writeBigUInt64LE(200n, 168)
  const config = Buffer.alloc(88)
  config[0] = 5
  config[3] = 1
  config[4] = 1
  const connection = {
    getAccountInfo: async (key: PublicKey) => key.equals(deferred) ? { owner: LAZORKIT, data: auth }
      : key.equals(configKey) ? { owner: LAZORKIT, data: config } : null,
    getSlot: async () => 100,
    getLatestBlockhash: async () => ({ blockhash }),
  } as unknown as Connection
  const [configKey] = new LazorKitClient(connection, LAZORKIT).findProtocolConfig()
  const payload = serializeDeferredPayload({ walletPda: wallet, deferredExecPda: deferred, compactInstructions: [], remainingAccounts: [] })
  const wire = Buffer.from(await buildSwapProbe(connection, payer.publicKey, wallet, payload, []), 'base64')
  const tx = VersionedTransaction.deserialize(wire)
  const [instruction] = TransactionMessage.decompile(tx.message).instructions
  assert.equal(tx.message.recentBlockhash, blockhash)
  assert.ok(instruction.keys[4].pubkey.equals(refund))
  assertUnsignedSwapProbe(wire, payer.publicKey)
  tx.sign([payer])
  assert.throws(() => assertUnsignedSwapProbe(tx.serialize(), payer.publicKey), /unsigned/)
  auth.writeBigUInt64LE(99n, 168)
  await assert.rejects(buildSwapProbe(connection, payer.publicKey, wallet, payload, []), /expired/)
})

test('only the exact unsigned swap response is a passed validation probe', () => {
  assert.equal(classifyReply('swap', 400, { Errors: [{ Code: 'lazorkit_fee_risk_unapproved' }] }).kind, 'expected')
  assert.equal(classifyReply('swap', 200, {}).kind, 'error')
  assert.equal(classifyReply('swap', 400, { Errors: [{ Code: 'lazorkit_rpc_timeout' }] }).kind, 'error')
  assert.equal(classifyReply('send', 200, { Status: 'Queued', Signature: '2'.repeat(88) }).kind, 'queued')
  assert.equal(classifyReply('create', 200, { Status: 'Failed', Signature: '2'.repeat(88) }).kind, 'error')
})
