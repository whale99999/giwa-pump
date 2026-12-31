import "./style.css";
import {
  AmmoraV4LaunchCurveClient,
  assertAmmoraV4Config,
  buildCreateAmmoraV4Launch,
  classifyAmmoraV4ExactInputFill,
  getAmmoraV4ConfigAtBlock,
  getAmmoraV4PredictedLaunchAtBlock,
  giwaSepoliaAutoRouteDeploymentCatalog,
  parseAmmoraV4ConfigCreatedReceipt,
  planCreateAmmoraV4Config,
  previewAmmoraLaunchFeeDistribution,
  previewAmmoraPoolCreationFeeDistribution,
  type AmmoraV4Config,
} from "@ammora-protocol/sdk";
import {
  createPublicClient,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  http,
  isAddress,
  parseUnits,
  type Address,
  type Hex,
} from "viem";

/* ------------------------------------------------------------------ */
/* Pinned deployment catalog (SDK 0.4.4) — no invented addresses.      */
/* Docs guide pins SDK 0.4.3; this project pins 0.4.4 per operator.    */
/* ------------------------------------------------------------------ */
const catalog = giwaSepoliaAutoRouteDeploymentCatalog[91342];
const LAUNCH = catalog.contracts.launch;
if (!LAUNCH.configRegistry || !LAUNCH.factory || !LAUNCH.feePolicy)
  throw new Error("Pinned SDK catalog is missing launch contracts for chain 91342.");
const REGISTRY: Address = LAUNCH.configRegistry;
const FACTORY: Address = LAUNCH.factory;
const FEE_POLICY: Address = LAUNCH.feePolicy;
const WETH: Address = "0x4200000000000000000000000000000000000006";
if (catalog.contracts.tokens.wrappedNative.toLowerCase() !== WETH.toLowerCase())
  throw new Error("Pinned catalog WETH does not match expected GIWA Sepolia WETH.");
const wethAbi = [
  { name: "deposit", type: "function", stateMutability: "payable", inputs: [], outputs: [] },
  { name: "withdraw", type: "function", stateMutability: "nonpayable", inputs: [{ name: "wad", type: "uint256" }], outputs: [] },
  { name: "balanceOf", type: "function", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
  { name: "decimals", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
] as const;
const RPC_URL =
  (import.meta.env.VITE_GIWA_RPC_URL as string | undefined) ||
  catalog.chain.rpcUrls[0];

const giwaSepolia = defineChain({
  id: 91342,
  name: "GIWA Sepolia",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: {
    default: { name: "GIWA Sepolia Explorer", url: catalog.chain.blockExplorerUrl ?? "https://sepolia-explorer.giwa.io" },
  },
  testnet: true,
});

const publicClient = createPublicClient({ chain: giwaSepolia, transport: http(RPC_URL) });

/* Fee finding (verified in SDK 0.4.4 source):
   AmmoraV4Config.cliffFeeBps is validated by assertAmmoraV4Config to
   25..9900 bps — there is no closed preset list in the SDK/catalog.
   Preferred 1.5% = 150 bps is therefore SUPPORTED. The presets below are
   UI shortcuts inside the SDK-supported range; the operator chooses, and
   nothing is silently substituted. Protocol share is fixed by AMMORA_FEE_V1
   (AMMORA_PROTOCOL_TRADING_FEE_SHARE_BPS = 2000, i.e. 20% of the trade fee). */
const FEE_MIN_BPS = 25;
const FEE_MAX_BPS = 9900;
const FEE_PRESETS_BPS = [25, 50, 100, 125, 150, 200, 300, 500];
const PREFERRED_FEE_BPS = 150; // 1.5%

/* ------------------------------ wallet ------------------------------ */
type Eip1193 = {
  request: (args: { method: string; params?: unknown }) => Promise<unknown>;
  on?: (event: string, cb: (...a: unknown[]) => void) => void;
  isRabby?: boolean; isBraveWallet?: boolean; isMetaMask?: boolean;
  providers?: Eip1193[];
};
type WalletCandidate = { name: string; rdns?: string; icon?: string; provider: Eip1193 };

/* EIP-6963 multi-wallet discovery: Rabby / Brave / MetaMask announce
   themselves here even when window.ethereum is missing or hijacked by
   another wallet (common on mobile). Fall back to window.ethereum. */
const discovered = new Map<string, WalletCandidate>();
window.addEventListener("eip6963:announceProvider", (e) => {
  const d = (e as CustomEvent).detail as
    { info?: { uuid?: string; name?: string; icon?: string; rdns?: string }; provider?: Eip1193 } | undefined;
  if (d?.provider && d.info?.uuid)
    discovered.set(d.info.uuid, { name: d.info.name || "Wallet", rdns: d.info.rdns, icon: d.info.icon, provider: d.provider });
});
const requestProviders = () => window.dispatchEvent(new Event("eip6963:requestProvider"));
requestProviders();

let selected: WalletCandidate | null = null;
const injected = (): Eip1193 | undefined =>
  selected?.provider ?? (window as unknown as { ethereum?: Eip1193 }).ethereum;
let account: Address | null = null;

function walletCandidates(): WalletCandidate[] {
  const out: WalletCandidate[] = [...discovered.values()];
  const seen = new Set(out.map((c) => c.provider));
  const eth = (window as unknown as { ethereum?: Eip1193 }).ethereum;
  const legacy = eth?.providers?.length ? eth.providers : eth ? [eth] : [];
  for (const provider of legacy) {
    if (seen.has(provider)) continue;
    seen.add(provider);
    const name = provider.isRabby ? "Rabby" : provider.isBraveWallet ? "Brave Wallet"
      : provider.isMetaMask ? "MetaMask" : "Injected wallet";
    out.push({ name, provider });
  }
  return out;
}

async function discoverWallets(): Promise<WalletCandidate[]> {
  requestProviders();
  await new Promise((r) => setTimeout(r, 350)); // let wallets announce
  return walletCandidates();
}

function showNoWalletHelp() {
  const el = document.getElementById("walletHelp");
  if (el) el.style.display = "block";
}

function pickWallet(candidates: WalletCandidate[]): Promise<WalletCandidate> {
  return new Promise((resolve) => {
    const box = document.getElementById("walletPicker")!;
    box.innerHTML = "<p><strong>Choose wallet:</strong></p>";
    for (const c of candidates) {
      const b = document.createElement("button");
      b.className = "ghost";
      b.textContent = c.name;
      b.onclick = () => { box.innerHTML = ""; resolve(c); };
      box.appendChild(b);
    }
    box.scrollIntoView({ behavior: "smooth", block: "center" });
  });
}

async function connectWallet(): Promise<Address> {
  const candidates = await discoverWallets();
  if (!candidates.length) {
    showNoWalletHelp();
    throw new Error("No wallet found in this browser. Open this page inside the Rabby or Brave wallet browser (Brave Wallet must be enabled in Brave settings), or use the Open in MetaMask button below. A downloaded file (file://) or plain Chrome cannot connect.");
  }
  selected = candidates.length === 1 ? candidates[0] : await pickWallet(candidates);
  const eth = selected.provider;
  const accounts = (await eth.request({ method: "eth_requestAccounts" })) as string[];
  if (!accounts?.[0] || !isAddress(accounts[0])) throw new Error("Wallet returned no account.");
  account = accounts[0];
  await ensureChain();
  const label = document.getElementById("account");
  if (label) label.textContent = `Connected: ${account} (${selected.name})`;
  return account;
}

async function ensureChain(): Promise<void> {
  const eth = injected();
  if (!eth) throw new Error("No injected wallet.");
  const chainIdHex = (await eth.request({ method: "eth_chainId" })) as string;
  if (parseInt(chainIdHex, 16) === 91342) return;
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x164ce" }] }); // 91342
  } catch (err) {
    const code = (err as { code?: number })?.code;
    if (code !== 4902) throw err;
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [{
        chainId: "0x164ce",
        chainName: "GIWA Sepolia",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: [RPC_URL],
        blockExplorerUrls: [catalog.chain.blockExplorerUrl],
      }],
    });
  }
}

/* --------------------------- preview state --------------------------- */
type PendingTx = { label: string; to: Address; data: Hex; value: bigint; details: string;
  onConfirmed?: (hash: Hex) => Promise<string | void> };
let pending: PendingTx | null = null;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const val = (id: string) => ($(id) as HTMLInputElement).value.trim();
const json = (v: unknown) =>
  JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2);
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function log(msg: string) {
  const el = $("log");
  el.textContent = `${new Date().toLocaleTimeString()}  ${msg}\n` + el.textContent;
}

const CONFIG_ID_KEY = "giwa-pump:configId";
function saveConfigId(id: string) {
  try { localStorage.setItem(CONFIG_ID_KEY, id); } catch { /* private mode */ }
  const input = document.getElementById("launchConfigId") as HTMLInputElement | null;
  if (input) input.value = id;
}
function savedConfigId(): string {
  try { return localStorage.getItem(CONFIG_ID_KEY) ?? ""; } catch { return ""; }
}

async function showPreview(tx: PendingTx) {
  pending = tx;
  let gasLine = "gas estimate: connect wallet to estimate";
  if (account) {
    try {
      const gas = await publicClient.estimateGas({ account, to: tx.to, data: tx.data, value: tx.value });
      const gasPrice = await publicClient.getGasPrice();
      gasLine = `gas estimate: ${gas} units ≈ ${formatUnits(gas * gasPrice, 18)} ETH (at current gas price)`;
    } catch (e) {
      gasLine = `gas estimate FAILED (tx may revert): ${(e as Error).message.slice(0, 300)}`;
    }
  }
  $("preview").innerHTML = `
    <h3>Transaction plan — preview only, nothing sent</h3>
    <p><strong>${esc(tx.label)}</strong></p>
    <pre>${esc(tx.details)}</pre>
    <pre>to:    ${tx.to}
value: ${tx.value} wei (${formatUnits(tx.value, 18)} ETH)
data:  ${tx.data.slice(0, 66)}… (${(tx.data.length - 2) / 2} bytes)
${esc(gasLine)}</pre>
    <button id="confirmBtn">Confirm &amp; sign in wallet</button>
    <button id="cancelBtn" class="ghost">Discard preview</button>`;
  $("confirmBtn").onclick = confirmPending;
  $("cancelBtn").onclick = () => { pending = null; $("preview").innerHTML = "<p>Preview discarded.</p>"; };
  $("preview").scrollIntoView({ behavior: "smooth" });
}

async function confirmPending() {
  if (!pending) return;
  try {
    if (!account) await connectWallet();
    await ensureChain();
    const eth = injected()!;
    const hash = (await eth.request({
      method: "eth_sendTransaction",
      params: [{ from: account, to: pending.to, data: pending.data, value: `0x${pending.value.toString(16)}` }],
    })) as string;
    const sent = pending;
    log(`Sent ${sent.label}: ${hash}`);
    $("preview").innerHTML = `<p>⏳ Sent, waiting for confirmation… Tx: <a target="_blank" rel="noreferrer" href="${catalog.chain.blockExplorerUrl}/tx/${hash}">${hash}</a></p>`;
    pending = null;
    const receipt = await publicClient.waitForTransactionReceipt({ hash: hash as Hex });
    if (receipt.status !== "success") throw new Error(`Transaction reverted on-chain (block ${receipt.blockNumber}).`);
    let extra = "";
    if (sent.onConfirmed) extra = (await sent.onConfirmed(hash as Hex)) ?? "";
    log(`Confirmed ${sent.label} at block ${receipt.blockNumber}. ${extra}`);
    $("preview").innerHTML = `<p>✅ Confirmed (block ${receipt.blockNumber}). Tx: <a target="_blank" rel="noreferrer" href="${catalog.chain.blockExplorerUrl}/tx/${hash}">${hash}</a>${extra ? `<br>${esc(extra)}` : ""}</p>`;
  } catch (e) {
    log(`Send failed/rejected: ${(e as Error).message}`);
  }
}

/* ------------------------------ helpers ------------------------------ */
async function headBlock(): Promise<bigint> {
  return publicClient.getBlockNumber();
}

function curveClient(curve: Address) {
  return new AmmoraV4LaunchCurveClient(publicClient, curve, {
    launchFactory: FACTORY,
    feePolicy: FEE_POLICY,
  });
}

async function erc20Meta(token: Address) {
  const [symbol, decimals] = await Promise.all([
    publicClient.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }).catch(() => "?"),
    publicClient.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
  ]);
  return { symbol: String(symbol), decimals: Number(decimals) };
}

function selectedFeeBps(): number {
  const custom = val("feeCustom");
  if (custom) {
    const bps = Math.round(parseFloat(custom) * 100);
    if (!Number.isFinite(bps) || bps < FEE_MIN_BPS || bps > FEE_MAX_BPS)
      throw new Error(`Fee must be ${FEE_MIN_BPS / 100}%–${FEE_MAX_BPS / 100}% (SDK cliffFeeBps ${FEE_MIN_BPS}–${FEE_MAX_BPS}).`);
    return bps;
  }
  const checked = document.querySelector<HTMLInputElement>('input[name="feePreset"]:checked');
  return checked ? Number(checked.value) : PREFERRED_FEE_BPS;
}

/* --------------------------- 1. register config --------------------------- */
async function previewRegisterConfig() {
  if (!account) await connectWallet();
  const templateId = BigInt(val("templateConfigId") || "1");
  const feeBps = selectedFeeBps();
  const partner = (val("partnerRecipient") || account!) as Address;
  const leftover = (val("leftoverReceiver") || account!) as Address;
  if (!isAddress(partner) || !isAddress(leftover)) throw new Error("Partner / leftover must be valid addresses.");

  const block = await headBlock();
  const snap = await getAmmoraV4ConfigAtBlock(publicClient, REGISTRY, templateId, block);
  // Clone the reviewed on-chain template economics; override ONLY fee + recipients.
  const config: AmmoraV4Config = {
    ...snap.config,
    cliffFeeBps: feeBps,
    partnerRecipient: partner,
    leftoverReceiver: leftover,
    liquidityDistribution: { ...snap.config.liquidityDistribution, partner },
  };
  assertAmmoraV4Config(config, snap.segments);
  const plan = await planCreateAmmoraV4Config(publicClient, REGISTRY, config, snap.segments, account!, account!);

  await showPreview({
    label: `Register GIWA PUMP launch Config (fee ${feeBps / 100}%)`,
    to: plan.transaction.to,
    data: plan.transaction.data,
    value: plan.transaction.value ?? 0n,
    details:
`Template configId ${templateId} (enabled=${snap.enabled}, template cliffFeeBps=${snap.config.cliffFeeBps}) cloned at block ${block}.
Overrides: cliffFeeBps ${snap.config.cliffFeeBps} -> ${feeBps} (${feeBps / 100}%), partnerRecipient=${partner}, leftoverReceiver=${leftover}, liquidityDistribution.partner=${partner}.
All other economics (supply ${config.totalSupply}, decimals ${config.tokenDecimals}, quote ${config.quoteToken}, migrationQuoteThreshold ${config.migrationQuoteThreshold}, poolCreationFee ${config.poolCreationFee} wei, creatorShareOfNonProtocolBps ${config.creatorShareOfNonProtocolBps}) are inherited from the template — review the full JSON below before confirming.
Simulated: expectedConfigId=${plan.expectedConfigId}, configHash=${plan.simulatedConfigHash}, feePolicy=${plan.feePolicy} (${plan.feePolicyVersion}).
Expected fees: registration itself charges no protocol fee in the plan (value 0); future launches under this Config pay poolCreationFee ${config.poolCreationFee} wei each, split by previewAmmoraPoolCreationFeeDistribution = ${json(previewAmmoraPoolCreationFeeDistribution(config.poolCreationFee))}.
Full config + segments:
${json({ config, segments: snap.segments })}`,
    onConfirmed: async (hash) => {
      // Final identity comes from the ConfigCreatedV4 receipt event;
      // expectedConfigId is only the optimistic simulation value.
      let configId = plan.expectedConfigId;
      try {
        const receipt = await publicClient.getTransactionReceipt({ hash });
        configId = parseAmmoraV4ConfigCreatedReceipt(receipt, REGISTRY).configId;
      } catch { /* fall back to expectedConfigId */ }
      saveConfigId(configId.toString());
      return `configId ${configId} auto-filled into Step 2 below (saved on this device). Next: check Name/Symbol, then "Preview token creation".`;
    },
  });
}

/* --------------------------- 2. create token --------------------------- */
async function previewCreateToken() {
  if (!account) await connectWallet();
  const configId = BigInt(val("launchConfigId"));
  if (configId <= 0n) throw new Error("Enter a positive configId (from your registered Config receipt).");
  const name = val("tokenName"), symbol = val("tokenSymbol"), metadataURI = val("metadataURI");
  if (!name || !symbol) throw new Error("Token name and symbol are required.");

  const block = await headBlock();
  const snap = await getAmmoraV4ConfigAtBlock(publicClient, REGISTRY, configId, block);
  if (!snap.enabled) throw new Error(`Config ${configId} is disabled on-chain; launches would revert.`);
  const built = buildCreateAmmoraV4Launch(
    { name, symbol, metadataURI, creatorMetadataURI: metadataURI, tokenDecimals: snap.config.tokenDecimals },
    configId,
    snap.config.poolCreationFee,
  );
  let predicted = "";
  try {
    const p = await getAmmoraV4PredictedLaunchAtBlock(publicClient, FACTORY, account!, configId, metadataURI, block);
    predicted = `\nPredicted (nonce-sensitive, verify from receipt): token=${p.token} curve=${p.curve}`;
  } catch { /* prediction is advisory only */ }

  await showPreview({
    label: `Create token ${symbol} under Config ${configId}`,
    to: FACTORY,
    data: built.data,
    value: built.value,
    details:
`Config ${configId} at block ${block}: enabled, cliffFeeBps=${snap.config.cliffFeeBps} (${snap.config.cliffFeeBps / 100}%), tokenDecimals=${snap.config.tokenDecimals}, totalSupply=${snap.config.totalSupply}, quoteToken=${snap.config.quoteToken}.
Creator = connected wallet ${account} (factory records caller as Creator).
Expected fee: poolCreationFee ${built.value} wei (${formatUnits(built.value, 18)} ETH) sent as tx value; split ${json(previewAmmoraPoolCreationFeeDistribution(built.value))}.${predicted}`,
  });
}

/* --------------------------- 3. trade curve --------------------------- */
async function loadCurve() {
  const curve = val("curveAddress") as Address;
  if (!isAddress(curve)) throw new Error("Enter a valid curve address.");
  const block = await headBlock();
  const state = await curveClient(curve).getStateAtBlock(block);
  const [base, quote] = await Promise.all([erc20Meta(state.baseToken), erc20Meta(state.quoteToken)]);
  $("curveState").innerHTML = `<pre>${esc(json({
    block: block.toString(), status: state.status, configId: state.configId.toString(),
    baseToken: `${state.baseToken} (${base.symbol}, ${base.decimals}dp)`,
    quoteToken: `${state.quoteToken} (${quote.symbol}, ${quote.decimals}dp)`,
    creator: state.creator, currentFeeBps: state.currentFeeBps,
    currentDynamicFeeBps: state.currentDynamicFeeBps,
    baseReserve: state.baseReserve.toString(), quoteReserve: state.quoteReserve.toString(),
    migrationQuoteThreshold: state.migrationQuoteThreshold.toString(),
    canonicalPool: state.canonicalPool,
  }))}</pre>
  <p>Status: 0=inactive/pending, 1=trading, 2=ready to migrate, 3=migrated (verify against SDK state). Quote asset is the curve's ERC-20 (WETH on GIWA auto-route) — wrap ETH first if your balance is native-only; this app never wraps silently.</p>`;
  return { curve, state, base, quote, block };
}

async function previewTrade(side: "buy" | "sell") {
  if (!account) await connectWallet();
  const { curve, state, base, quote } = await loadCurve();
  const amountHuman = val("tradeAmount");
  const slippageBps = Number(val("slippageBps") || "100");
  const inMeta = side === "buy" ? quote : base;
  const outMeta = side === "buy" ? base : quote;
  const amountIn = parseUnits(amountHuman, inMeta.decimals);
  if (amountIn <= 0n) throw new Error("Amount must be positive.");

  const client = curveClient(curve);
  const plan = await client.planSwapExactInput({
    includedAmountIn: amountIn,
    baseForQuote: side === "sell",
    allowPartialFill: false,
    slippageBps,
    recipient: account!,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 600),
  });
  const fill = classifyAmmoraV4ExactInputFill(plan.quote, side === "sell");
  if (fill.kind === "terminal-dust") throw new Error("Terminal-dust quote: this buy would return zero. Stop; use a smaller/final-fill amount with operator review.");
  if (fill.kind === "partial" && side === "sell") throw new Error("Partial sell quote: reduce the amount and re-quote (partial execution stays disabled).");

  // Fee split from the curve's own Config.
  const snap = await getAmmoraV4ConfigAtBlock(publicClient, REGISTRY, state.configId, plan.quote.asOfBlock);
  const split = previewAmmoraLaunchFeeDistribution(plan.quote.fee, snap.config.creatorShareOfNonProtocolBps, false);

  const req = plan.approvalRequirement;
  const allowance = await publicClient.readContract({
    address: req.token, abi: erc20Abi, functionName: "allowance", args: [account!, req.spender],
  });
  const quoteText =
`Quote at block ${plan.quote.asOfBlock} (fill=${fill.kind}):
  in:  ${formatUnits(plan.quote.amountIn, inMeta.decimals)} ${inMeta.symbol} (consumed ${formatUnits(plan.quote.amountIn - plan.quote.amountLeft, inMeta.decimals)}, left ${formatUnits(plan.quote.amountLeft, inMeta.decimals)})
  out: ~${formatUnits(plan.quote.amountOut, outMeta.decimals)} ${outMeta.symbol}, minimum ${formatUnits(plan.quote.minimumAmountOut, outMeta.decimals)} (slippage ${slippageBps} bps)
  expected fee: ${plan.quote.fee} raw ${inMeta.symbol} units (curve fee ${state.currentFeeBps} bps + dynamic ${state.currentDynamicFeeBps} bps)
  fee split (AMMORA_FEE_V1): protocol ${split.protocolFeeNet}, creator ${split.creatorFee}, partner ${split.partnerFee}, referral ${split.referralFee} (raw units)`;

  if (allowance < req.amount) {
    await showPreview({
      label: `Approve ${inMeta.symbol} for curve (exact amount, step 1 of 2)`,
      to: req.token,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [req.spender, req.amount] }),
      value: 0n,
      details: `${quoteText}\n\nAllowance ${allowance} < required ${req.amount}. This preview approves EXACTLY ${req.amount} raw units to spender ${req.spender}. After it confirms, re-quote the ${side} — prices may have moved.`,
    });
    return;
  }
  await showPreview({
    label: `${side === "buy" ? "Buy" : "Sell"} on bonding curve ${curve}`,
    to: plan.transaction.to,
    data: plan.transaction.data,
    value: plan.transaction.value ?? 0n,
    details: quoteText,
  });
}


/* --------------------------- 3b. wrap / unwrap --------------------------- */
async function refreshWethBalance(): Promise<string> {
  const el = document.getElementById("wethBalance");
  if (!account) { if (el) el.textContent = "WETH balance: connect wallet to view"; return ""; }
  const [bal, dec] = await Promise.all([
    publicClient.readContract({ address: WETH, abi: wethAbi, functionName: "balanceOf", args: [account] }),
    publicClient.readContract({ address: WETH, abi: wethAbi, functionName: "decimals" }),
  ]);
  const text = `${formatUnits(bal, Number(dec))} WETH`;
  if (el) el.textContent = `WETH balance (${account}): ${text}`;
  return text;
}

async function previewWrap() {
  if (!account) await connectWallet();
  const amountHuman = val("wrapAmount") || "0.01";
  const amount = parseUnits(amountHuman, 18);
  if (amount <= 0n) throw new Error("Wrap amount must be positive.");
  const bal = await refreshWethBalance();
  await showPreview({
    label: `Wrap ${amountHuman} ETH to WETH`,
    to: WETH,
    data: encodeFunctionData({ abi: wethAbi, functionName: "deposit" }),
    value: amount,
    details: `Wrap preview: send ${amountHuman} ETH (${amount} wei) to WETH ${WETH} deposit().\nYou receive ${amountHuman} WETH (1:1). Current ${bal}.\nNothing is sent until you tap Confirm & sign in wallet.`,
    onConfirmed: async () => `Wrapped ${amountHuman} ETH. New WETH balance: ${await refreshWethBalance()}. Next: Quote & preview buy.`,
  });
}

async function previewUnwrap() {
  if (!account) await connectWallet();
  const amountHuman = val("wrapAmount") || "0.01";
  const amount = parseUnits(amountHuman, 18);
  if (amount <= 0n) throw new Error("Unwrap amount must be positive.");
  const bal = await refreshWethBalance();
  await showPreview({
    label: `Unwrap ${amountHuman} WETH to ETH`,
    to: WETH,
    data: encodeFunctionData({ abi: wethAbi, functionName: "withdraw", args: [amount] }),
    value: 0n,
    details: `Unwrap preview: call WETH ${WETH} withdraw(${amount}) = ${amountHuman} WETH.\nYou receive ${amountHuman} ETH (1:1). Current ${bal}.\nNothing is sent until you tap Confirm & sign in wallet.`,
    onConfirmed: async () => `Unwrapped ${amountHuman} WETH. New WETH balance: ${await refreshWethBalance()}.`,
  });
}

/* --------------------------- 4. graduation --------------------------- */
async function loadGraduation() {
  const curve = val("curveAddress") as Address;
  if (!isAddress(curve)) throw new Error("Enter a valid curve address.");
  const block = await headBlock();
  const client = curveClient(curve);
  const [state, progress] = await Promise.all([
    client.getStateAtBlock(block),
    client.getMigrationProgressAtBlock(block),
  ]);
  $("gradState").innerHTML = `<pre>${esc(json({
    block: block.toString(), status: state.status,
    quoteReserve: state.quoteReserve.toString(),
    migrationQuoteThreshold: state.migrationQuoteThreshold.toString(),
    progressBps: progress.progressBps, ready: progress.ready, migrated: progress.migrated,
    canonicalPool: progress.canonicalPool,
  }))}</pre>
  <p>${progress.migrated
    ? "Migrated ✅ — trade on the canonical pool above, not the curve."
    : progress.ready
      ? "Ready to migrate: preview the separate permissionless migrate() transaction below."
      : `Not graduated yet (${(progress.progressBps / 100).toFixed(2)}% of quote threshold). The final buy and migration are separate transactions.`}</p>`;
  return { curve, state, progress, block };
}

async function previewMigrate() {
  if (!account) await connectWallet();
  const { curve, progress, block } = await loadGraduation();
  if (progress.migrated) throw new Error("Already migrated.");
  if (!progress.ready) throw new Error("Curve is not ReadyToMigrate yet.");
  const plan = await curveClient(curve).planMigrateAtBlock(block);
  await showPreview({
    label: `Migrate curve ${curve} to liquidity pool`,
    to: plan.transaction.to,
    data: plan.transaction.data,
    value: plan.transaction.value ?? 0n,
    details: `Migration plan at block ${plan.asOfBlock}. Creates the canonical pool; verify canonicalPool + LP positions from the confirmed receipt before trading there. Protocol liquidity-migration fee is 20 bps (AMMORA_PROTOCOL_LIQUIDITY_MIGRATION_FEE_BPS), taken inside the migration accounting.`,
  });
}

/* ------------------------------ UI ------------------------------ */
document.querySelector<HTMLDivElement>("#app")!.innerHTML = `
<header>
  <h1>🚀 GIWA PUMP</h1>
  <p>Token launchpad on <strong>GIWA Sepolia (chain 91342)</strong> · Ammora SDK <code>0.4.4</code> · preview-first: nothing is signed until you confirm the plan.</p>
  <button id="connectBtn">Connect wallet</button> <span id="account"></span>
  <div id="walletPicker"></div>
  <div id="walletHelp" style="display:none">
    <p class="note"><strong>No wallet detected in this browser.</strong> Wallets only inject into their own in-app browser (or a desktop extension) — a downloaded file or plain Chrome cannot connect. Open the https link inside your wallet:</p>
    <p class="note">• <strong>Rabby:</strong> open the Rabby app → browser/dapp tab → paste <code>https://whale99999.github.io/giwa-pump/</code><br>
    • <strong>Brave:</strong> enable Brave Wallet first (Brave menu → Wallet / Settings → Web3), then reload this page in Brave and tap Connect.<br>
    • <strong>MetaMask:</strong> use the button below.</p>
    <a href="https://metamask.app.link/dapp/whale99999.github.io/giwa-pump/"><button type="button">Open in MetaMask</button></a>
  </div>
  <pre class="catalog">Pinned catalog (giwaSepoliaAutoRouteDeploymentCatalog[91342], slot ${catalog.slot}):
Registry ${REGISTRY}
LaunchFactory ${FACTORY}
FeePolicy ${FEE_POLICY}
WETH ${WETH}
RPC ${RPC_URL}</pre>
</header>

<section>
  <h2>1 · Register launch Config (operator)</h2>
  <p class="note"><strong>How:</strong> tap <em>Preview Config registration</em> → review the plan → <em>Confirm &amp; sign in wallet</em>. After it confirms, your new <strong>configId is auto-filled into Step 2</strong> and saved on this phone — no need to copy anything.</p>
  <p>Clones a reviewed on-chain template Config and overrides only the trade fee + recipients.
     SDK-supported <code>cliffFeeBps</code> range is <strong>${FEE_MIN_BPS}–${FEE_MAX_BPS} bps (${FEE_MIN_BPS / 100}%–${FEE_MAX_BPS / 100}%)</strong> — no closed preset list exists in SDK 0.4.4,
     so the preferred <strong>1.5% (150 bps) is supported</strong> and pre-selected. Pick a preset or enter a custom fee; nothing is substituted silently.
     Protocol takes a fixed 20% share of the trade fee (AMMORA_FEE_V1); the rest splits creator/partner per the Config.</p>
  <div class="presets">${FEE_PRESETS_BPS.map((b) => `<label><input type="radio" name="feePreset" value="${b}" ${b === PREFERRED_FEE_BPS ? "checked" : ""}> ${b / 100}%</label>`).join("")}</div>
  <label>Custom fee % (overrides preset) <input id="feeCustom" placeholder="e.g. 1.5"></label>
  <label>Template configId <input id="templateConfigId" value="1"></label>
  <label>Partner fee recipient <input id="partnerRecipient" placeholder="defaults to connected wallet"></label>
  <label>Leftover receiver <input id="leftoverReceiver" placeholder="defaults to connected wallet"></label>
  <button id="registerBtn">Preview Config registration</button>
</section>

<section>
  <h2>2 · Create token (creator)</h2>
  <p class="note"><strong>How:</strong> configId fills in automatically after Step 1 confirms (or type a registered one — it is saved on this phone). Name/Symbol/Metadata are pre-filled; edit if you like. Then tap <em>Preview token creation</em> → review → <em>Confirm &amp; sign in wallet</em>.</p>
  <label>configId <input id="launchConfigId" inputmode="numeric" placeholder="auto-filled after Step 1 confirms"></label>
  <label>Name <input id="tokenName" value="GIWA PUMP"></label>
  <label>Symbol <input id="tokenSymbol" value="PUMP"></label>
  <label>Metadata URI <input id="metadataURI" value="https://whale99999.github.io/giwa-pump/"></label>
  <button id="createBtn">Preview token creation</button>
</section>

<section>
  <h2>3 · Bonding-curve trade</h2>
  <h3>Wrap ETH → WETH (needed for buys)</h3>
  <p class="note">Buys settle in WETH, not native ETH. Wrap here first: enter amount → tap <em>Wrap ETH to WETH</em> → review preview → <em>Confirm &amp; sign in wallet</em>. Unwrap converts WETH back to ETH 1:1.</p>
  <label>Wrap / unwrap amount (ETH) <input id="wrapAmount" value="0.01" inputmode="decimal"></label>
  <p id="wethBalance">WETH balance: connect wallet to view</p>
  <button id="wrapBtn">Wrap ETH to WETH</button>
  <button id="unwrapBtn" class="ghost">Unwrap WETH to ETH</button>
  <button id="wethBalBtn" class="ghost">Refresh WETH balance</button>
  <label>Curve address <input id="curveAddress" placeholder="0x… (from launch receipt)"></label>
  <button id="loadCurveBtn" class="ghost">Load curve state</button>
  <div id="curveState"></div>
  <label>Amount (human units of input token) <input id="tradeAmount" placeholder="0.01"></label>
  <label>Slippage bps <input id="slippageBps" value="100"></label>
  <button id="buyBtn">Quote &amp; preview buy (quote → token)</button>
  <button id="sellBtn">Quote &amp; preview sell (token → quote)</button>
  <p class="note">Trades settle in the curve's quote ERC-20 (WETH). If you only hold native ETH, wrap it with the Wrap ETH to WETH preview above first — this app never wraps or approves silently; approvals are exact-amount previews.</p>
</section>

<section>
  <h2>4 · Graduation</h2>
  <button id="gradBtn" class="ghost">Check graduation (uses curve address above)</button>
  <div id="gradState"></div>
  <button id="migrateBtn">Preview migration</button>
</section>

<section id="preview"><p>No transaction preview yet.</p></section>
<section><h2>Log</h2><pre id="log"></pre></section>`;

const wrap = (fn: () => Promise<unknown>) => async () => {
  try { await fn(); } catch (e) { log(`Error: ${(e as Error).message}`); alert((e as Error).message); }
};
$("connectBtn").onclick = wrap(async () => {
  const a = await connectWallet();
  $("account").textContent = `Connected: ${a}`;
  log(`Connected ${a} on GIWA Sepolia`);
  await refreshWethBalance().catch(() => {});
});
$("registerBtn").onclick = wrap(previewRegisterConfig);
$("createBtn").onclick = wrap(previewCreateToken);
$("loadCurveBtn").onclick = wrap(loadCurve);
$("wrapBtn").onclick = wrap(previewWrap);
$("unwrapBtn").onclick = wrap(previewUnwrap);
$("wethBalBtn").onclick = wrap(async () => { if (!account) await connectWallet(); await refreshWethBalance(); });
$("buyBtn").onclick = wrap(() => previewTrade("buy"));
$("sellBtn").onclick = wrap(() => previewTrade("sell"));
$("gradBtn").onclick = wrap(loadGraduation);
$("migrateBtn").onclick = wrap(previewMigrate);
const configIdInput = $("launchConfigId") as HTMLInputElement;
if (savedConfigId()) configIdInput.value = savedConfigId();
configIdInput.addEventListener("input", () => saveConfigId(configIdInput.value.trim()));
log("GIWA PUMP ready. Connect a wallet with GIWA Sepolia test ETH to begin.");
discoverWallets().then((c) => { if (!c.length) showNoWalletHelp(); });
