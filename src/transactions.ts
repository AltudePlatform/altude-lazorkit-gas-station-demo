import { LazorKitClient, deserializeDeferredPayload } from '@lazorkit/sdk-legacy'
import { ACCOUNT_SIZE, AuthorityType, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction,
  createInitializeAccount3Instruction, createSetAuthorityInstruction, createTransferCheckedInstruction,
  getAccount, getAssociatedTokenAddressSync, getMint } from '@solana/spl-token'
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction,
  TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js'
import { Buffer } from 'buffer'

import { LAZORKIT } from './swap-wire'
const JUPITER = new PublicKey('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4')
const MAX_WIRE_BYTES = 1232

export type FundingWallet = {
  isPhantom?: boolean
  publicKey?: PublicKey | null
  connect(): Promise<{ publicKey: PublicKey }>
  signTransaction(transaction: Transaction): Promise<Transaction>
}

export function parseAmount(amount: string, decimals: number) {
  const match = /^(0|[1-9]\d{0,19})(?:\.(\d{1,20}))?$/.exec(amount.trim())
  if (!match || (match[2]?.length ?? 0) > decimals) throw new Error(`Enter a positive amount with at most ${decimals} decimals.`)
  const value = BigInt(match[1] + (match[2] ?? '').padEnd(decimals, '0'))
  if (value === 0n || value > 0xffffffffffffffffn) throw new Error('The transfer amount is out of range.')
  return value
}

export function createAccountInstructions(payer: PublicKey, owner: PublicKey, account: PublicKey, mint: PublicKey, rent: number) {
  return [
    SystemProgram.createAccount({ fromPubkey: payer, newAccountPubkey: account, lamports: rent, space: ACCOUNT_SIZE, programId: TOKEN_PROGRAM_ID }),
    createInitializeAccount3Instruction(account, mint, owner),
    createSetAuthorityInstruction(account, owner, AuthorityType.CloseAccount, payer),
  ]
}

export function sendInstructions(payer: PublicKey, owner: PublicKey, source: PublicKey, mint: PublicKey, vault: PublicKey, amount: bigint, decimals: number, createDestination: boolean) {
  const destination = getAssociatedTokenAddressSync(mint, vault, true)
  return [
    ...(createDestination ? [createAssociatedTokenAccountIdempotentInstruction(payer, destination, vault, mint)] : []),
    createTransferCheckedInstruction(source, mint, destination, owner, amount, decimals),
  ]
}

async function signSponsored(connection: Connection, payer: PublicKey, owner: PublicKey, wallet: FundingWallet, instructions: TransactionInstruction[], newAccount?: Keypair) {
  if (!wallet.publicKey?.equals(owner)) throw new Error('The test signer changed. Reconnect it before continuing.')
  if (owner.equals(payer)) throw new Error('The test signer must not be Altude’s fee payer.')
  const { blockhash } = await connection.getLatestBlockhash('confirmed')
  const transaction = new Transaction({ feePayer: payer, recentBlockhash: blockhash }).add(...instructions)
  const message = transaction.serializeMessage()
  newAccount && transaction.partialSign(newAccount)
  const signed = await wallet.signTransaction(transaction)
  if (!message.equals(signed.serializeMessage())) throw new Error('The wallet changed the transaction message; nothing was submitted.')
  if (!signed.signatures.find(signature => signature.publicKey.equals(owner))?.signature) throw new Error('The test signer did not sign the transaction.')
  newAccount && signed.partialSign(newAccount)
  return signed.serialize({ requireAllSignatures: false }).toString('base64')
}

export async function buildCreate(connection: Connection, payer: PublicKey, owner: PublicKey, wallet: FundingWallet, mint: PublicKey) {
  await getMint(connection, mint)
  const rent = await connection.getMinimumBalanceForRentExemption(ACCOUNT_SIZE)
  const account = Keypair.generate()
  const wire = await signSponsored(connection, payer, owner, wallet, createAccountInstructions(payer, owner, account.publicKey, mint, rent), account)
  return { wire, address: account.publicKey.toBase58() }
}

export async function buildSend(connection: Connection, payer: PublicKey, owner: PublicKey, wallet: FundingWallet, source: PublicKey, mint: PublicKey, vault: PublicKey, amount: string) {
  const destination = getAssociatedTokenAddressSync(mint, vault, true)
  if (source.equals(destination) || vault.equals(payer)) throw new Error('Choose a distinct Lazorkit recipient, not the source or fee payer.')
  const [mintState, sourceState, destinationState] = await Promise.all([
    getMint(connection, mint), getAccount(connection, source), connection.getAccountInfo(destination),
  ])
  const units = parseAmount(amount, mintState.decimals)
  if (!sourceState.owner.equals(owner) || !sourceState.mint.equals(mint)) throw new Error('The source must belong to the connected test signer and match the test mint.')
  if (units > sourceState.amount) throw new Error('Fund the source token account before sending this amount.')
  return signSponsored(connection, payer, owner, wallet,
    sendInstructions(payer, owner, source, mint, vault, units, mintState.decimals, !destinationState))
}

export function buildVaultSolTransfer(vault: PublicKey, recipient: PublicKey, amount: string) {
  if (vault.equals(recipient)) throw new Error('Choose a recipient other than the connected vault.')
  return SystemProgram.transfer({ fromPubkey: vault, toPubkey: recipient, lamports: parseAmount(amount, 9) })
}

export async function buildVaultTransfer(connection: Connection, vault: PublicKey, recipient: PublicKey, mint: PublicKey, amount: string) {
  const source = getAssociatedTokenAddressSync(mint, vault, true)
  const destination = getAssociatedTokenAddressSync(mint, recipient, true)
  if (source.equals(destination)) throw new Error('Choose a recipient other than the connected vault.')
  const [mintState, sourceState, destinationState] = await Promise.all([
    getMint(connection, mint), getAccount(connection, source), getAccount(connection, destination),
  ])
  const units = parseAmount(amount, mintState.decimals)
  if (!sourceState.owner.equals(vault) || !sourceState.mint.equals(mint) ||
    !destinationState.owner.equals(recipient) || !destinationState.mint.equals(mint)) {
    throw new Error('Both associated token accounts must match the selected mint and owner.')
  }
  if (units > sourceState.amount) throw new Error('Fund the Lazorkit vault before sending this amount.')
  return createTransferCheckedInstruction(source, mint, destination, vault, units, mintState.decimals)
}

export function lookupKeys(text: string) {
  const values = text.trim().split(/[\s,]+/).filter(Boolean)
  if (values.length > 16 || new Set(values).size !== values.length) throw new Error('Enter no more than 16 distinct lookup table addresses.')
  return values.map(value => new PublicKey(value))
}

export function parseJupiterInstructions(text: string, vault: PublicKey) {
  const { swapInstruction: ix, addressLookupTableAddresses } = JSON.parse(text)
  if (!ix || ix.programId !== JUPITER.toBase58() || typeof ix.data !== 'string' || !Array.isArray(ix.accounts)) {
    throw new Error('Paste a Jupiter swap-instructions JSON response, not a quote or a serialized transaction.')
  }
  const data = Buffer.from(ix.data, 'base64')
  const accounts = ix.accounts as Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>
  if (data.length !== 35 || data.subarray(0, 8).toString('hex') !== 'e517cb977ae3ad2a' ||
    data.readUInt32LE(8) !== 1 || data[13] !== 100 || data[14] !== 0 || data[15] !== 1 ||
    accounts.length !== (data[12] === 40 ? 28 : data[12] === 156 ? 30 : -1) ||
    accounts[1]?.pubkey !== vault.toBase58() || accounts.some(key => typeof key.isSigner !== 'boolean' ||
      typeof key.isWritable !== 'boolean' || (key.isSigner && key.pubkey !== vault.toBase58()))) {
    throw new Error('This probe supports the reviewed single-step Raydium CLMM v2 or Byreal v3 route for your connected vault.')
  }
  const tables = addressLookupTableAddresses ?? []
  if (!Array.isArray(tables) || tables.some(value => typeof value !== 'string')) throw new Error('Invalid Jupiter lookup table address list.')
  return {
    tables: lookupKeys(tables.join(' ')),
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }),
      new TransactionInstruction({ programId: JUPITER, data,
        keys: accounts.map(key => ({ pubkey: new PublicKey(key.pubkey), isSigner: key.isSigner, isWritable: key.isWritable })) })],
  }
}

export async function buildSwapProbe(connection: Connection, payer: PublicKey, wallet: PublicKey, serialized: string, tables: PublicKey[]) {
  if (JSON.parse(serialized)?.version !== undefined) throw new Error('Altude’s reviewed probe is for Lazorkit v1, not v2.')
  const payload = deserializeDeferredPayload(serialized)
  if (!payload.walletPda.equals(wallet)) throw new Error('The deferred authorization is not for the connected Lazorkit wallet.')
  const [state, slot, lookups] = await Promise.all([
    connection.getAccountInfo(payload.deferredExecPda, 'finalized'), connection.getSlot('finalized'),
    Promise.all(tables.map(table => connection.getAddressLookupTable(table, { commitment: 'finalized' }))),
  ])
  if (!state?.owner.equals(LAZORKIT) || state.data.length !== 176 || state.data[0] !== 4 || state.data[1] !== 1 ||
    !new PublicKey(state.data.subarray(72, 104)).equals(wallet)) throw new Error('No matching finalized v1 authorization. Wait for finality or authorize again.')
  if (state.data.readBigUInt64LE(168) <= BigInt(slot)) throw new Error('This authorization has expired. Request a fresh one.')
  const refundDestination = new PublicKey(state.data.subarray(136, 168))
  const { instructions } = await new LazorKitClient(connection, LAZORKIT).executeDeferredFromPayload({
    payer, deferredPayload: payload, refundDestination,
  })
  // The Altude validation-only contract accepts ExecuteDeferred, not fee-record registration.
  const execute = instructions.filter(instruction => instruction.programId.equals(LAZORKIT) && instruction.data[0] === 7)
  if (execute.length !== 1) throw new Error('The SDK did not produce one Lazorkit v1 ExecuteDeferred instruction.')
  const lookupAccounts = lookups.map((result, index) => {
    if (!result.value?.isActive()) throw new Error(`Lookup table ${tables[index]} is missing or inactive.`)
    return result.value
  })
  const { blockhash } = await connection.getLatestBlockhash('confirmed')
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: execute }).compileToV0Message(lookupAccounts)
  if (message.header.numRequiredSignatures !== 1 || !message.staticAccountKeys[0].equals(payer)) throw new Error('The probe must have only Altude’s fee-payer signature slot.')
  const wire = new VersionedTransaction(message).serialize()
  if (wire.length > MAX_WIRE_BYTES) throw new Error('The transaction is too large; provide the route lookup tables.')
  return Buffer.from(wire).toString('base64')
}
