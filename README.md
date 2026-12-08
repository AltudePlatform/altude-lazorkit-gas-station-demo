# Lazorkit · Altude Gas Station demo

A localhost-only test console for the deployed Altude API (https://api.altude.so). Use a dedicated Devnet key for sponsored passkey enrollment and vault sends. Nothing is submitted on page load. The demo does not retry itself; the Lazorkit SDK can retry the same transaction bytes.

## Run

Requires Node.js 22.12+, a browser with passkeys enabled, and the .NET SDK for the certificate command below. Phantom is optional and only needed for the separate token funding flow.

```sh
npm ci
cp .env.example .env.local
dotnet dev-certs https --trust --format Pem --no-password --export-path .env.localhost.pem
npm run dev
```

For passkeys, open [https://localhost:5000](https://localhost:5000). Approve the OS trust prompt only for your localhost development certificate. The localhost certificate and private key are ignored by Git. Never bypass a certificate warning. Chromium requires a secure top-level page for the embedded portal, even though a top-level localhost page can itself use WebAuthn.

Set `ALTUDE_API_KEY` in `.env.local` and restart Vite after editing. Devnet uses Gas Station via the local proxy. Use the portal that originally enrolled a returning passkey; the default is `https://portal.lazor.sh`. The separate Mainnet validation probe needs the provider URLs listed in `.env.example`. Don't expose the Vite server publicly or put the key in a `VITE_` variable. The proxy keeps the key and RPC JWT server-side and checks the cluster and fee payer before submission.

The server proxy uses `AltudeKoraClient` from `@altude/gasstation` to send Lazorkit requests to `POST /api/kora`. The browser uses the Lazorkit SDK for passkey approval; it never receives your Altude API key.

## Sponsored Devnet passkey flow

1. Create a dedicated Devnet key and ask Altude to enable Lazorkit sponsorship for it. Select **Connect production API** and verify that the displayed cluster is Devnet.
2. Select **Create or connect passkey wallet**, then create a Lazorkit v2 wallet or reconnect an existing one. Use the displayed **vault address**, not the wallet address, to receive funds.
3. Fund the vault with Devnet SOL. In **Send from the vault**, select **Native SOL**, enter a small amount such as `0.001`, and enter a Devnet recipient address you control. Select **Approve vault send** and approve the passkey prompt. Gas Station pays the network fee; the vault supplies the SOL being sent.
4. Use the transaction link to confirm that the send finalized without error, the recipient received the expected amount, and Altude was the fee payer. If submission is uncertain, check Devnet before trying again.

To send an **SPL token** instead, use the test mint from the funding panel. The vault and recipient need existing associated token accounts for that mint. The optional Phantom flow below funds the vault; it is not a passkey-authorized spend.

## Optional Phantom funding and Mainnet validation

1. **Connect.** Select **Connect production API** and verify the cluster and fee payer. Connect Lazorkit and a separate Phantom test signer. For Mainnet, Lazorkit enrollment uses the configured Lazorkit fee payer, not Gas Station.
2. **Create account.** Enter a standard SPL Token mint on that cluster. Approve with Phantom and confirm the account-creation signature before funding the displayed source account. Altude sponsors the account and retains its close authority; Phantom owns the tokens. This creates a token account, not a Lazorkit wallet.
3. **Send.** Fund the source with a small amount of the same mint. Enter the amount, verify the connected vault, and approve with Phantom. Altude relays the transfer to the vault’s associated token account and can create that destination if missing. The existing Altude create/send endpoints do not accept Lazorkit-wrapped instructions; this is a sponsored transfer **into** Lazorkit, not a passkey-authorized spend from it.
4. **Validate swap (Mainnet only).** This existing probe requires a compatible Lazorkit v1 wallet and its configured fee payer. It submits an unsigned deferred-execution probe to Gas Station for validation, not a sponsored swap. Creating a new Lazorkit authorization separately can incur rent.

The expected validation result is **HTTP 400 / `lazorkit_fee_risk_unapproved`** with no execution signature. Keep the dedicated key's cluster unchanged during testing. The demo checks fresh configuration before forwarding submissions.

## Local checks

```sh
npm test
npm run build
```

The automated checks use synthetic transactions and a local proxy with injected upstream responses. They do not require a key, open a real passkey prompt, or send production transactions.
