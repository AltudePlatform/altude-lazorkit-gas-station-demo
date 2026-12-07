import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { Keypair, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js'
import { createDemoProxy } from '../server/proxy'
import { LAZORKIT } from '../src/swap-wire'

const feePayer = Keypair.generate().publicKey
const apiKey = 'synthetic-key-do-not-publish'
const token = 'synthetic.rpc.jwt'
const rpcUrl = 'https://rpc.example.test/'

test('local proxy binds writes, preserves rejection codes and keeps credentials out of the browser', async () => {
  let clusterId = 7
  let network = 'MainNet'
  let unavailable = false
  const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = []
  const upstream: typeof fetch = async (input, init) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? '{}'))
    calls.push({ url, headers: new Headers(init?.headers), body })
    if (url.endsWith('/config')) return Response.json({ FeePayer: feePayer.toBase58(), SolanaClusterId: clusterId,
      RpcEnvironment: network, RpcUrl: rpcUrl, Token: token, TokenExpiration: new Date(Date.now() + 60_000).toISOString() })
    if (url === rpcUrl) return Response.json({ jsonrpc: '2.0', id: 1, result: 123 })
    if (url.endsWith('/swap')) return Response.json({ Errors: [{ Code: 'lazorkit_fee_risk_unapproved' }] }, { status: 400 })
    if (url.endsWith('/api/kora') && unavailable) return new Response('<html>unavailable</html>', { status: 503 })
    if (url.endsWith('/api/kora') && !Object.hasOwn(body, 'id')) return new Response(null, { status: 204 })
    if (url.endsWith('/api/kora')) return Response.json({ jsonrpc: '2.0', id: 1, result: {
      signer_address: feePayer.toBase58(), payment_address: feePayer.toBase58(),
    } })
    return Response.json({ Signature: '2'.repeat(88), Status: 'Queued' })
  }
  const proxy = createDemoProxy(apiKey, upstream)
  const server = createServer((req, res) => void proxy(req, res, () => { res.writeHead(404).end() }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/demo`
  const headers = { 'X-Altude-Demo': '1', 'Content-Type': 'application/json' }
  const post = (path: string, value: unknown, origin?: string) => fetch(`${base}/${path}`, {
    method: 'POST', headers: { ...headers, ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(value),
  })
  try {
    const config = await (await fetch(`${base}/config`, { headers })).json()
    assert.deepEqual(config, { clusterId: 7, network: 'mainnet', feePayer: feePayer.toBase58() })
    assert.equal(calls[0].headers.get('X-API-Key'), apiKey)
    assert.equal((await post('rpc?cluster=7', { jsonrpc: '2.0', id: 1, method: 'getSlot' })).status, 200)
    assert.equal(calls.at(-1)?.headers.get('Authorization'), `Bearer ${token}`)
    assert.equal(calls.at(-1)?.headers.has('X-API-Key'), false)
    assert.equal((await post('rpc?cluster=7', { jsonrpc: '2.0', method: 'sendTransaction' })).status, 400)
    const request = { ...config, wire: 'AQ==' }
    assert.equal((await post('create', request, 'https://unrelated.example')).status, 403)
    const wrongScheme = new URL(base)
    wrongScheme.protocol = 'https:'
    assert.equal((await post('create', request, wrongScheme.origin)).status, 403)
    for (const [action, endpoint] of [['create', '/api/Account/create/cluster-bound'], ['send', '/api/Transaction/send/cluster-bound']]) {
      assert.equal((await post(action, request)).status, 200)
      assert.ok(calls.at(-1)?.url.endsWith(endpoint))
      assert.deepEqual(calls.at(-1)?.body, { SignedTransaction: 'AQ==', ExpectedSolanaClusterId: 7 })
    }
    assert.equal((await post('swap', request)).status, 400)
    const wire = new VersionedTransaction(new TransactionMessage({ payerKey: feePayer, recentBlockhash: Keypair.generate().publicKey.toBase58(),
      instructions: [new TransactionInstruction({ programId: LAZORKIT, keys: [], data: Buffer.from([7]) })] }).compileToV0Message()).serialize()
    const swap = await post('swap', { ...request, wire: Buffer.from(wire).toString('base64') })
    assert.equal(swap.status, 400)
    assert.deepEqual(await swap.json(), { Errors: [{ Code: 'lazorkit_fee_risk_unapproved' }] })
    assert.equal('ExpectedSolanaClusterId' in (calls.at(-1)?.body ?? {}), false)
    const paymaster = 'kora?cluster=7&payer=' + feePayer.toBase58()
    const discovery = { jsonrpc: '2.0', id: 1, method: 'getPayerSigner', params: [] }
    const sdkRequest = (path: string, body: unknown) => fetch(base + '/' + path, { method: 'POST',
      headers: { 'x-api-key': 'local-demo', 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    assert.equal((await sdkRequest(paymaster, discovery)).status, 409)
    network = 'DevNet'
    assert.equal((await sdkRequest(paymaster, { ...discovery, method: 'signTransaction' })).status, 400)
    assert.equal((await sdkRequest('kora?cluster=8&payer=' + feePayer.toBase58(), discovery)).status, 409)
    const discovered = await sdkRequest(paymaster, discovery)
    assert.equal(discovered.status, 200)
    assert.deepEqual((await discovered.json()).result, { signer_address: feePayer.toBase58(), payment_address: feePayer.toBase58() })
    assert.equal(calls.at(-1)?.url, 'https://api.altude.so/api/kora')
    assert.equal(calls.at(-1)?.headers.get('X-API-Key'), apiKey)
    assert.deepEqual(calls.at(-1)?.body, discovery)
    const notification = { jsonrpc: '2.0', method: 'getBlockhash', params: [] }
    const empty = await sdkRequest(paymaster, notification)
    assert.equal(empty.status, 204)
    assert.equal(await empty.text(), '')
    assert.deepEqual(calls.at(-1)?.body, notification)
    unavailable = true
    const failed = await sdkRequest(paymaster, { ...discovery, method: 'signAndSendTransaction', params: { transaction: 'AQ==' } })
    assert.equal(failed.status, 503)
    assert.match((await failed.json()).Message, /signAndSendTransaction.*HTTP 503.*outcome may be unknown/)
    clusterId = 9
    assert.equal((await post('send', request)).status, 409)
    assert.ok(calls.at(-1)?.url.endsWith('/config'))
  } finally { server.close() }
})
