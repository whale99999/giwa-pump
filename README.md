# GIWA PUMP — Ammora token launchpad (GIWA Sepolia)

Preview-first token launchpad for **GIWA Sepolia (chain ID 91342)**, built with the
Ammora TypeScript SDK following https://docs.ammora.org/#launchpad-builder
(guide: https://docs.ammora.org/guides/launchpad).

> **Version note:** the docs guide pins `@ammora-protocol/sdk@0.4.3`. This project
> pins **`@ammora-protocol/sdk@0.4.4`** exactly (`npm install --save-exact
> @ammora-protocol/sdk@0.4.4`), per operator instruction, and uses 0.4.4's pinned
> deployment catalog (`giwaSepoliaAutoRouteDeploymentCatalog[91342]`, slot
> `v4-auto-route-20260917`). All contract addresses come from that catalog — none
> are hard-coded or invented.

Catalog addresses used (GIWA Sepolia auto-route):

| Contract | Address |
| --- | --- |
| Config Registry | `0x6d043014972b87406C4757a5f2d655A24e0b0aF9` |
| LaunchFactory | `0x35353a2Dab7426EcCAe6f5FB267702a542ab68fA` |
| FeePolicy | `0x17B44C14F640fD429740FA3220f47a567c62725C` |
| WETH (quote) | `0x4200000000000000000000000000000000000006` |
| RPC (catalog default) | `https://sepolia-rpc.giwa.io` |
| Explorer | `https://sepolia-explorer.giwa.io` |

## Fee finding — is the preferred 1.5% supported?

**Yes.** In SDK 0.4.4 there is no closed list of approved fee presets. The launch
Config field `cliffFeeBps` is validated by `assertAmmoraV4Config` to
**25–9900 bps (0.25%–99%)**. The preferred **1.5% = 150 bps** is inside that range,
so it is pre-selected in the UI. The UI also shows preset shortcuts
(0.25 / 0.5 / 1 / 1.25 / **1.5** / 2 / 3 / 5%) plus a custom field, and the operator
chooses — the app never silently substitutes a different fee. Custom values outside
25–9900 bps are rejected before any preview is built.

Fee split (fixed by `AMMORA_FEE_V1`, not caller-configurable): protocol takes 20% of
the trade fee (`AMMORA_PROTOCOL_TRADING_FEE_SHARE_BPS = 2000`); the remainder splits
creator/partner by the Config's `creatorShareOfNonProtocolBps`. Every trade preview
shows the exact expected fee and split via `previewAmmoraLaunchFeeDistribution`.
Pool-creation fee split is shown via `previewAmmoraPoolCreationFeeDistribution`;
liquidity-migration protocol fee is 20 bps.

## Local setup

Requires Node 24 (docs) — Node ≥ 20 works for Vite 7.

```bash
cd giwa-pump
npm install        # exact pins: @ammora-protocol/sdk 0.4.4, viem 2.55.18, vite 7.3.0, typescript 5.9.3
cp .env.example .env   # optional: set VITE_GIWA_RPC_URL to override the catalog RPC
npm run dev        # http://localhost:5173
npm run build      # typecheck (tsc --noEmit) + vite build -> dist/
npm run preview    # serve the production build
```

No private keys anywhere: signing happens only in the injected browser wallet
(EIP-1193), and only after an explicit **Confirm & sign** click on a preview.

## Testnet walkthrough

1. **Wallet** — install MetaMask (or any injected wallet), get GIWA Sepolia test ETH
   from a GIWA faucet, click **Connect wallet**. The app switches/adds chain 91342
   (`wallet_switchEthereumChain`, falling back to `wallet_addEthereumChain`).
2. **Register your Config (operator, once)** — section 1 clones a reviewed on-chain
   template Config (default `configId 1`, verified enabled, template fee 125 bps) and
   overrides only `cliffFeeBps` (default 150 = 1.5%) and the partner/leftover/LP
   recipients (default: your wallet). Click **Preview Config registration**: the app
   reads the template at the current block (`getAmmoraV4ConfigAtBlock`), validates
   (`assertAmmoraV4Config`), simulates registration (`planCreateAmmoraV4Config`), and
   shows the full config JSON, expected configId/hash, fees and gas estimate.
   Review, then **Confirm & sign**. Save the `configId` from the confirmed receipt —
   the simulated ID is optimistic until mined.
3. **Create a token (creator)** — section 2: enter your `configId`, name, symbol,
   metadata URI. Preview reads the Config (must be enabled), builds the launch with
   `buildCreateAmmoraV4Launch` (value = the Config's `poolCreationFee`), shows the
   fee split and predicted token/curve (`getAmmoraV4PredictedLaunchAtBlock`,
   nonce-sensitive). Confirm to sign; the factory records your wallet as Creator.
   Save token + curve addresses from the receipt.
4. **Trade the bonding curve** — section 3: paste the curve address, **Load curve
   state** (`AmmoraV4LaunchCurveClient.getStateAtBlock`: status, reserves, current
   fee bps, thresholds, canonical pool). Enter an amount and slippage, then
   **Quote & preview buy/sell**: `planSwapExactInput` quotes at the current block and
   the preview shows input/output, minimum out, exact expected fee + split, fill
   classification (`classifyAmmoraV4ExactInputFill`; terminal-dust and partial sells
   are blocked), and gas. If ERC-20 allowance is short, the first preview is an
   **exact-amount approval** — confirm it, wait for the receipt, then re-quote.
   Trades settle in the curve's quote ERC-20 (**WETH** on GIWA auto-route): if you
   only hold native ETH, wrap it in a separate reviewed transaction first. The app
   never wraps, approves, or sends anything silently.
5. **Graduation** — section 4: **Check graduation** shows quote reserve vs
   `migrationQuoteThreshold`, progress %, ready/migrated state and `canonicalPool`
   (`getMigrationProgressAtBlock`). The final buy and migration are separate
   transactions: once status is ReadyToMigrate, **Preview migration**
   (`planMigrateAtBlock`) → confirm. After the receipt, verify `canonicalPool` and
   trade there, not on the curve.

Every step is **preview → explicit confirm → wallet signature**. Discarding a
preview sends nothing. Re-quote before signing if time passes; quotes are block
snapshots, not execution promises.

## Honest limitations

- **Template-clone economics:** section 1 inherits supply/curve/migration economics
  from the chosen template Config (only fee + recipients are overridden). Review the
  full JSON in the preview; for fully custom economics, register a Config with the
  SDK's `buildCreateAmmoraV4Config` / `planCreateAmmoraV4Config` from your own
  reviewed `config` + `segments` (see docs "Config fields and JSON format" and the
  graduation-reserve checklist) — this UI does not invent curve parameters.
- **No native-ETH buy route:** the shared GIWA auto-route factory is absent from the
  dedicated ETH router registries (per docs), so buys are WETH ERC-20 only here.
  Graph-Router native-ETH quoting is not wired in this build.
- **No first-buy bundling:** launch + first buy in one tx
  (`createConfigAndPoolWithFirstBuy`) is not exposed; create the token, then buy.
- **No fee claiming / LP position UI:** Creator/Partner FeeVault claims and
  post-migration LP management are out of scope for this build.
- **Discovery:** there is no token list/indexer; paste curve addresses from receipts.
- Read-only RPC quotes depend on the public GIWA RPC (override via
  `VITE_GIWA_RPC_URL`). Nothing here was sent on-chain during development; the
  config-plan path was verified by read-only simulation only.
