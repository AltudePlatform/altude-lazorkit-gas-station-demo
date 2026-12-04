import { PublicKey } from '@solana/web3.js'

export interface Binding {
  clusterId: number
  network: 'mainnet' | 'devnet'
  feePayer: string
}

export type Operation = 'create' | 'send' | 'swap'
export interface Outcome {
  kind: 'queued' | 'expected' | 'error'
  status: number
  message: string
  signature?: string
}

type ErrorDetail = { Code?: string; Message?: string }
type ApiReply = { Error?: string; Message?: string; Signature?: string; Status?: string; IsValid?: boolean; Errors?: ErrorDetail[] }
const signaturePattern = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/

export function classifyReply(operation: Operation, status: number, reply: ApiReply): Outcome {
  const errors = Array.isArray(reply.Errors) ? reply.Errors : []
  const signature = typeof reply.Signature === 'string' && signaturePattern.test(reply.Signature) ? reply.Signature : undefined
  if (operation === 'swap' && status === 400 && !reply.Signature && errors.length === 1 && errors[0].Code === 'lazorkit_fee_risk_unapproved') {
    return { kind: 'expected', status, message: 'lazorkit_fee_risk_unapproved — validation passed; Altude did not sponsor or relay the swap.' }
  }
  if (operation === 'swap' && (signature || (status < 300 && status >= 200))) {
    return { kind: 'error', status, signature, message: 'Unexpected swap response. Do not retry until you verify the outcome on-chain.' }
  }
  if (status >= 200 && status < 300 && signature && reply.IsValid !== false && !errors.length &&
    !['failed', 'invalid', 'error'].includes(String(reply.Status).toLowerCase())) {
    return { kind: 'queued', status, signature, message: 'Altude returned a signature. Confirm it on-chain before continuing.' }
  }
  return { kind: 'error', status, signature, message: errors.length
    ? errors.map(error => [error.Code, error.Message].filter(Boolean).join(': ')).join('\n')
    : reply.Message ?? reply.Error ?? 'Altude did not confirm submission. Check the outcome before retrying.' }
}

const headers = { 'X-Altude-Demo': '1' }
export async function connectAltude(): Promise<Binding> {
  const response = await fetch('/demo/config', { headers })
  const data = await response.json()
  if (!response.ok) throw new Error(data.Message ?? `Config failed (${response.status}).`)
  if (!Number.isSafeInteger(data.clusterId) || data.clusterId < 1 || !['mainnet', 'devnet'].includes(data.network)) {
    throw new Error('Production returned invalid cluster metadata.')
  }
  return { clusterId: data.clusterId, network: data.network, feePayer: new PublicKey(data.feePayer).toBase58() }
}

export async function submit(operation: Operation, binding: Binding, wire: string): Promise<Outcome> {
  let response: Response
  try {
    response = await fetch(`/demo/${operation}`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ clusterId: binding.clusterId, feePayer: binding.feePayer, wire }),
    })
  } catch {
    throw new Error('Submission outcome is unknown. Check the chain before retrying; the demo did not retry.')
  }
  return classifyReply(operation, response.status, await response.json().catch(() => ({})))
}

export function explorer(signature: string, network: Binding['network']) {
  return `https://explorer.solana.com/tx/${encodeURIComponent(signature)}${network === 'devnet' ? '?cluster=devnet' : ''}`
}
