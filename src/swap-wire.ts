import { PublicKey, VersionedTransaction } from '@solana/web3.js'

export const LAZORKIT = new PublicKey('LazorjRFNavitUaBu5m3WaNPjU1maipvSW2rZfAFAKi')

// This console does not pass direct-Jupiter or signed swap wires through to production.
export function assertUnsignedSwapProbe(wire: Uint8Array, feePayer: PublicKey) {
  const transaction = VersionedTransaction.deserialize(wire)
  const { message, signatures } = transaction
  const ix = message.compiledInstructions[0]
  if (transaction.version !== 0 || message.header.numRequiredSignatures !== 1 ||
    message.header.numReadonlySignedAccounts !== 0 || !message.staticAccountKeys[0]?.equals(feePayer) ||
    signatures.length !== 1 || signatures[0].some(byte => byte !== 0) ||
    message.compiledInstructions.length !== 1 || !ix || ix.data[0] !== 7 ||
    !message.staticAccountKeys[ix.programIdIndex]?.equals(LAZORKIT)) {
    throw new Error('Expected one unsigned Lazorkit v1 ExecuteDeferred instruction with Altude as fee payer.')
  }
}
