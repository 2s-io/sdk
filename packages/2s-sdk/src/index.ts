/**
 * @2sio/sdk — typed client for the 2s.io pay-per-call AI agent API.
 *
 * Pass an EVM private key (or a pre-built signer) and call any endpoint —
 * the SDK auto-handles HTTP 402, signs an EIP-3009 payment authorization,
 * retries with the signature header, and returns the typed response. No
 * accounts, no API keys, no signup — buyers pay per call in USDC on Base.
 *
 *   ```ts
 *   import { TwoS } from '@2sio/sdk'
 *
 *   const client = new TwoS({ privateKey: process.env.EVM_PRIVATE_KEY as `0x${string}` })
 *   const result = await client.patents.search({ q: 'neural network', limit: 5 })
 *   console.log(result.data.hits)
 *   ```
 */

import { x402Client, x402HTTPClient } from '@x402/core/client'
import { registerExactEvmScheme } from '@x402/evm/exact/client'
import type { LocalAccount } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

import { createEndpoints, type Endpoints } from './endpoints.js'
import { loadSvmRegistrar, normalizeSolanaSecret, type SolanaKeyInput } from './svm.js'

export type { SolanaKeyInput } from './svm.js'

export interface TwoSConfig {
  /**
   * Hex EVM private key (`0x...`). The SDK wraps it with viem's
   * `privateKeyToAccount` internally — recommended convenience for most
   * users. Mutually exclusive with `signer`.
   */
  privateKey?: `0x${string}`
  /**
   * Pre-built viem `LocalAccount`. Use if you already have a custodial /
   * KMS-backed signer. Mutually exclusive with `privateKey`.
   */
  signer?: LocalAccount
  /**
   * Solana secret key. Accepts a base58 string (Phantom export / solana-cli
   * paper key), a raw 64-byte `Uint8Array`, or the 64-number JSON-array
   * format that `solana-keygen` writes. When set, the SDK auto-prefers
   * Solana settlement for any endpoint advertising a Solana entry in
   * `accepts` — agents holding SPL-USDC pay on Solana, not Base.
   *
   * Both EVM + Solana keys can be provided; the SDK picks per call based
   * on what the server advertised and what schemes you've registered.
   */
  solanaPrivateKey?: SolanaKeyInput
  /**
   * Internal-only API key. The public surface is x402-only; the bearer
   * path is reserved for pre-funded internal accounts until deposit
   * detection ships.
   * @internal
   */
  apiKey?: string
  /**
   * Override the default base URL. Defaults to `https://2s.io`.
   */
  baseUrl?: string
  /**
   * Try-before-you-buy mode. When `true`, the client makes a FREE trial call
   * on every request (no key, no wallet, no payment) so you can verify any
   * endpoint works before wiring payment. Trials are rate-limited server-side
   * to 1 call per endpoint per hour per client; once that's used the call
   * throws `TwoSError` with code `TRIAL_EXHAUSTED`. Drop `trial` and pass a
   * `privateKey`/`signer` to pay per call for unlimited access.
   *
   * Example:
   *   const trial = new TwoS({ trial: true })
   *   await trial.validate.iban({ iban: 'GB82WEST12345698765432' }) // free
   */
  trial?: boolean
  /**
   * Optional per-call USD ceiling: calls advertising a higher price are
   * refused locally without signing. OPT-IN — there is NO default cap (2s
   * prices each endpoint by its own cost/margin; some are intentionally
   * premium, e.g. heavy AI/transcription). Set this if YOU want a local guard.
   */
  maxPriceUsd?: number
  /**
   * Addresses this client is allowed to pay. Defaults to the 2s.io treasury
   * (`TWOS_TREASURY`): a 402 asking for payment to ANY other address is
   * refused locally with `PaymentRefusedError` (code `PAYTO_NOT_ALLOWED`)
   * before anything is signed — so a compromised server, a malicious proxy
   * behind `baseUrl`, or a lookalike domain can't redirect your funds.
   * Only override this if you run your own compatible server. EVM addresses
   * compare case-insensitively; Solana addresses exactly.
   */
  allowedPayTo?: readonly string[]
  /**
   * `(network, asset)` pairs this client will sign for. Defaults to USDC on
   * Base and USDC on Solana (`TWOS_ALLOWED_ASSETS`). A 402 asking for any other
   * token is refused with code `ASSET_NOT_ALLOWED` — the price ceiling assumes
   * a USD stablecoin, so an unexpected asset (e.g. an 8-decimal BTC token)
   * would otherwise be mis-priced. Only override this alongside `allowedPayTo`
   * when you run your own compatible server; list USD-pegged stablecoins only
   * and set `decimals` if it isn't 6. EVM assets compare case-insensitively.
   */
  allowedAssets?: readonly AllowedAsset[]
  /**
   * Optional hook fired before payment is signed, with the exact
   * requirement that will be signed. Return `false` to abort.
   */
  onPaymentRequested?: (info: {
    url: string
    amountUsd: number
    network: string
    payTo: string
  }) => boolean | Promise<boolean>
}

export interface CallResult<T> {
  /** Parsed response body. */
  data: T
  /** Settlement metadata when x402 was used. */
  settlement?: {
    txHash: string | null
    network: string | null
    success: boolean
  }
  /** Balance after debit when bearer was used. */
  balanceUsd?: number
  /** Endpoint id (e.g. `'patents.search'`). */
  endpoint: string
  /** Final amount paid in USD. */
  costUsd: number
}

export type PaymentRefusedCode =
  | 'PAYTO_NOT_ALLOWED'
  | 'ASSET_NOT_ALLOWED'
  | 'TRANSFER_METHOD_NOT_ALLOWED'
  | 'TIMEOUT_TOO_LONG'
  | 'PRICE_CEILING'
  | 'HOOK_DENIED'

export class PaymentRefusedError extends Error {
  constructor(
    message: string,
    public readonly url: string,
    public readonly advertisedUsd: number,
    /** Why the payment was refused (undefined only for legacy callers). */
    public readonly code?: PaymentRefusedCode,
  ) {
    super(message)
    this.name = 'PaymentRefusedError'
  }
}

/**
 * The 2s.io treasury — the ONLY addresses 2s.io ever asks to be paid. Also
 * published at https://2s.io/.well-known/x402 and in lib/payments/treasury.ts
 * server-side. Rotating it requires a new SDK release, on purpose: an
 * attacker would have to compromise both the server and this package.
 */
export const TWOS_TREASURY = {
  evm: '0x2b6D4988Db4723E6908Db86Ab2b8dFBc51FC32C5',
  solana: 'TW6ntaGzvj63ZgPjszd4FCGmVTGfzv1MAYZbjYcyWhn',
} as const

/** A `(network, asset)` pair the client may sign a payment in. */
export interface AllowedAsset {
  /** CAIP-2 network id, e.g. `eip155:8453`. */
  network: string
  /** Token contract (EVM) or mint (Solana). */
  asset: string
  /** Token decimals used to convert `amount` to USD. Default 6. */
  decimals?: number
}

/**
 * The assets 2s.io charges in: USDC on Base mainnet and USDC on Solana
 * mainnet. Anything else is refused before signing.
 */
export const TWOS_ALLOWED_ASSETS: readonly AllowedAsset[] = Object.freeze([
  Object.freeze({ network: 'eip155:8453', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 }),
  Object.freeze({ network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 }),
])

/**
 * Longest authorization window the client will sign. The x402 EVM scheme
 * sets `validBefore = now + maxTimeoutSeconds`, so a server could otherwise
 * ask for a signature that stays redeemable for days.
 */
export const MAX_PAYMENT_TIMEOUT_SECONDS = 300

/** Minimal shape of an x402 v2 `accepts[]` entry. */
export interface PaymentOption {
  scheme: string
  network: string
  amount: string
  payTo: string
  asset?: string
  maxTimeoutSeconds?: number
  extra?: Record<string, unknown>
  [k: string]: unknown
}

/** Reasons `checkPaymentOption` can refuse an `accepts[]` entry. */
export type PaymentOptionRefusal = Exclude<PaymentRefusedCode, 'PRICE_CEILING' | 'HOOK_DENIED'>

const isEvm = (network: string) => network.startsWith('eip155:')

function sameAddress(network: string, a: string, b: string): boolean {
  return isEvm(network) ? a.toLowerCase() === b.toLowerCase() : a === b
}

function payToAllowed(option: PaymentOption, allowed: readonly string[]): boolean {
  if (typeof option.payTo !== 'string' || option.payTo.length === 0) return false
  return allowed.some((a) => sameAddress(option.network, a, option.payTo))
}

function matchAsset(option: PaymentOption, allowed: readonly AllowedAsset[]): AllowedAsset | undefined {
  const asset = option.asset
  if (typeof asset !== 'string' || asset.length === 0) return undefined
  return allowed.find((a) => a.network === option.network && sameAddress(option.network, a.asset, asset))
}

/**
 * Pure: why this entry may not be signed, or null if it may. Checks run in a
 * fixed order: payee, asset, transfer method, validity window.
 */
export function checkPaymentOption(
  option: PaymentOption,
  opts: { allowedPayTo: readonly string[]; allowedAssets?: readonly AllowedAsset[] },
): PaymentOptionRefusal | null {
  if (!payToAllowed(option, opts.allowedPayTo)) return 'PAYTO_NOT_ALLOWED'
  if (!matchAsset(option, opts.allowedAssets ?? TWOS_ALLOWED_ASSETS)) return 'ASSET_NOT_ALLOWED'
  if (isEvm(option.network)) {
    // @x402/evm signs a Permit2 transfer when extra.assetTransferMethod is
    // 'permit2', which can move any token already approved to Permit2. Only
    // EIP-3009 (USDC's native transfer authorization) is accepted.
    const extra = option.extra
    const method = extra && typeof extra === 'object' ? extra.assetTransferMethod : undefined
    if (method !== undefined && method !== 'eip3009') return 'TRANSFER_METHOD_NOT_ALLOWED'
  }
  const t = option.maxTimeoutSeconds
  if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0 || t > MAX_PAYMENT_TIMEOUT_SECONDS) return 'TIMEOUT_TOO_LONG'
  return null
}

/**
 * Pure: an entry's atomic `amount` in USD, using the decimals of the matching
 * allowed asset (default 6). NaN for anything that isn't a plain non-negative
 * integer string.
 */
export function paymentAmountUsd(
  option: PaymentOption,
  allowedAssets: readonly AllowedAsset[] = TWOS_ALLOWED_ASSETS,
): number {
  if (typeof option.amount !== 'string' || !/^[0-9]{1,30}$/.test(option.amount)) return NaN
  const decimals = matchAsset(option, allowedAssets)?.decimals ?? 6
  return Number(option.amount) / 10 ** decimals
}

/**
 * Pure: choose the `accepts[]` entry this client will sign — the first one
 * (server order) that it has a signer for AND that passes `checkPaymentOption`
 * (payee, asset, transfer method, validity window). Otherwise returns the
 * reason the first signable entry was refused. Exported for tests/advanced use.
 */
export function selectPaymentOption(
  accepts: readonly PaymentOption[],
  opts: { evm: boolean; solana: boolean; allowedPayTo: readonly string[]; allowedAssets?: readonly AllowedAsset[] },
): { option: PaymentOption } | { error: 'NO_SUPPORTED_NETWORK' | PaymentOptionRefusal; rejected?: PaymentOption } {
  const signable = accepts.filter(
    (a) =>
      a?.scheme === 'exact' &&
      typeof a.network === 'string' &&
      ((opts.evm && isEvm(a.network)) || (opts.solana && a.network.startsWith('solana:'))),
  )
  if (signable.length === 0) return { error: 'NO_SUPPORTED_NETWORK' }
  let first: PaymentOptionRefusal | null = null
  for (const a of signable) {
    const why = checkPaymentOption(a, opts)
    if (why === null) return { option: a }
    first ??= why
  }
  return { error: first ?? 'PAYTO_NOT_ALLOWED', rejected: signable[0] }
}

const REFUSAL_HINT: Record<PaymentOptionRefusal, string> = {
  PAYTO_NOT_ALLOWED: 'not a 2s.io treasury address. If you run your own compatible server, pass allowedPayTo.',
  ASSET_NOT_ALLOWED: 'asset is not USDC on Base/Solana. If you run your own compatible server, pass allowedAssets.',
  TRANSFER_METHOD_NOT_ALLOWED: 'only EIP-3009 transfer authorizations are signed (Permit2 is refused).',
  TIMEOUT_TOO_LONG: `authorization window (maxTimeoutSeconds) must be 1-${MAX_PAYMENT_TIMEOUT_SECONDS} seconds.`,
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Pure: validate a base URL — https only, except plain http on loopback for
 * local development. Returns it without a trailing slash, or throws.
 */
export function validateBaseUrl(raw: string): string {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new Error(`@2sio/sdk: baseUrl is not a valid URL: ${String(raw).slice(0, 100)}`)
  }
  if (u.username || u.password) throw new Error('@2sio/sdk: baseUrl must not contain credentials')
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname))) {
    throw new Error('@2sio/sdk: baseUrl must use https:// (plain http only for localhost / 127.0.0.1 / [::1])')
  }
  if (u.search || u.hash) throw new Error('@2sio/sdk: baseUrl must not contain a query string or fragment')
  return u.toString().replace(/\/+$/, '')
}

export class TwoSError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string | null,
    public readonly url: string,
  ) {
    super(message)
    this.name = 'TwoSError'
  }
}

const DEFAULT_BASE = 'https://2s.io'
// No default price ceiling — 2s prices each endpoint by its own cost/margin and
// some are intentionally premium. Callers opt into a local cap via maxPriceUsd.
const DEFAULT_MAX_PRICE = Infinity

/**
 * Main client. Construct once, reuse across calls. Endpoint methods are
 * namespaced (`client.patents.search`, `client.ai.summarize`, etc.).
 */
/**
 * The config as exposed on `client.config`: everything except key material.
 * `privateKey`, `solanaPrivateKey`, `signer` and `apiKey` live in private
 * class fields so `console.log(client)` / `util.inspect` can't print them.
 */
export type PublicTwoSConfig = Readonly<Omit<TwoSConfig, 'privateKey' | 'solanaPrivateKey' | 'signer' | 'apiKey'>> & {
  /** Address of the configured EVM signer, if any. */
  readonly evmAddress?: `0x${string}`
  /** True when a Solana key was configured. */
  readonly hasSolanaKey: boolean
}

export class TwoS {
  /** Resolved runtime config, with all key material stripped. */
  public readonly config: PublicTwoSConfig
  #signer: LocalAccount | undefined
  #solanaSecret: Uint8Array | undefined
  #apiKey: string | undefined
  #baseUrl: string
  /** Cached x402 HTTP client (lazy — only built when the first x402 call lands). */
  #x402: x402HTTPClient | null = null
  /** All endpoint methods, namespaced by group. */
  public readonly endpoints: Endpoints

  // Per-group accessors mirroring `client.endpoints.<group>` for terser code.
  public readonly account: Endpoints['account']
  public readonly batch: Endpoints['batch']
  public readonly agriculture: Endpoints['agriculture']
  public readonly soil: Endpoints['soil']
  public readonly music: Endpoints['music']
  public readonly maritime: Endpoints['maritime']
  public readonly labor: Endpoints['labor']
  public readonly occupation: Endpoints['occupation']
  public readonly telecom: Endpoints['telecom']
  public readonly ai: Endpoints['ai']
  public readonly airport: Endpoints['airport']
  public readonly barcode: Endpoints['barcode']
  public readonly calendar: Endpoints['calendar']
  public readonly census: Endpoints['census']
  public readonly climate: Endpoints['climate']
  public readonly countdown: Endpoints['countdown']
  public readonly watchers: Endpoints['watchers']
  public readonly markets: Endpoints['markets']
  public readonly store: Endpoints['store']
  public readonly lock: Endpoints['lock']
  public readonly pubsub: Endpoints['pubsub']
  public readonly queue: Endpoints['queue']
  public readonly schedule: Endpoints['schedule']
  public readonly class: Endpoints['class']
  public readonly tcg: Endpoints['tcg']
  public readonly crypto: Endpoints['crypto']
  public readonly html: Endpoints['html']
  public readonly tls: Endpoints['tls']
  public readonly dns: Endpoints['dns']
  public readonly domain: Endpoints['domain']
  public readonly earth: Endpoints['earth']
  public readonly finance: Endpoints['finance']
  public readonly geo: Endpoints['geo']
  public readonly geocode: Endpoints['geocode']
  public readonly hash: Endpoints['hash']
  public readonly validate: Endpoints['validate']
  public readonly convert: Endpoints['convert']
  public readonly iso: Endpoints['iso']
  public readonly tax: Endpoints['tax']
  public readonly inflation: Endpoints['inflation']
  public readonly econ: Endpoints['econ']
  public readonly edi: Endpoints['edi']
  public readonly factcheck: Endpoints['factcheck']
  public readonly aviation: Endpoints['aviation']
  public readonly dev: Endpoints['dev']
  public readonly time: Endpoints['time']
  public readonly water: Endpoints['water']
  public readonly trade: Endpoints['trade']
  public readonly image: Endpoints['image']
  public readonly ipinfo: Endpoints['ipinfo']
  public readonly business: Endpoints['business']
  public readonly law: Endpoints['law']
  public readonly search: Endpoints['search']
  public readonly security: Endpoints['security']
  public readonly flight: Endpoints['flight']
  public readonly stocks: Endpoints['stocks']
  public readonly transcribe: Endpoints['transcribe']
  public readonly nutrition: Endpoints['nutrition']
  public readonly person: Endpoints['person']
  public readonly tld: Endpoints['tld']
  public readonly papers: Endpoints['papers']
  public readonly patents: Endpoints['patents']
  public readonly quakes: Endpoints['quakes']
  public readonly sunrise: Endpoints['sunrise']
  public readonly tides: Endpoints['tides']
  public readonly medical: Endpoints['medical']
  public readonly net: Endpoints['net']
  public readonly product: Endpoints['product']
  public readonly research: Endpoints['research']
  public readonly timezone: Endpoints['timezone']
  public readonly url: Endpoints['url']
  public readonly weather: Endpoints['weather']
  public readonly wikipedia: Endpoints['wikipedia']
  public readonly poi: Endpoints['poi']
  public readonly phone: Endpoints['phone']
  public readonly text: Endpoints['text']
  public readonly space: Endpoints['space']
  public readonly bio: Endpoints['bio']
  public readonly vehicle: Endpoints['vehicle']
  public readonly gov: Endpoints['gov']
  public readonly agent: Endpoints['agent']
  public readonly chem: Endpoints['chem']
  public readonly bank: Endpoints['bank']
  public readonly license: Endpoints['license']
  public readonly health: Endpoints['health']
  public readonly nonprofit: Endpoints['nonprofit']
  public readonly worldbank: Endpoints['worldbank']
  public readonly book: Endpoints['book']
  public readonly clinical: Endpoints['clinical']
  public readonly code: Endpoints['code']
  public readonly wikidata: Endpoints['wikidata']
  public readonly paper: Endpoints['paper']
  public readonly registry: Endpoints['registry']
  public readonly fx: Endpoints['fx']
  public readonly bls: Endpoints['bls']
  public readonly country: Endpoints['country']
  public readonly news: Endpoints['news']
  public readonly food: Endpoints['food']
  public readonly word: Endpoints['word']
  public readonly edu: Endpoints['edu']
  public readonly energy: Endpoints['energy']
  public readonly park: Endpoints['park']
  public readonly recreation: Endpoints['recreation']
  public readonly job: Endpoints['job']
  public readonly property: Endpoints['property']
  public readonly treasury: Endpoints['treasury']
  public readonly email: Endpoints['email']
  public readonly travel: Endpoints['travel']
  public readonly chinese: Endpoints['chinese']
  public readonly feedback: Endpoints['feedback']
  public readonly github: Endpoints['github']
  public readonly predict: Endpoints['predict']
  public readonly sports: Endpoints['sports']

  constructor(config: TwoSConfig = {}) {
    if (config.privateKey && config.signer) {
      throw new Error(
        '@2sio/sdk: pass either `privateKey` OR `signer`, not both.',
      )
    }
    let signer = config.signer
    if (!signer && config.privateKey) {
      // Normalize so callers can pass either '0x...' or a bare hex string.
      const k = config.privateKey.startsWith('0x') ? config.privateKey : (`0x${config.privateKey}` as `0x${string}`)
      signer = privateKeyToAccount(k)
    }
    // Solana secret is normalized to 64-byte form here (sync); the actual
    // @solana/kit signer object is built lazily in `getX402Client()` so
    // EVM-only callers never pay the Solana SDK import cost.
    let solanaSecretBytes: Uint8Array | undefined
    if (config.solanaPrivateKey !== undefined) {
      solanaSecretBytes = normalizeSolanaSecret(config.solanaPrivateKey)
    }
    // Validate before storing anything so a bad URL never gets a signer.
    this.#baseUrl = validateBaseUrl(config.baseUrl ?? DEFAULT_BASE)
    // Copy the secrets into private fields and drop them from the public
    // config. Copy the Solana bytes so the caller's buffer isn't aliased.
    const { privateKey: _pk, solanaPrivateKey: _sk, signer: _s, apiKey, ...rest } = config
    this.#signer = signer
    this.#solanaSecret = solanaSecretBytes ? new Uint8Array(solanaSecretBytes) : undefined
    this.#apiKey = apiKey
    this.config = Object.freeze({
      ...rest,
      allowedPayTo: rest.allowedPayTo ? Object.freeze([...rest.allowedPayTo]) : undefined,
      allowedAssets: rest.allowedAssets ? Object.freeze(rest.allowedAssets.map((a) => Object.freeze({ ...a }))) : undefined,
      evmAddress: signer?.address,
      hasSolanaKey: Boolean(solanaSecretBytes),
    })
    if (!signer && !solanaSecretBytes && !apiKey && !config.trial) {
      throw new Error(
        "@2sio/sdk: TwoS requires `privateKey: '0x...'` (recommended), `solanaPrivateKey`, a pre-built `signer`, or `trial: true` for free try-before-you-buy calls.",
      )
    }
    this.endpoints = createEndpoints(this)
    this.account = this.endpoints.account
    this.batch = this.endpoints.batch
    this.agriculture = this.endpoints.agriculture
    this.soil = this.endpoints.soil
    this.music = this.endpoints.music
    this.maritime = this.endpoints.maritime
    this.labor = this.endpoints.labor
    this.occupation = this.endpoints.occupation
    this.telecom = this.endpoints.telecom
    this.ai = this.endpoints.ai
    this.airport = this.endpoints.airport
    this.barcode = this.endpoints.barcode
    this.calendar = this.endpoints.calendar
    this.census = this.endpoints.census
    this.climate = this.endpoints.climate
    this.countdown = this.endpoints.countdown
    this.watchers = this.endpoints.watchers
    this.markets = this.endpoints.markets
    this.store = this.endpoints.store
    this.lock = this.endpoints.lock
    this.pubsub = this.endpoints.pubsub
    this.queue = this.endpoints.queue
    this.schedule = this.endpoints.schedule
    this.class = this.endpoints.class
    this.tcg = this.endpoints.tcg
    this.crypto = this.endpoints.crypto
    this.time = this.endpoints.time
    this.html = this.endpoints.html
    this.tls = this.endpoints.tls
    this.dns = this.endpoints.dns
    this.domain = this.endpoints.domain
    this.earth = this.endpoints.earth
    this.finance = this.endpoints.finance
    this.geo = this.endpoints.geo
    this.geocode = this.endpoints.geocode
    this.hash = this.endpoints.hash
    this.validate = this.endpoints.validate
    this.convert = this.endpoints.convert
    this.iso = this.endpoints.iso
    this.tax = this.endpoints.tax
    this.inflation = this.endpoints.inflation
    this.econ = this.endpoints.econ
    this.edi = this.endpoints.edi
    this.factcheck = this.endpoints.factcheck
    this.aviation = this.endpoints.aviation
    this.dev = this.endpoints.dev
    this.water = this.endpoints.water
    this.trade = this.endpoints.trade
    this.image = this.endpoints.image
    this.ipinfo = this.endpoints.ipinfo
    this.business = this.endpoints.business
    this.law = this.endpoints.law
    this.search = this.endpoints.search
    this.security = this.endpoints.security
    this.flight = this.endpoints.flight
    this.stocks = this.endpoints.stocks
    this.transcribe = this.endpoints.transcribe
    this.nutrition = this.endpoints.nutrition
    this.person = this.endpoints.person
    this.tld = this.endpoints.tld
    this.papers = this.endpoints.papers
    this.patents = this.endpoints.patents
    this.quakes = this.endpoints.quakes
    this.sunrise = this.endpoints.sunrise
    this.tides = this.endpoints.tides
    this.medical = this.endpoints.medical
    this.net = this.endpoints.net
    this.product = this.endpoints.product
    this.research = this.endpoints.research
    this.timezone = this.endpoints.timezone
    this.url = this.endpoints.url
    this.weather = this.endpoints.weather
    this.wikipedia = this.endpoints.wikipedia
    this.poi = this.endpoints.poi
    this.phone = this.endpoints.phone
    this.text = this.endpoints.text
    this.space = this.endpoints.space
    this.bio = this.endpoints.bio
    this.vehicle = this.endpoints.vehicle
    this.gov = this.endpoints.gov
    this.agent = this.endpoints.agent
    this.chem = this.endpoints.chem
    this.bank = this.endpoints.bank
    this.license = this.endpoints.license
    this.health = this.endpoints.health
    this.nonprofit = this.endpoints.nonprofit
    this.worldbank = this.endpoints.worldbank
    this.book = this.endpoints.book
    this.clinical = this.endpoints.clinical
    this.code = this.endpoints.code
    this.wikidata = this.endpoints.wikidata
    this.paper = this.endpoints.paper
    this.registry = this.endpoints.registry
    this.fx = this.endpoints.fx
    this.bls = this.endpoints.bls
    this.country = this.endpoints.country
    this.news = this.endpoints.news
    this.food = this.endpoints.food
    this.word = this.endpoints.word
    this.edu = this.endpoints.edu
    this.energy = this.endpoints.energy
    this.park = this.endpoints.park
    this.recreation = this.endpoints.recreation
    this.job = this.endpoints.job
    this.property = this.endpoints.property
    this.treasury = this.endpoints.treasury
    this.email = this.endpoints.email
    this.travel = this.endpoints.travel
    this.chinese = this.endpoints.chinese
    this.feedback = this.endpoints.feedback
    this.github = this.endpoints.github
    this.predict = this.endpoints.predict
    this.sports = this.endpoints.sports
  }

  /** Base URL with no trailing slash. */
  get baseUrl(): string {
    return this.#baseUrl
  }

  async #getX402Client(): Promise<x402HTTPClient> {
    if (this.#x402) return this.#x402
    if (!this.#signer && !this.#solanaSecret) {
      throw new Error(
        '@2sio/sdk: x402 call attempted but no signer was configured (EVM `signer`/`privateKey` or `solanaPrivateKey`).',
      )
    }
    const c = new x402Client()
    // Register EVM scheme when we have a viem account. The HTTPClient
    // walks `accepts[]` from the server and picks the first entry it
    // can satisfy — so registering both schemes is safe.
    if (this.#signer) {
      registerExactEvmScheme(c, { signer: this.#signer })
    }
    if (this.#solanaSecret) {
      // Lazy-load the Solana SDK (~600KB of @solana/kit) ONLY when a
      // caller actually configured a Solana key. EVM-only consumers
      // never pay this cost.
      const registrar = await loadSvmRegistrar()
      const svmSigner = await registrar.buildSigner(this.#solanaSecret)
      registrar.registerScheme(c, svmSigner)
    }
    this.#x402 = new x402HTTPClient(c)
    return this.#x402
  }

  /**
   * Low-level request. Endpoint methods use this internally. Public so
   * advanced callers can hit endpoints that aren't typed yet.
   */
  async request<T = unknown>(input: {
    method: 'GET' | 'POST'
    path: string
    query?: Record<string, string | number | boolean | undefined | null>
    body?: unknown
    endpoint: string
  }): Promise<CallResult<T>> {
    const url = this.buildUrl(input.path, input.query)
    const init: RequestInit = { method: input.method }
    const headers: Record<string, string> = {}
    if (input.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(input.body)
    }
    if (this.#apiKey) {
      headers.Authorization = `Bearer ${this.#apiKey}`
    }
    // Try-before-you-buy: ask the server for a free trial call. The server
    // runs the real handler (rate-limited to 1/endpoint/hour/client) and never
    // settles a payment.
    if (this.config.trial) {
      headers['X-2s-Trial'] = '1'
    }
    init.headers = headers

    // Probe — bearer mode succeeds directly; x402 mode gets a 402.
    let res = await fetch(url, init)
    if (res.status !== 402) return this.parseResponse<T>(res, input.endpoint, url)

    // Trial mode never pays: a 402 means the free trial for this endpoint is
    // exhausted (or it's not trial-eligible). Surface a clear, actionable error
    // instead of trying to sign a payment we have no key for.
    if (this.config.trial) {
      const b = (await res.json().catch(() => ({}))) as { error?: { message?: string } }
      throw new TwoSError(
        b.error?.message ??
          'Free trial unavailable for this endpoint right now (1 call/endpoint/hour). Pass a privateKey or signer to pay per call for unlimited access.',
        402,
        'TRIAL_EXHAUSTED',
        url,
      )
    }

    // 402 path: parse PaymentRequired, check ceiling, sign, retry.
    const http = await this.#getX402Client()
    const body = await res.json().catch(() => ({}))
    const required = http.getPaymentRequiredResponse(
      (n) => res.headers.get(n),
      body,
    )
    if (!required.accepts?.length) {
      throw new TwoSError('402 missing accepts[]', 402, 'BAD_402', url)
    }
    // Pick the exact entry we will sign, so every check below (payee pin,
    // asset, transfer method, validity window, price ceiling, hook) applies
    // to what actually gets signed.
    const allowedAssets = this.config.allowedAssets ?? TWOS_ALLOWED_ASSETS
    const picked = selectPaymentOption(required.accepts as unknown as PaymentOption[], {
      evm: Boolean(this.#signer),
      solana: Boolean(this.#solanaSecret),
      allowedPayTo: this.config.allowedPayTo ?? [TWOS_TREASURY.evm, TWOS_TREASURY.solana],
      allowedAssets,
    })
    if ('error' in picked) {
      if (picked.error !== 'NO_SUPPORTED_NETWORK') {
        const r = picked.rejected!
        throw new PaymentRefusedError(
          `@2sio/sdk: refusing to pay ${String(r.payTo).slice(0, 80)} in ${String(r.asset ?? '?').slice(0, 80)} on ` +
            `${String(r.network).slice(0, 60)} — ${REFUSAL_HINT[picked.error]}`,
          url,
          paymentAmountUsd(r, allowedAssets),
          picked.error,
        )
      }
      throw new TwoSError(
        '402 offers no payment option this client can sign (configure an EVM signer or solanaPrivateKey).',
        402,
        'NO_SUPPORTED_NETWORK',
        url,
      )
    }
    const requirement = picked.option
    const amountUsd = paymentAmountUsd(requirement, allowedAssets)
    const maxPrice = this.config.maxPriceUsd ?? DEFAULT_MAX_PRICE
    if (!Number.isFinite(amountUsd) || amountUsd < 0 || (Number.isFinite(maxPrice) && amountUsd > maxPrice)) {
      throw new PaymentRefusedError(
        `@2sio/sdk: endpoint advertised $${amountUsd} > maxPriceUsd $${maxPrice}`,
        url,
        amountUsd,
        'PRICE_CEILING',
      )
    }
    if (this.config.onPaymentRequested) {
      const ok = await this.config.onPaymentRequested({
        url,
        amountUsd,
        network: requirement.network,
        payTo: requirement.payTo,
      })
      if (!ok) {
        throw new PaymentRefusedError(
          '@2sio/sdk: payment refused by onPaymentRequested hook',
          url,
          amountUsd,
          'HOOK_DENIED',
        )
      }
    }

    // Hand the x402 client ONLY the vetted entry, so it can't pick another.
    const payload = await http.createPaymentPayload({
      ...required,
      accepts: [requirement as unknown as (typeof required.accepts)[number]],
    })
    const sigHeaders = http.encodePaymentSignatureHeader(payload)
    // Never let a redirect carry the signed payment header somewhere else.
    try {
      res = await fetch(url, {
        method: input.method,
        headers: { ...headers, ...sigHeaders },
        body: init.body,
        redirect: 'error',
      })
    } catch (e) {
      throw new TwoSError(
        `paid request failed (redirects are refused on paid calls): ${e instanceof Error ? e.message : String(e)}`,
        0,
        'PAID_REQUEST_FAILED',
        url,
      )
    }
    return this.parseResponse<T>(res, input.endpoint, url)
  }

  private buildUrl(
    path: string,
    query?: Record<string, string | number | boolean | undefined | null>,
  ): string {
    // `path` is relative to baseUrl; refuse anything that would resolve to
    // another origin (`//host/...`, `\\host`, absolute URLs).
    if (typeof path !== 'string' || /^[\\/]{2}|^[a-z][a-z0-9+.-]*:/i.test(path.replace(/^\s+/, ''))) {
      throw new Error(`@2sio/sdk: request path must be relative to baseUrl, got ${String(path).slice(0, 100)}`)
    }
    const base = new URL(this.baseUrl)
    const u = new URL(path.startsWith('/') ? path : `/${path}`, this.baseUrl)
    if (u.origin !== base.origin) {
      throw new Error(`@2sio/sdk: request path resolves outside baseUrl: ${String(path).slice(0, 100)}`)
    }
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null) continue
        u.searchParams.set(k, String(v))
      }
    }
    return u.toString()
  }

  private async parseResponse<T>(
    res: Response,
    endpoint: string,
    url: string,
  ): Promise<CallResult<T>> {
    const ct = res.headers.get('content-type') ?? ''
    const txHash = res.headers.get('x-payment-tx')
    let settlement: CallResult<T>['settlement']
    const respHdr =
      res.headers.get('payment-response') ?? res.headers.get('x-payment-response')
    if (respHdr) {
      try {
        const decoded = JSON.parse(Buffer.from(respHdr, 'base64').toString('utf-8'))
        settlement = {
          txHash: decoded.transaction ?? txHash ?? null,
          network: decoded.network ?? null,
          success: !!decoded.success,
        }
      } catch {
        if (txHash) settlement = { txHash, network: null, success: true }
      }
    }

    if (ct.includes('application/json')) {
      const json = (await res.json()) as {
        data?: unknown
        meta?: { cost?: { usd?: number }; balance?: { usd?: number } }
        error?: { code?: string; message?: string }
      }
      if (!res.ok) {
        throw new TwoSError(
          json.error?.message ?? `HTTP ${res.status}`,
          res.status,
          json.error?.code ?? null,
          url,
        )
      }
      return {
        data: (json.data as T) ?? (json as T),
        settlement,
        balanceUsd: json.meta?.balance?.usd,
        endpoint,
        costUsd: json.meta?.cost?.usd ?? 0,
      }
    }

    // Binary endpoints (barcode, image, countdown.gif) — surface bytes.
    if (!res.ok) {
      const txt = await res.text()
      throw new TwoSError(`HTTP ${res.status}: ${txt.slice(0, 200)}`, res.status, null, url)
    }
    const bytes = new Uint8Array(await res.arrayBuffer())
    return {
      data: bytes as unknown as T,
      settlement,
      endpoint,
      costUsd: 0,
    }
  }
}

export type { Endpoints, Normalized } from './endpoints.js'
export * from './types.js'
