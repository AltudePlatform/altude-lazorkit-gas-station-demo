import { LazorkitProvider, PaymasterError, useWallet } from '@lazorkit/wallet'
import { Connection, PublicKey } from '@solana/web3.js'
import { useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { connectAltude, explorer, submit, type Binding, type Operation, type Outcome } from './api'
import { buildCreate, buildSend, buildSwapProbe, buildVaultSolTransfer, buildVaultTransfer, lookupKeys, parseJupiterInstructions, type FundingWallet } from './transactions'
import './styles.css'

declare global { interface Window { phantom?: { solana?: FundingWallet } } }
const portal = import.meta.env.VITE_LAZORKIT_PORTAL_URL?.trim() || 'https://portal.lazor.sh'
const paymaster = import.meta.env.VITE_LAZORKIT_PAYMASTER_URL?.trim()
const v1Paymaster = import.meta.env.VITE_LAZORKIT_V1_PAYMASTER_URL?.trim()
const isHttps = (value: string | undefined) => { try { return value && new URL(value).protocol === 'https:' } catch { return false } }
const message = (error: unknown) => error instanceof Error ? error.message : 'The operation failed.'

function App() {
  const [binding, setBinding] = useState<Binding>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function connect() {
    setBusy(true)
    setError('')
    try { setBinding(await connectAltude()) } catch (reason) { setError(message(reason)) }
    finally { setBusy(false) }
  }
  return <main className="console">
    <header className="masthead"><span className="mark" aria-hidden="true">A</span><span>Altude / Gas Station</span><span className="live">Production API</span></header>
    <section className="intro"><p className="eyebrow">Integration console / 01–03</p><h1>Lazorkit<br />relay lab<span>.</span></h1>
      <p>On Devnet, enroll a passkey wallet and send from its vault through Altude. On Mainnet, build a validation-only Lazorkit v1 swap probe.</p></section>
    {!binding ? <section className="panel connection"><div><h2>Connect Altude</h2><p>The local server uses your test API key. It never sends that key to the browser.</p></div>
      <button onClick={connect} disabled={busy}>{busy ? 'Connecting…' : 'Connect production API'}</button>
      {error && <p className="error" role="alert">{error}</p>}</section>
      : <Connected key={`${binding.clusterId}:${binding.feePayer}`} binding={binding} reset={() => setBinding(undefined)} />}
  </main>
}

function Connected({ binding, reset }: { binding: Binding; reset: () => void }) {
  const rpcUrl = new URL(`/demo/rpc?cluster=${binding.clusterId}`, location.origin).href
  const koraUrl = new URL('/demo/kora', location.origin)
  koraUrl.search = new URLSearchParams({ cluster: String(binding.clusterId), payer: binding.feePayer }).toString()
  const devnet = binding.network === 'devnet'
  if (!isHttps(portal) || (!devnet && (!isHttps(paymaster) || (v1Paymaster && !isHttps(v1Paymaster))))) {
    return <section className="panel"><BindingBar binding={binding} reset={reset} /><p role="alert" className="error">Set the Lazorkit HTTPS portal and paymaster URLs in <code>.env.local</code>, then restart the demo.</p></section>
  }
  return <LazorkitProvider rpcUrl={rpcUrl} cluster={binding.network} portalUrl={portal}
    paymasterConfig={devnet ? { paymasterUrl: koraUrl.href, apiKey: 'local-demo' } : { paymasterUrl: paymaster! }}
    v1PaymasterConfig={!devnet && v1Paymaster ? { paymasterUrl: v1Paymaster } : undefined} keyStorage="memory">
    <Operations binding={binding} rpcUrl={rpcUrl} koraUrl={devnet ? koraUrl.href : undefined} reset={reset} />
  </LazorkitProvider>
}

function BindingBar({ binding, reset, disabled = false }: { binding: Binding; reset: () => void; disabled?: boolean }) {
  return <div className="binding"><div><span className="eyebrow">Key-selected cluster</span><strong>{binding.network} / {binding.clusterId}</strong></div>
    <div><span className="eyebrow">Altude fee payer</span><code>{binding.feePayer}</code></div>
    <button className="secondary" onClick={reset} disabled={disabled}>Reset</button></div>
}

function Operations({ binding, rpcUrl, koraUrl, reset }: { binding: Binding; rpcUrl: string; koraUrl?: string; reset: () => void }) {
  const lazor = useWallet()
  const connection = useMemo(() => new Connection(rpcUrl, 'confirmed'), [rpcUrl])
  const payer = useMemo(() => new PublicKey(binding.feePayer), [binding.feePayer])
  const funding = useRef<FundingWallet | undefined>(undefined)
  const inFlight = useRef(false)
  const [owner, setOwner] = useState<PublicKey>()
  const [mint, setMint] = useState('')
  const [source, setSource] = useState('')
  const [amount, setAmount] = useState('')
  const [route, setRoute] = useState('')
  const [recipient, setRecipient] = useState('')
  const [vaultAsset, setVaultAsset] = useState('sol')
  const [vaultAmount, setVaultAmount] = useState('')
  const [vaultSubmission, setVaultSubmission] = useState<{ signature: string; finalized: boolean }>()
  const [payload, setPayload] = useState('')
  const [tables, setTables] = useState('')
  const [authSignature, setAuthSignature] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [records, setRecords] = useState<Array<{ operation: Operation; outcome: Outcome }>>([])
  const vault = lazor.vaultPubkey
  const wallet = lazor.smartWalletPubkey
  const eligible = binding.network === 'mainnet' && lazor.protocolVersion === 1 && !!vault && !!wallet
  const devnet = binding.network === 'devnet'
  const disabled = !!busy || lazor.isConnecting || lazor.isSigning

  async function run(label: string, action: () => Promise<void>) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(label)
    setError('')
    try { await action() } catch (reason) { setError(message(reason)) }
    finally { inFlight.current = false; setBusy('') }
  }
  async function record(operation: Operation, wire: string) {
    const outcome = await submit(operation, binding, wire)
    setRecords(previous => [{ operation, outcome }, ...previous].slice(0, 12))
    return outcome
  }

  return <>
    <section className="panel identity">
      <BindingBar binding={binding} reset={reset} disabled={disabled} />
      <div className="wallets">
        <div><h2>Lazorkit vault</h2><p>{vault ? <>Protocol v{lazor.protocolVersion} <code>{vault.toBase58()}</code></> : devnet ? 'Use a fresh passkey to create a v2 wallet through Altude; an existing passkey may only reconnect.' : 'Connect the passkey wallet that will receive test tokens.'}</p>
          <button className="secondary" disabled={disabled} onClick={() => run(vault ? 'Disconnecting…' : 'Opening passkey…', async () => {
            if (vault) { await lazor.disconnect(); setPayload(''); setAuthSignature(''); setVaultSubmission(undefined) }
            else {
              if (location.protocol !== 'https:') {
                throw new Error('Open https://localhost:5000 with a trusted localhost certificate to use the embedded Lazorkit passkey portal.')
              }
              if (koraUrl) {
                const response = await fetch(koraUrl, { method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-Altude-Demo': '1' },
                  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getPayerSigner', params: [] }),
                })
                const data = await response.json()
                if (!response.ok || data.result?.signer_address !== binding.feePayer) {
                  throw new Error(data.Message ?? data.error?.message ?? 'Altude did not confirm the Devnet paymaster.')
                }
              }
              await lazor.connect(devnet ? { feeMode: 'paymaster' } : undefined)
            }
          })}>{vault ? 'Disconnect Lazorkit' : devnet ? 'Create or connect passkey wallet' : 'Connect Lazorkit'}</button></div>
        <div><h2>Test signer</h2><p>{owner ? <code>{owner.toBase58()}</code> : 'Use a separate, low-balance Phantom wallet to own the test account and approve the send.'}</p>
          <button className="secondary" disabled={disabled} onClick={() => run('Opening Phantom…', async () => {
            const provider = window.phantom?.solana
            if (!provider?.isPhantom) throw new Error('Install Phantom and open this demo in the same browser.')
            const connected = await provider.connect()
            funding.current = provider
            setOwner(new PublicKey(connected.publicKey.toBase58()))
          })}>{owner ? 'Reconnect Phantom' : 'Connect Phantom'}</button></div>
      </div>
    </section>
    <div className="feedback" aria-live="polite">{busy && <p>{busy}</p>}{error && <p className="error" role="alert">{error}</p>}</div>
    <div className="steps">
      <section className="panel step"><span className="step-number">01</span><h2>Create a funding account (Phantom)</h2><p>Altude sponsors rent for a new SPL token account. Your test signer owns it; Altude retains close authority.</p>
        <label>Test mint <input value={mint} onChange={event => setMint(event.target.value)} disabled={disabled} placeholder="SPL Token mint address" /></label>
        <button disabled={disabled || !owner || !mint.trim()} onClick={() => run('Awaiting account approval…', async () => {
          if (!owner || !funding.current) return
          const result = await buildCreate(connection, payer, owner, funding.current, new PublicKey(mint.trim()))
          if ((await record('create', result.wire)).kind === 'queued') setSource(result.address)
        })}>Approve and create</button>
      </section>
      <section className="panel step"><span className="step-number">02</span><h2>Send to vault</h2><p>After confirming creation, fund the source with a small amount of the test mint. Phantom signs; Altude sponsors the transfer into Lazorkit.</p>
        <label>Funded source token account <input value={source} onChange={event => setSource(event.target.value)} disabled={disabled} placeholder="Token account address" /></label>
        <label>Amount in tokens <input value={amount} onChange={event => setAmount(event.target.value)} disabled={disabled} inputMode="decimal" placeholder="0.01" /></label>
        <button disabled={disabled || !owner || !vault || !mint.trim() || !source.trim() || !amount.trim()} onClick={() => run('Awaiting transfer approval…', async () => {
          if (!owner || !funding.current || !vault) return
          await record('send', await buildSend(connection, payer, owner, funding.current,
            new PublicKey(source.trim()), new PublicKey(mint.trim()), vault, amount))
        })}>Approve and send</button>
      </section>
      {devnet && <section className="panel step"><span className="step-number">03</span><h2>Send from the vault</h2>
        <p>Lazorkit authorizes the send with your passkey; Altude pays the fee.</p>
        <label>Asset <select value={vaultAsset} disabled={disabled} onChange={event => setVaultAsset(event.target.value)}>
          <option value="sol">Native SOL</option><option value="spl">SPL token</option>
        </select></label>
        {vaultAsset === 'spl' && <p>Use the test mint from step 01. The vault and recipient must already have associated token accounts for that mint.</p>}
        <label>Amount in {vaultAsset === 'sol' ? 'SOL' : 'tokens'} <input value={vaultAmount} onChange={event => setVaultAmount(event.target.value)} disabled={disabled} inputMode="decimal" placeholder={vaultAsset === 'sol' ? '0.001' : '0.01'} /></label>
        <label>Recipient wallet <input value={recipient} onChange={event => setRecipient(event.target.value)} disabled={disabled} placeholder="Recipient wallet address" /></label>
        <button disabled={disabled || !vault || lazor.protocolVersion !== 2 || (vaultAsset === 'spl' && !mint.trim()) || !vaultAmount.trim() || !recipient.trim()} onClick={() => run('Awaiting passkey approval…', async () => {
          if (!vault) return
          setVaultSubmission(undefined)
          const destination = new PublicKey(recipient.trim())
          if (destination.equals(payer)) throw new Error('Choose a recipient other than Altude’s fee payer.')
          const instruction = vaultAsset === 'sol' ? buildVaultSolTransfer(vault, destination, vaultAmount)
            : await buildVaultTransfer(connection, vault, destination, new PublicKey(mint.trim()), vaultAmount)
          let signature: string
          try { signature = await lazor.signAndSendTransaction({ instructions: [instruction], transactionOptions: { txVersion: 'v0' } }) }
          catch (reason) {
            if (reason instanceof PaymasterError && reason.signature) setVaultSubmission({ signature: reason.signature, finalized: false })
            throw reason
          }
          setVaultSubmission({ signature, finalized: false })
          const result = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })
          const status = result.value[0]
          if (status?.err) throw new Error('Solana reports that the vault send failed.')
          if (status?.confirmationStatus === 'finalized') setVaultSubmission({ signature, finalized: true })
        })}>Approve vault send</button>
        {vaultSubmission && <p><a href={explorer(vaultSubmission.signature, binding.network)} target="_blank" rel="noreferrer">Check vault send on Solana Explorer</a> · {vaultSubmission.finalized ? 'Finalized' : 'Finality not verified'}</p>}
      </section>}
      {!devnet && <section className="panel step swap"><span className="step-number">03</span><h2>Validate a swap</h2><p>This is a mainnet v1 probe. Altude should reject even a valid deferred swap before fee-payer signing or relay.</p>
        {!eligible && <p className="notice">Connect an existing Lazorkit v1 wallet with a mainnet Altude key to unlock this probe.</p>}
        <details><summary>Authorize a fresh Jupiter route</summary><p>Use your own reviewed Jupiter <code>swap-instructions</code> JSON. This passkey step submits the authorization through Lazorkit and may incur rent; it does not execute the swap.</p>
          <label>Jupiter swap-instructions JSON <textarea value={route} onChange={event => setRoute(event.target.value)} disabled={disabled || !eligible} rows={3} /></label>
          <button className="secondary" disabled={disabled || !eligible || !route.trim()} onClick={() => run('Awaiting Lazorkit authorization…', async () => {
            if (!eligible || !vault) return
            const draft = parseJupiterInstructions(route, vault)
            const result = await lazor.authorizeDeferred({ instructions: draft.instructions, expiryOffset: 1500 })
            setPayload(result.deferredPayload)
            setTables(draft.tables.map(table => table.toBase58()).join('\n'))
            setAuthSignature(result.signature)
          })}>Authorize with Lazorkit</button>
          {authSignature && <p><a href={explorer(authSignature, binding.network)} target="_blank" rel="noreferrer">View authorization</a> · wait for finality before probing.</p>}
        </details>
        <label>Authorized v1 payload <textarea value={payload} onChange={event => { setPayload(event.target.value); setAuthSignature('') }} disabled={disabled || !eligible} rows={3} placeholder="Paste a fresh authorized payload, or authorize above" /></label>
        <label>Address lookup tables <textarea value={tables} onChange={event => setTables(event.target.value)} disabled={disabled || !eligible} rows={2} placeholder="One address per line" /></label>
        <button disabled={disabled || !eligible || !payload.trim()} onClick={() => run('Checking the deferred swap…', async () => {
          if (!eligible || !wallet) return
          await record('swap', await buildSwapProbe(connection, payer, wallet, payload.trim(), lookupKeys(tables)))
        })}>Send validation probe</button>
      </section>}
    </div>
    <section className="panel activity" aria-label="Run results"><h2>Run results</h2>
      {!records.length ? <p>No transaction requests sent in this session.</p> : <ol aria-live="polite">{records.map(({ operation, outcome }, index) =>
        <li key={`${records.length}:${index}`}><strong>{operation} <span>HTTP {outcome.status}</span></strong>
          <p className={outcome.kind === 'error' ? 'error' : outcome.kind === 'expected' ? 'expected' : ''}>{outcome.message}</p>
          {outcome.signature && <a href={explorer(outcome.signature, binding.network)} target="_blank" rel="noreferrer">Check signature on Solana Explorer</a>}</li>)}</ol>}
    </section>
  </>
}

createRoot(document.getElementById('root')!).render(<App />)
