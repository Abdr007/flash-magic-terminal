/**
 * Minimal RPC manager for the magic terminal.
 *
 * Manages a list of L1 RPC endpoints (primary + backups) with one active
 * selection at a time. Lighter than bolt-terminal's full failover/health
 * monitor — we don't need that for v2's L1 read path. What we DO need:
 *   - swap the active endpoint at runtime
 *   - measure per-endpoint latency
 *   - notify subscribers on switch (so WalletManager + cached clients rebuild)
 *
 * Persistence (writing to ~/.magic/config.json) lives in the rpc-tools
 * dispatcher, not here — this class is purely in-memory state.
 */

import { Connection } from '@solana/web3.js';

export interface RpcEndpoint {
  url: string;
  label: string;
}

export type ConnectionChangeCallback = (conn: Connection, ep: RpcEndpoint) => void;

const DEFAULT_TIMEOUT_MS = 5_000;

function labelFromUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.hostname.includes('helius')) return 'Helius';
    if (u.hostname.includes('quicknode')) return 'QuickNode';
    if (u.hostname.includes('triton')) return 'Triton';
    if (u.hostname.includes('alchemy')) return 'Alchemy';
    if (u.hostname.includes('mainnet-beta.solana.com')) return 'Solana Mainnet (public)';
    if (u.hostname.includes('devnet.solana.com')) return 'Solana Devnet (public)';
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return 'Local';
    return u.hostname;
  } catch {
    return url;
  }
}

export class RpcManager {
  private endpoints: RpcEndpoint[];
  private activeIdx = 0;
  private _conn: Connection;
  private latencyByUrl = new Map<string, number>();
  private onChange: ConnectionChangeCallback | null = null;

  constructor(initialUrls: string[]) {
    if (initialUrls.length === 0) throw new Error('RpcManager requires at least one URL');
    this.endpoints = initialUrls.map((u) => ({ url: u, label: labelFromUrl(u) }));
    this._conn = new Connection(initialUrls[0], 'confirmed');
  }

  get connection(): Connection { return this._conn; }
  get activeEndpoint(): RpcEndpoint { return this.endpoints[this.activeIdx]; }
  get totalEndpoints(): number { return this.endpoints.length; }

  getEndpoints(): readonly RpcEndpoint[] { return this.endpoints; }
  getEndpointLatency(url: string): number { return this.latencyByUrl.get(url) ?? -1; }

  setConnectionChangeCallback(cb: ConnectionChangeCallback): void { this.onChange = cb; }

  /** Add a new endpoint. Returns false if URL already present. */
  addEndpoint(url: string, label?: string): boolean {
    if (this.endpoints.some((ep) => ep.url === url)) return false;
    this.endpoints.push({ url, label: label ?? labelFromUrl(url) });
    return true;
  }

  /** Remove an endpoint. Cannot remove the active one. Returns false if not found / active. */
  removeEndpoint(url: string): boolean {
    const idx = this.endpoints.findIndex((ep) => ep.url === url);
    if (idx < 0 || idx === this.activeIdx) return false;
    this.endpoints.splice(idx, 1);
    this.latencyByUrl.delete(url);
    if (this.activeIdx > idx) this.activeIdx--;
    return true;
  }

  /** Switch the active endpoint. Returns false if not found / already active. */
  switchTo(url: string): boolean {
    const idx = this.endpoints.findIndex((ep) => ep.url === url);
    if (idx < 0 || idx === this.activeIdx) return false;
    this.activeIdx = idx;
    this._conn = new Connection(this.endpoints[idx].url, 'confirmed');
    this.onChange?.(this._conn, this.endpoints[idx]);
    return true;
  }

  /** Measure latency of one URL via getSlot. Returns ms or -1 on failure. */
  async measureOne(url: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<number> {
    const conn = new Connection(url, 'confirmed');
    const t0 = Date.now();
    try {
      await Promise.race([
        conn.getSlot(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs)),
      ]);
      const ms = Date.now() - t0;
      this.latencyByUrl.set(url, ms);
      return ms;
    } catch {
      this.latencyByUrl.set(url, -1);
      return -1;
    }
  }

  /** Measure latency of every endpoint in parallel. */
  async measureAll(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Array<{ url: string; label: string; ms: number }>> {
    return Promise.all(
      this.endpoints.map(async (ep) => ({
        url: ep.url,
        label: ep.label,
        ms: await this.measureOne(ep.url, timeoutMs),
      })),
    );
  }
}

let _instance: RpcManager | null = null;
export function setRpcManager(m: RpcManager | null): void { _instance = m; }
export function getRpcManager(): RpcManager | null { return _instance; }

/** Mask api-key style query params in URLs for display. */
export function maskRpcUrl(url: string): string {
  return url.replace(/([?&])(api[-_]?key|key|token|secret)=([^&]+)/gi,
    (_m, p: string, q: string) => `${p}${q}=${'*'.repeat(8)}`);
}
