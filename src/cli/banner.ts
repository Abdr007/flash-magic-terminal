/**
 * Welcome banner — figlet ANSI-shadow text rendered with the Flash Trade
 * brand gradient (teal → cyan → yellow), framed by faint divider lines.
 *
 * Renders to a single string so the caller can `console.log` once and avoid
 * any flicker / interleaving with the prompt during startup.
 */

import figlet from 'figlet';
import gradient from 'gradient-string';
import { c, BRAND, DIAMOND } from './magic-theme.js';

const flashGradient = gradient([BRAND.teal, BRAND.cyan, BRAND.yellow]);

export interface BannerInfo {
  network: 'mainnet-beta' | 'devnet';
  pool: string;
  programId: string;
  walletAddress?: string;
  erUrl: string;
}

/**
 * Hero — figlet + brand line, framed by faint dividers. Rendered BEFORE wallet
 * setup so the user is greeted immediately when they type `magic`. No session
 * info here because the wallet hasn't been chosen yet.
 */
export function renderHero(): string {
  const flash = figlet.textSync('FLASH', {
    font: 'ANSI Shadow',
    horizontalLayout: 'default',
    verticalLayout: 'default',
  });

  const lines: string[] = [];
  lines.push('');
  lines.push(c.faint('  ' + '━'.repeat(72)));
  lines.push('');
  for (const line of flash.split('\n')) {
    if (line.trim().length === 0) continue;
    lines.push('   ' + flashGradient(line));
  }
  lines.push('');
  lines.push(
    `   ${DIAMOND}  ${c.teal.bold('MAGIC TERMINAL')}  ${c.muted('v0.1')}` +
      `            ${c.muted('sub-second perpetuals on MagicBlock ER')}`,
  );
  lines.push('');
  lines.push(c.faint('  ' + '━'.repeat(72)));
  lines.push('');
  return lines.join('\n');
}

/**
 * Session panel — shown AFTER wallet connect by `MagicTerminal.start()`. The
 * figlet is intentionally omitted here so the user doesn't see it twice; this
 * panel is the "ready to trade" confirmation.
 */
export function renderSession(info: BannerInfo): string {
  const lines: string[] = [];
  lines.push('');
  lines.push(c.faint('  ' + '━'.repeat(72)));

  const wallet = info.walletAddress
    ? `${info.walletAddress.slice(0, 4)}…${info.walletAddress.slice(-4)}`
    : c.warn('not loaded');

  const rows: { label: string; value: string }[] = [
    { label: 'Network', value: c.primary(`${info.network} · ${info.pool}`) },
    { label: 'Program', value: c.primary(`${info.programId.slice(0, 8)}…${info.programId.slice(-4)}`) },
    { label: 'Router',  value: c.primary(stripScheme(info.erUrl)) },
    { label: 'Wallet',  value: typeof wallet === 'string' && wallet.startsWith('\x1b') ? wallet : c.primary(wallet) },
  ];
  for (const r of rows) {
    lines.push(`  ${c.muted(r.label.padEnd(10))}${r.value}`);
  }
  lines.push(c.faint('  ' + '━'.repeat(72)));
  lines.push('');
  lines.push(`  ${c.muted("Type")} ${c.cyan('help')} ${c.muted("for the full command list, or jump in:")} ${c.teal.bold('open SOL long 5 2')}`);
  lines.push('');
  return lines.join('\n');
}

/** Backward-compat composition. New callers should use `renderHero` + `renderSession`. */
export function renderBanner(info: BannerInfo): string {
  return renderHero() + renderSession(info);
}

function stripScheme(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/\/$/, '');
}
