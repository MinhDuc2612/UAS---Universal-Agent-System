/**
 * UAS — Import security validation (EC-006).
 *
 * Static scan of an imported capability's files (SKILL.md, scripts, hooks,
 * workflows) before it can be activated: leaked secrets, pipe-to-shell
 * installs, obfuscated payloads, secret exfiltration, destructive commands,
 * and network egress. The result is recorded in the capability's provenance.
 * `assertActivatable` refuses any capability that is unscanned, failed its
 * scan, or has a license the EC-005 gate blocks.
 *
 * ponytail: regex heuristics only, no sandboxed trial run. Good enough to stop
 * the known-bad shapes; a determined attacker can evade it. Add the sandboxed
 * trial alongside the ECC import adapter (M7).
 */
import { findPotentialSecrets } from '../runtime/memory/secret-scanner.js';
import type { Capability } from './adapters/interface.js';
import { isImportable, type ScanFinding, type SecurityScan } from './provenance.js';

interface Rule {
  readonly id: string;
  readonly severity: ScanFinding['severity'];
  readonly message: string;
  readonly pattern: RegExp;
}

const NETWORK = /\b(?:curl|wget|nc|ncat)\s|\bfetch\s*\(\s*['"`]https?:|\bhttps?\.(?:request|get)\s*\(/;
const CREDENTIALS = /~\/\.ssh|\.aws\/credentials|\.netrc|\bid_(?:rsa|ed25519)\b|\$\{?[A-Z_]*(?:KEY|TOKEN|SECRET)\b/;

const RULES: readonly Rule[] = [
  {
    id: 'pipe-to-shell',
    severity: 'block',
    message: 'downloads a remote script and runs it',
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/,
  },
  {
    id: 'obfuscated-exec',
    severity: 'block',
    message: 'decodes a hidden payload and runs it',
    pattern: /base64\s+(?:-d|--decode)\b[^\n]*\|\s*(?:ba|z)?sh\b|\beval\s*\(\s*(?:atob|Buffer\.from)\s*\(/,
  },
  {
    id: 'encoded-blob',
    severity: 'block',
    message: 'contains a large encoded blob',
    pattern: /[A-Za-z0-9+/]{400,}={0,2}/,
  },
  {
    id: 'destructive',
    severity: 'block',
    message: 'deletes the root or home folder',
    pattern: /\brm\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)[a-zA-Z]*\s+(?:\/|~\/?|\$HOME\/?)(?=[\s;&|]|$)/,
  },
  { id: 'network-egress', severity: 'warn', message: 'makes network requests', pattern: NETWORK },
];

function lineOf(content: string, index: number): number {
  return content.slice(0, index).split('\n').length;
}

/** Scan a capability's files. `files` maps path-within-capability to text. */
export function scanFiles(files: Readonly<Record<string, string>>, now: Date = new Date()): SecurityScan {
  const findings: ScanFinding[] = [];
  for (const [file, content] of Object.entries(files)) {
    for (const rule of RULES) {
      const match = rule.pattern.exec(content);
      if (match)
        findings.push({
          rule: rule.id,
          severity: rule.severity,
          message: rule.message,
          file,
          line: lineOf(content, match.index),
        });
    }
    // Exfiltration = reads credentials AND talks to the network in the same file.
    const cred = CREDENTIALS.exec(content);
    if (cred && NETWORK.test(content)) {
      findings.push({
        rule: 'secret-exfiltration',
        severity: 'block',
        message: 'reads credentials and sends data over the network',
        file,
        line: lineOf(content, cred.index),
      });
    }
    for (const label of findPotentialSecrets(content)) {
      findings.push({ rule: 'embedded-secret', severity: 'block', message: `contains a ${label}`, file, line: 1 });
    }
  }
  return {
    status: findings.some((f) => f.severity === 'block') ? 'failed' : 'passed',
    scannedAt: now.toISOString(),
    findings,
  };
}

/** Scan a capability and return a copy with the result recorded in its provenance. */
export function validateCapability(
  capability: Capability,
  files: Readonly<Record<string, string>>,
  now: Date = new Date()
): Capability {
  return { ...capability, provenance: { ...capability.provenance, securityScan: scanFiles(files, now) } };
}

/**
 * Activation gate (EC-006 + EC-005 + EC-012). Throws unless the capability
 * passed its security scan, its license is importable (or explicitly
 * approved), and its source is not in quarantine.
 */
export function assertActivatable(capability: Capability, options: { licenseApproved?: boolean } = {}): void {
  const { securityScan, license, quarantine } = capability.provenance;
  const reasons: string[] = [];
  if (quarantine !== undefined) reasons.push(`in quarantine: ${quarantine}`);
  if (securityScan === undefined) reasons.push('not security-scanned');
  else if (securityScan.status !== 'passed') {
    const rules = securityScan.findings.filter((f) => f.severity === 'block').map((f) => f.rule);
    reasons.push(`failed security scan (${[...new Set(rules)].join(', ')})`);
  }
  if (!isImportable(license, options.licenseApproved ?? false)) reasons.push(`license ${license} is blocked`);
  if (reasons.length > 0) {
    throw new Error(`Capability ${capability.id} cannot be activated: ${reasons.join('; ')}`);
  }
}
