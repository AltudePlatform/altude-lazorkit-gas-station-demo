import type { IncomingMessage, ServerResponse } from 'node:http'
import { TLSSocket } from 'node:tls'
import { AltudeKoraClient, isKoraRequest } from '@altude/gasstation'
import { PublicKey } from '@solana/web3.js'
import { assertUnsignedSwapProbe } from '../src/swap-wire'

const API = 'https://api.altude.so'
const base64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const rpcMethods: Record<string, true> = {
  getAccountInfo: true, getBalance: true, getBlockHeight: true, getEpochInfo: true, getGenesisHash: true,
  getLatestBlockhash: true, getMinimumBalanceForRentExemption: true, getMultipleAccounts: true,
  getProgramAccounts: true, getSignatureStatuses: true, getSignaturesForAddress: true, getSlot: true,
  getTokenAccountBalance: true, getTokenAccountsByOwner: true, getTransaction: true, isBlockhashValid: true, simulateTransaction: true,
}
const submission: Record<string, string> = {
  '/demo/create': '/api/Account/create/cluster-bound',
  '/demo/send': '/api/Transaction/send/cluster-bound',
  '/demo/swap': '/api/Transaction/swap',
}

interface ClusterCredentials {
  rpcUrl: string
  token: string
  expires: number
  clusterId: number
  network: 'mainnet' | 'devnet'
  feePayer: string
  loaded: number
}

class ProxyError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

async function jsonBody(req: IncomingMessage) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new ProxyError(415, 'Expected application/json.')
  }
  let body = ''
  req.setEncoding('utf8')
  for await (const chunk of req) {
    body += chunk
    if (body.length > 65_536) {
      req.resume()
      throw new ProxyError(413, 'Request is too large.')
    }
  }
  try { return JSON.parse(body) } catch { throw new ProxyError(400, 'Invalid JSON.') }
}

function reply(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(data))
}

function isLoopback(req: IncomingMessage) {
  const scheme = req.socket instanceof TLSSocket && req.socket.encrypted ? 'https' : 'http'
  const host = req.headers[':authority'] ?? req.headers.host
  return typeof host === 'string' && /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host) &&
    (!req.headers.origin || req.headers.origin === `${scheme}://${host}`) &&
    req.headers['sec-fetch-site'] !== 'cross-site'
}

export function createDemoProxy(apiKey: string, upstream: typeof fetch = fetch) {
  const kora = new AltudeKoraClient({ apiKey, fetch: upstream })
  async function call(url: string, init?: RequestInit) {
    return upstream(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15_000) })
  }

  async function config(): Promise<ClusterCredentials> {
    if (!apiKey) throw new ProxyError(503, 'Set ALTUDE_API_KEY in .env.local and restart the demo.')
    const response = await call(`${API}/api/Transaction/config`, { headers: { 'X-API-Key': apiKey } })
    if (!response.ok) throw new ProxyError(response.status, 'Altude rejected transaction config. Check the test key and its cluster.')
    const data = await response.json()
    const rpc = URL.parse(data.RpcUrl ?? '')
    const expires = Date.parse(data.TokenExpiration)
    const clusterName = String(data.RpcEnvironment).trim().toLowerCase()
    const network = clusterName === 'mainnet' || clusterName === 'mainnet-beta' ? 'mainnet' : clusterName === 'devnet' ? 'devnet' : null
    if (!rpc || rpc.protocol !== 'https:' || !network || !Number.isSafeInteger(data.SolanaClusterId) ||
      data.SolanaClusterId < 1 || typeof data.Token !== 'string' || !data.Token.includes('.') ||
      !(expires > Date.now()) || typeof data.FeePayer !== 'string' || !data.FeePayer) {
      throw new ProxyError(502, 'Production config did not return a usable cluster ID, RPC connection, or fee payer. No fallback is used.')
    }
    return { rpcUrl: rpc.href, token: data.Token as string, expires,
      clusterId: data.SolanaClusterId as number, network, feePayer: data.FeePayer as string, loaded: Date.now() }
  }
  let cached: ClusterCredentials | undefined
  let pending: Promise<ClusterCredentials> | undefined
  async function getConfig(fresh: boolean) {
    const now = Date.now()
    if (!fresh && cached && now < Math.min(cached.loaded + 20_000, cached.expires - 5_000)) return cached
    return pending ??= config().then(value => cached = value).finally(() => { pending = undefined })
  }

  return async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (!url.pathname.startsWith('/demo/')) return next()
    try {
      if (!isLoopback(req)) throw new ProxyError(403, 'The demo proxy is localhost only.')
      if (url.pathname !== '/demo/rpc' &&
        !(url.pathname === '/demo/kora' && req.headers['x-api-key'] === 'local-demo') &&
        req.headers['x-altude-demo'] !== '1') {
        throw new ProxyError(403, 'Missing the local demo request header.')
      }
      if (url.pathname === '/demo/config' && req.method === 'GET') {
        const { clusterId, network, feePayer } = await getConfig(true)
        return reply(res, 200, { clusterId, network, feePayer })
      }
      if (url.pathname === '/demo/rpc' && req.method === 'POST') {
        const body = await jsonBody(req)
        if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string' || !Object.hasOwn(rpcMethods, body.method)) {
          throw new ProxyError(400, 'RPC method is not enabled in the demo.')
        }
        const binding = await getConfig(false)
        if (url.searchParams.get('cluster') !== String(binding.clusterId)) {
          throw new ProxyError(409, 'The key’s cluster changed. Reconnect Altude before continuing.')
        }
        const response = await call(binding.rpcUrl, { method: 'POST', headers: {
          'Content-Type': 'application/json', Authorization: `Bearer ${binding.token}`,
        }, body: JSON.stringify(body) })
        if (response.status === 401 || response.status === 403) cached = undefined
        res.writeHead(response.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        return res.end((await response.text()).replaceAll(binding.token, '[redacted]'))
      }
      if (url.pathname === '/demo/kora' && req.method === 'POST') {
        const body = await jsonBody(req)
        if (!isKoraRequest(body)) {
          throw new ProxyError(400, 'Unsupported Lazorkit paymaster request.')
        }
        let binding: ClusterCredentials
        try { binding = await getConfig(true) } catch (error) {
          if (error instanceof ProxyError) throw error
          throw new ProxyError(502, `Altude transaction config could not be read before ${body.method}; the paymaster request was not forwarded.`)
        }
        if (binding.network !== 'devnet' || url.searchParams.get('cluster') !== String(binding.clusterId) ||
          url.searchParams.get('payer') !== binding.feePayer) {
          throw new ProxyError(409, 'Devnet cluster or payer changed. Reconnect Altude before continuing.')
        }
        const failure = body.method === 'signAndSendTransaction'
          ? 'Check Devnet before trying again; the submission outcome may be unknown.'
          : 'No transaction was submitted by this request.'
        let response: Response
        let text: string
        try {
          response = await kora.request(body, AbortSignal.timeout(15_000))
          if (response.status === 204) {
            res.writeHead(204, { 'Cache-Control': 'no-store' })
            return res.end()
          }
          if (response.status === 404) throw new ProxyError(404, 'Altude Devnet paymaster is disabled or this key is not enrolled.')
          text = (await response.text()).replaceAll(apiKey, '[redacted]').replaceAll(binding.token, '[redacted]')
        } catch (error) {
          if (error instanceof ProxyError) throw error
          throw new ProxyError(502, `Altude paymaster ${body.method} did not return a readable response. ${failure}`)
        }
        let envelope
        try { envelope = JSON.parse(text) } catch {
          throw new ProxyError(response.ok ? 502 : response.status, `Altude paymaster ${body.method} returned HTTP ${response.status} without JSON. ${failure}`)
        }
        if (body.method === 'getPayerSigner' && envelope.result &&
          (envelope.result.signer_address !== binding.feePayer || envelope.result.payment_address !== binding.feePayer)) {
          throw new ProxyError(409, 'The paymaster returned an unexpected payer.')
        }
        return reply(res, response.status, envelope)
      }
      const target = Object.hasOwn(submission, url.pathname) ? submission[url.pathname] : undefined
      if (!target || req.method !== 'POST') throw new ProxyError(404, 'Unknown demo route.')
      const body = await jsonBody(req)
      const binding = await getConfig(true)
      if (body?.clusterId !== binding.clusterId || body?.feePayer !== binding.feePayer) {
        throw new ProxyError(409, 'The cluster or fee payer changed. Reconnect and rebuild the transaction.')
      }
      if (typeof body.wire !== 'string' || !body.wire || body.wire.length > 1_644 || !base64.test(body.wire) ||
        Buffer.from(body.wire, 'base64').length > 1_232) {
        throw new ProxyError(400, 'Expected a base64 Solana transaction no larger than 1232 bytes.')
      }
      if (url.pathname === '/demo/swap') {
        if (binding.network !== 'mainnet') throw new ProxyError(400, 'The supported Lazorkit swap probe is mainnet only.')
        try { assertUnsignedSwapProbe(Buffer.from(body.wire, 'base64'), new PublicKey(binding.feePayer)) } catch {
          throw new ProxyError(400, 'Only an unsigned Lazorkit v1 deferred probe can use the swap route.')
        }
      }
      let response: Response
      try {
        response = await call(`${API}${target}`, { method: 'POST', headers: {
          'X-API-Key': apiKey, 'Content-Type': 'application/json',
        }, body: JSON.stringify({ SignedTransaction: body.wire,
          ...(url.pathname === '/demo/swap' ? {} : { ExpectedSolanaClusterId: binding.clusterId }) }) })
      } catch {
        throw new ProxyError(502, 'Submission outcome is unknown. Check the chain before retrying; the demo did not retry.')
      }
      const text = (await response.text()).replaceAll(apiKey, '[redacted]').replaceAll(binding.token, '[redacted]')
      res.writeHead(response.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      try { return res.end(JSON.stringify(JSON.parse(text))) } catch {
        return res.end(JSON.stringify({ Message: 'Altude did not return a JSON result. Verify the operation before retrying.' }))
      }
    } catch (error) {
      if (!res.headersSent) reply(res, error instanceof ProxyError ? error.status : 502,
        { Message: error instanceof ProxyError ? error.message : 'The configured upstream could not be reached. No retry was attempted.' })
      else res.end()
    }
  }
}
