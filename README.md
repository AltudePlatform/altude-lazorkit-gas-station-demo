# Lazorkit · Altude Gas Station demo

A localhost-only test console for the production Altude API (`https://api.altude.so`). Use a dedicated test key, a low-balance Phantom wallet and a Lazorkit passkey wallet. Nothing is submitted on page load. The demo never retries a submission or simulates success.

## Run

Requires Node 22.12+ and a browser with the Phantom extension and passkeys enabled.

```sh
npm ci
cp .env.example .env.local
npm run dev
```

Set `ALTUDE_API_KEY` and the public Lazorkit portal/paymaster URLs for the **same network** in `.env.local`; restart Vite after editing. Use the portal that originally enrolled a returning passkey. Set `VITE_LAZORKIT_V1_PAYMASTER_URL` if the existing v1 wallet uses a separate paymaster. Open [localhost:5000](http://localhost:5000). Don't expose the Vite server publicly or place the key in a `VITE_` variable. The local proxy keeps the key and RPC JWT server-side and uses only the cluster, RPC endpoint, and payer returned by Altude. If production hasn't deployed the cluster-ID/cluster-bound API contract, the demo stops rather than falling back to unbound create/send.

## Production test sequence

1. **Connect.** Select **Connect production API** and verify the cluster ID and fee payer. Connect a Lazorkit wallet and a separate Phantom test signer. Use the Lazorkit **vault** as the receive address, not the wallet PDA. Lazorkit connection/enrollment uses the configured Lazorkit paymaster, not Altude.
2. **Create account.** Enter a standard SPL Token mint on that cluster. Approve with Phantom and confirm the account-creation signature before funding the displayed source account. Altude sponsors the account and retains its close authority; Phantom owns the tokens. This creates a token account, not a Lazorkit wallet.
3. **Send.** Fund the source with a small amount of the same mint. Enter the amount, verify the connected vault, and approve with Phantom. Altude relays the transfer to the vault’s associated token account and can create that destination if missing. The existing Altude create/send endpoints do not accept Lazorkit-wrapped instructions; this is a sponsored transfer **into** Lazorkit, not a passkey-authorized spend from it.
4. **Validate swap.** Requires an **existing mainnet Lazorkit v1 wallet**, a usable v1 deployment/paymaster, and the reviewed API build from [PR #390](https://github.com/AltudePlatform/Altude-Platform-API/pull/390) deployed to production. New Lazorkit wallets may be v2; those can receive tokens but cannot use this probe. Choose a reviewed single-step Raydium CLMM v2 or Byreal v3 Jupiter route with the vault as the transfer authority and existing token accounts. Paste the Jupiter `swap-instructions` JSON and explicitly authorize with Lazorkit, or paste a fresh v1 `authorizeDeferred` payload and its lookup table addresses. Creating the authorization submits TX1 through Lazorkit and can incur rent. Wait for finalized TX1; then select **Send validation probe** to build unsigned TX2 with the Altude fee payer and a fresh blockhash. The demo never calls Lazorkit `executeDeferred`.

Expected after the validation-only build is deployed: **HTTP 400 / `lazorkit_fee_risk_unapproved`** and no signature. Other errors, and any apparent swap acceptance, are not a pass. The demo cannot make a currently retired protocol execute or make Jupiter return a compatible route. Keep [#386](https://github.com/AltudePlatform/Altude-Platform-API/issues/386) open; this is not sponsorship enablement. Don't reuse historical signatures or blindly resubmit a timed-out request. Keep the dedicated key's cluster unchanged during testing: create/send enforce the cluster ID server-side; the swap endpoint does not accept a cluster-ID precondition, so the demo checks fresh config immediately before forwarding.

## Local checks

```sh
npm test
npm run build
```

The automated checks use synthetic transactions and a local proxy with injected upstream responses. They do not require a key, open a real passkey prompt, or send production transactions.
