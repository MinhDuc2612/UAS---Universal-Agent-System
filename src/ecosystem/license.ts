/**
 * UAS — License detection (EC-005).
 *
 * Detects a license id from a LICENSE file's text and extracts the copyright
 * line for attribution. Original licenses are preserved, never relicensed.
 * Shared by the ECC and Superpowers adapters.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LicenseId } from './provenance.js';

/** Detect a license id from a LICENSE file's text. */
export function detectLicense(licenseText: string): LicenseId {
  const t = licenseText.toLowerCase();
  if (t.includes('mit license')) return 'MIT';
  if (t.includes('apache license') || t.includes('apache-2.0')) return 'Apache-2.0';
  if (t.includes('bsd 3-clause') || t.includes('bsd-3-clause')) return 'BSD-3-Clause';
  if (t.includes('bsd 2-clause') || t.includes('bsd-2-clause')) return 'BSD-2-Clause';
  if (t.includes('gnu affero') || t.includes('agpl')) return 'AGPL-3.0';
  if (t.includes('gnu general public') || t.includes('gpl')) return 'GPL-3.0';
  if (t.includes('unlicense')) return 'Unlicense';
  return 'Unknown';
}

/** Extract the first `Copyright (c) ...` line, or a default. */
export function extractCopyright(licenseText: string, fallback: string): string {
  const line = licenseText.split(/\r?\n/).find((l) => /copyright/i.test(l));
  return line?.trim() ?? fallback;
}

/** Read the first existing LICENSE file under `rootDir`, or undefined. */
export function extractLicenseText(rootDir: string): string | undefined {
  for (const candidate of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENCE']) {
    const path = join(rootDir, candidate);
    if (existsSync(path)) return readFileSync(path, 'utf8');
  }
  return undefined;
}
