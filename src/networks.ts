/**
 * Network profiles used to interpret x402 challenges.
 *
 * Kite entries follow the constants published by the Kite x402 gateway repos
 * (for example BrKDDD/kite-x402-hono `src/networks.ts`, which credits
 * gokite-ai/kite-x402-services). Other entries are the well-known USDC
 * deployments used by the x402 examples. Profiles only describe what an asset
 * is; they never prove that a payment settled.
 */

export type NetworkFamily = "eip155" | "solana";

export interface AssetProfile {
  /** Asset identifier as advertised: EVM token contract or SPL mint. */
  readonly asset: string;
  readonly symbol: string;
  readonly decimals: number;
}

export interface NetworkProfile {
  /** Canonical CAIP-2 identifier. */
  readonly caip2: string;
  /** x402 v1 legacy names that map to this network. */
  readonly legacyNames: readonly string[];
  readonly family: NetworkFamily;
  readonly label: string;
  readonly assets: readonly AssetProfile[];
}

export const KITE_MAINNET_CAIP2 = "eip155:2366";
export const KITE_TESTNET_CAIP2 = "eip155:2368";

export const NETWORK_PROFILES: readonly NetworkProfile[] = [
  {
    caip2: KITE_MAINNET_CAIP2,
    legacyNames: ["kite", "kite-mainnet"],
    family: "eip155",
    label: "Kite AI mainnet",
    assets: [
      {
        asset: "0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e",
        symbol: "USDC.e",
        decimals: 6,
      },
    ],
  },
  {
    caip2: KITE_TESTNET_CAIP2,
    legacyNames: ["kite-testnet"],
    family: "eip155",
    label: "Kite AI testnet",
    assets: [
      {
        asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
        symbol: "pieUSD",
        decimals: 18,
      },
    ],
  },
  {
    caip2: "eip155:8453",
    legacyNames: ["base"],
    family: "eip155",
    label: "Base",
    assets: [
      {
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        symbol: "USDC",
        decimals: 6,
      },
    ],
  },
  {
    caip2: "eip155:84532",
    legacyNames: ["base-sepolia"],
    family: "eip155",
    label: "Base Sepolia",
    assets: [
      {
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        symbol: "USDC",
        decimals: 6,
      },
    ],
  },
];

const CAIP2 = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/;

export interface ResolvedNetwork {
  /** Canonical CAIP-2 id when known, otherwise the normalized input. */
  readonly id: string;
  readonly family: NetworkFamily | "unknown";
  readonly profile?: NetworkProfile;
  readonly known: boolean;
}

/**
 * Resolves a v1 legacy name or a CAIP-2 id. Returns undefined for values that
 * are neither a known legacy name nor syntactically valid CAIP-2.
 */
export function resolveNetwork(value: string): ResolvedNetwork | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value) return undefined;
  const lower = trimmed.toLowerCase();
  for (const profile of NETWORK_PROFILES) {
    if (profile.caip2 === lower || profile.legacyNames.includes(lower)) {
      return {
        id: profile.caip2,
        family: profile.family,
        profile,
        known: true,
      };
    }
  }
  if (!CAIP2.test(trimmed)) return undefined;
  const namespace = lower.split(":")[0]!;
  const family =
    namespace === "eip155" ? "eip155" : namespace === "solana" ? "solana" : "unknown";
  // CAIP-2 namespaces are lowercase; references keep their case (Solana ids are case-sensitive).
  const reference = trimmed.slice(trimmed.indexOf(":") + 1);
  return { id: namespace + ":" + reference, family, known: false };
}

export function findAsset(
  profile: NetworkProfile | undefined,
  asset: string,
): AssetProfile | undefined {
  if (!profile) return undefined;
  return profile.assets.find((a) =>
    profile.family === "eip155"
      ? a.asset.toLowerCase() === asset.toLowerCase()
      : a.asset === asset,
  );
}
