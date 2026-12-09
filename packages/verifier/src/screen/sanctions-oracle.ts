// packages/verifier/src/screen/sanctions-oracle.ts — OFAC sanctions screen via the Chainalysis oracle. SERVER-SIDE.
//
// Chainalysis published OFAC SDN crypto addresses on chain, free and keyless:
//   Ethereum mainnet 0x40C57923924B5c5c5455c48D93317139ADDaC8fb  isSanctioned(address) view returns (bool)
//   (https://go.chainalysis.com/chainalysis-oracle-docs.html)
// Note: Chainalysis stopped updating this contract in March 2026. For post-March 2026 designations,
// pass another actively maintained oracle address via `cfg.oracle`, or use `sanctionsHttpScreen` below.
// The oracle lives on mainnet, not Sepolia, so it is read through a mainnet RPC regardless of which chain the fleet
// is on. Every failure is { status: "unknown" } (never "clean", never a throw); only definite answers are cached.

import { type Address, createPublicClient, getAddress, http, parseAbi } from "viem";
import type { Screen, ScreenResult } from "../types";

export const CHAINALYSIS_SANCTIONS_ORACLE: Address = "0x40C57923924B5c5c5455c48D93317139ADDaC8fb";
export const SANCTIONS_DEFAULT_RPC_URL = "https://ethereum-rpc.publicnode.com";
export const SANCTIONS_API_DEFAULT_BASE_URL = "https://eaglevirtual.com";

const ORACLE_ABI = parseAbi(["function isSanctioned(address addr) view returns (bool)"]);

export type SanctionsOracleConfig = {
  /** Mainnet RPC used to read the oracle. Default https://ethereum-rpc.publicnode.com */
  rpcUrl?: string;
  /** Default: the Chainalysis mainnet oracle. */
  oracle?: Address;
  /** Per-request timeout. Default 4000 ms. */
  timeoutMs?: number;
  /** Per-address cache TTL for clean/flagged answers. Default 5 minutes (the list changes rarely). */
  cacheTtlMs?: number;
  /** Injected for tests. Default: a readContract against the oracle. */
  isSanctioned?: (address: Address) => Promise<boolean>;
  /** Injected for tests. Default Date.now. */
  now?: () => number;
};

export function sanctionsOracleScreen(cfg: SanctionsOracleConfig = {}): Screen {
  const oracle = cfg.oracle ?? CHAINALYSIS_SANCTIONS_ORACLE;
  const ttl = cfg.cacheTtlMs ?? 5 * 60_000;
  const now = cfg.now ?? Date.now;
  let lookup = cfg.isSanctioned;
  if (!lookup) {
    const client = createPublicClient({ transport: http(cfg.rpcUrl ?? SANCTIONS_DEFAULT_RPC_URL, { timeout: cfg.timeoutMs ?? 4000, retryCount: 1 }) });
    lookup = (address) => client.readContract({ address: oracle, abi: ORACLE_ABI, functionName: "isSanctioned", args: [address] });
  }
  const cache = new Map<string, { at: number; r: ScreenResult }>();

  return async (address) => {
    const a = getAddress(address);
    const hit = cache.get(a);
    if (hit && now() - hit.at < ttl) return hit.r;
    let r: ScreenResult;
    try {
      r = (await lookup!(a))
        ? { status: "flagged", reason: "on the OFAC sanctions list (Chainalysis oracle, Ethereum mainnet)" }
        : { status: "clean", reason: "not on the OFAC sanctions list (Chainalysis oracle)" };
    } catch (err) {
      return { status: "unknown", reason: `sanctions oracle unreachable: ${(err as Error).message.split("\n")[0]}` };
    }
    cache.set(a, { at: now(), r });
    return r;
  };
}

export type SanctionsHttpConfig = {
  /** Base URL implementing GET /v1/check/{address}?only=sanctions. Default https://eaglevirtual.com (keyless, 10 lists). */
  baseUrl?: string;
  /** Optional server-side Bearer key (never send from a browser). */
  apiKey?: string;
  /** Per-request timeout. Default 4000 ms. */
  timeoutMs?: number;
  /** Per-address cache TTL for clean/flagged answers. Default 5 minutes. */
  cacheTtlMs?: number;
  /** Injected for tests. Default globalThis.fetch. */
  fetch?: typeof globalThis.fetch;
  /** Injected for tests. Default Date.now. */
  now?: () => number;
};

/**
 * Server-side HTTP sanctions screen (alternative to the retired Chainalysis on-chain oracle).
 * Same contract as `sanctionsOracleScreen`: never throws, maps failures/incomplete responses to
 * `{ status: "unknown" }`, and caches definite answers for `cacheTtlMs`.
 */
export function sanctionsHttpScreen(cfg: SanctionsHttpConfig = {}): Screen {
  let parsedBase: URL;
  try {
    parsedBase = new URL((cfg.baseUrl ?? SANCTIONS_API_DEFAULT_BASE_URL).trim());
  } catch {
    throw new Error("sanctionsHttpScreen baseUrl must be a valid https:// URL");
  }
  if (parsedBase.protocol !== "https:" || parsedBase.username || parsedBase.password) {
    throw new Error("sanctionsHttpScreen baseUrl must use an https:// origin without credentials");
  }
  const basePath = parsedBase.pathname.replace(/\/+$/, "");
  const timeoutMs = cfg.timeoutMs ?? 4000;
  const ttl = cfg.cacheTtlMs ?? 5 * 60_000;
  const doFetch = cfg.fetch ?? globalThis.fetch;
  const now = cfg.now ?? Date.now;
  const apiKey = cfg.apiKey?.trim();
  const cache = new Map<string, { at: number; r: ScreenResult }>();

  return async (address) => {
    const a = getAddress(address);
    const hit = cache.get(a);
    if (hit && now() - hit.at < ttl) return hit.r;

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
    let r: ScreenResult;
    try {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const endpoint = new URL(parsedBase.origin);
      endpoint.pathname = `${basePath}/v1/check/${encodeURIComponent(a)}`;
      endpoint.searchParams.set("only", "sanctions");
      const res = await doFetch(endpoint.toString(), { method: "GET", headers, signal: ac.signal });
      if (!res.ok) return { status: "unknown", reason: `sanctions API returned HTTP ${res.status}` };
      let payload: unknown;
      try {
        payload = await res.json();
      } catch {
        return { status: "unknown", reason: "sanctions API response was not JSON" };
      }
      const sanctions = (payload as { sanctions?: { complete?: unknown; status?: unknown; listed_by?: unknown } } | null)?.sanctions;
      if (!sanctions || sanctions.complete !== true) {
        return { status: "unknown", reason: "sanctions API coverage incomplete" };
      }
      if (sanctions.status === "SANCTIONED") {
        const agencies = Array.isArray(sanctions.listed_by)
          ? sanctions.listed_by.filter((x): x is string => typeof x === "string")
          : [];
        const suffix = agencies.length ? ` (${agencies.join(", ")})` : "";
        r = { status: "flagged", reason: `listed on government sanctions lists${suffix}` };
      } else if (sanctions.status === "NONE" || sanctions.status === "UNSANCTIONED") {
        r = { status: "clean", reason: "not listed on checked government sanctions lists" };
      } else {
        return { status: "unknown", reason: `sanctions API unexpected status: ${String(sanctions.status)}` };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message.split("\n")[0] : String(err);
      return { status: "unknown", reason: `sanctions API unreachable: ${msg}` };
    } finally {
      clearTimeout(timer);
    }

    cache.set(a, { at: now(), r });
    return r;
  };
}
