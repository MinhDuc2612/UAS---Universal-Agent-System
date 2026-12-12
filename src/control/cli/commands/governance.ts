/**
 * UAS — governance commands.
 *
 *   uas kill [--reason <text>]        stop every agent on this machine now (SG-016)
 *   uas kill --release                let agents run again
 *   uas kill --status
 *   uas classify <path> [<level>]     show or set a file's level (SG-013)
 *   uas classify --list               files with their own level
 *   uas policy show                   execution mode, layers, org policy version
 *   uas policy keygen --out <dir>     org signing key pair (admin, once)
 *   uas policy sign <policy.json> --version <n> --key <private.pem> [--out <bundle.json>]
 *   uas policy install <bundle.json>  verify + install a signed org policy (SG-017)
 *   uas policy pull [--url <url>]     fetch from the UAS server (token: $UAS_API_KEY)
 *   uas incident [list] [--all] [--json]   incidents from alerts and the kill switch (IF-010, SG-009)
 *   uas incident show <id> | open <title> [--severity <s>] | resolve <id> --note <text>
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveHomeDir } from '../../../runtime/factory.js';
import { CLASSIFICATION_LEVELS, type ClassificationLevel } from '../../../security/classification.js';
import {
  OrgPolicyError,
  installOrgPolicy,
  pullOrgPolicy,
  signOrgPolicy,
  storedOrgPolicy,
} from '../../../security/org-policy.js';
import { generateSigningKeys } from '../../../security/signature.js';
import { applyRetention, writeEvidencePackage } from '../../../security/compliance.js';
import { listLicenseScans, scanLicenses, type FindingKind } from '../../../security/license-scan.js';
import { INCIDENT_SEVERITIES, incidents, type Incident } from '../../../security/incidents.js';
import { flagBool, flagString, runtimeFor } from '../index.js';
import type { CliContext, Command, ParsedArgs } from '../index.js';

const actorName = (): string => process.env.USER ?? process.env.USERNAME ?? 'cli';

export const reportCommand: Command = {
  name: 'report',
  description: 'compliance evidence package: audit report (JSON + PDF) + raw entries',
  usage: 'uas report [--since <ISO>] [--until <ISO>] [--actor <id>] [--out <dir>]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const { runtime, close } = runtimeFor(ctx);
    try {
      const since = flagString(args, 'since');
      const until = flagString(args, 'until');
      const actor = flagString(args, 'actor');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const out = flagString(args, 'out') ?? join(ctx.cwd, '.uas', 'reports', stamp);
      const filter = {
        ...(since !== undefined ? { since } : {}),
        ...(until !== undefined ? { until } : {}),
        ...(actor !== undefined ? { actor } : {}),
      };
      const t = writeEvidencePackage(runtime.audit.path, filter, out).totals;
      ctx.out(`${t.entries} entries, ${t.actors} actors, ${t.violations} violations, ${t.approvals} approvals`);
      ctx.out(`Evidence package: ${out} (report.json, report.pdf, audit-entries.jsonl, manifest.json)`);
      return 0;
    } finally {
      if (close) runtime.close();
    }
  },
};

export const retentionCommand: Command = {
  name: 'retention',
  description: 'delete traces, sessions, artifacts, audit entries past config "retention"',
  usage: 'uas retention',
  async run(_args: ParsedArgs, ctx: CliContext): Promise<number> {
    const { runtime, close } = runtimeFor(ctx);
    try {
      const r = applyRetention(ctx.config.retention, runtime, Date.now(), actorName());
      ctx.out(
        `Removed: ${r.traces} traces, ${r.sessions} sessions, ${r.artifacts} artifacts, ${r.audit} audit entries.`
      );
      if (Object.keys(ctx.config.retention).length === 0) ctx.out('No "retention" in config: everything is kept.');
      return 0;
    } finally {
      if (close) runtime.close();
    }
  },
};

export const licenseScanCommand: Command = {
  name: 'license-scan',
  description: 'scan code + dependencies for license problems (GPL, attribution)',
  usage: 'uas license-scan [<file>...] | --list [--kind incompatible-license|missing-attribution|unknown-license]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    if (flagBool(args, 'list')) {
      const kind = flagString(args, 'kind') as FindingKind | undefined;
      for (const s of listLicenseScans(ctx.cwd, kind !== undefined ? { kind } : {})) {
        ctx.out(`${s.ts}  ${s.scope}  ${s.files} files  ${s.findings.length} findings`);
      }
      return 0;
    }
    const { runtime, close } = runtimeFor(ctx);
    try {
      const files = args.positionals.length > 0 ? args.positionals : undefined;
      const scan = scanLicenses(ctx.cwd, { audit: runtime.audit, actor: actorName(), ...(files ? { files } : {}) });
      ctx.out(`Project license: ${scan.projectLicense}. ${scan.files} files, ${scan.dependencies} dependencies.`);
      for (const f of scan.findings) ctx.out(`${f.severity.padEnd(6)} ${f.kind.padEnd(21)} ${f.path}  ${f.detail}`);
      return scan.findings.some((f) => f.severity === 'high') ? 1 : 0;
    } finally {
      if (close) runtime.close();
    }
  },
};

const POLICY_USAGE =
  'uas policy <show | keygen --out <dir> | sign <policy.json> --version <n> --key <private.pem> [--out <file>] | install <bundle.json> | pull [--url <url>]>';

export const policyCommand: Command = {
  name: 'policy',
  description: 'policy mode + org policy: sign, install, pull',
  usage: POLICY_USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [action = 'show', file] = args.positionals;
    const home = resolveHomeDir(ctx.config);
    const publicKey = ctx.config.orgPolicy.publicKey;
    try {
      switch (action) {
        case 'show': {
          const { runtime, close } = runtimeFor(ctx);
          try {
            const eff = runtime.policy.effective;
            ctx.out(`mode: ${eff.mode}`);
            ctx.out(`layers: ${eff.layers.map((l) => `${l.name} (${l.rules.length} rules)`).join(', ')}`);
            const org = storedOrgPolicy(home);
            ctx.out(
              org
                ? `org policy: v${org.version} sha256 ${org.sha256.slice(0, 12)}… issued ${org.issuedAt}`
                : 'org policy: none'
            );
          } finally {
            if (close) runtime.close();
          }
          return 0;
        }
        case 'keygen': {
          const out = flagString(args, 'out');
          if (out === undefined) break;
          const keys = generateSigningKeys();
          mkdirSync(out, { recursive: true });
          writeFileSync(join(out, 'org-policy.key'), keys.privateKey, { mode: 0o600 });
          writeFileSync(join(out, 'org-policy.pub'), keys.publicKey);
          ctx.out(`Wrote ${join(out, 'org-policy.key')} (keep it offline) and ${join(out, 'org-policy.pub')}.`);
          ctx.out(
            'Put the public key in every member config: "orgPolicy": { "publicKey": "<contents of org-policy.pub>" }'
          );
          return 0;
        }
        case 'sign': {
          const version = Number(flagString(args, 'version'));
          const key = flagString(args, 'key');
          if (file === undefined || key === undefined || !Number.isInteger(version) || version < 1) break;
          const bundle = signOrgPolicy(JSON.parse(readFileSync(file, 'utf8')), version, readFileSync(key, 'utf8'));
          const out = flagString(args, 'out') ?? 'org-policy.bundle.json';
          writeFileSync(out, `${JSON.stringify(bundle, null, 2)}\n`);
          ctx.out(
            `Signed v${version} → ${out}. Publish: POST it to /api/v1/admin/org-policy, or uas policy install ${out}`
          );
          return 0;
        }
        case 'install':
        case 'pull': {
          if (publicKey === undefined) {
            ctx.err('Set "orgPolicy": { "publicKey": ... } in ~/.uas/config.json first.');
            return 1;
          }
          const { runtime, close } = runtimeFor(ctx);
          try {
            const base = { homeDir: home, publicKey, audit: runtime.audit, actor: actorName() };
            let result;
            if (action === 'install') {
              if (file === undefined) break;
              result = installOrgPolicy(JSON.parse(readFileSync(file, 'utf8')), { ...base, source: file });
            } else {
              const url = flagString(args, 'url') ?? ctx.config.orgPolicy.url;
              if (url === undefined) {
                ctx.err('No URL. Use --url <server>/api/v1/org/policy or set orgPolicy.url in config.');
                return 2;
              }
              const token = process.env.UAS_API_KEY;
              result = await pullOrgPolicy(url, { ...base, ...(token !== undefined ? { token } : {}) });
            }
            ctx.out(
              result.installed
                ? `Installed org policy v${result.version} (sha256 ${result.sha256.slice(0, 12)}…).`
                : `Kept v${result.version}: ${result.reason ?? 'unchanged'}.`
            );
            return 0;
          } finally {
            if (close) runtime.close();
          }
        }
      }
      ctx.err(POLICY_USAGE);
      return 2;
    } catch (err) {
      if (err instanceof OrgPolicyError) {
        ctx.err(err.message);
        return 1;
      }
      throw err;
    }
  },
};

export const killCommand: Command = {
  name: 'kill',
  description: 'emergency stop: halt all agent runs (--release to resume)',
  usage: 'uas kill [--reason <text>] | --release | --status',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const { runtime, close } = runtimeFor(ctx);
    try {
      const ks = runtime.killSwitch;
      if (flagBool(args, 'status')) {
        const s = ks.state();
        ctx.out(
          s.engaged ? `ENGAGED by ${s.by ?? '?'} at ${s.at ?? '?'}${s.reason ? `: ${s.reason}` : ''}` : 'released'
        );
        return 0;
      }
      if (flagBool(args, 'release')) {
        ctx.out(
          ks.release(actorName())
            ? 'Released. Agents may run again (continue a stopped run with its session id).'
            : 'Not engaged.'
        );
        return 0;
      }
      ks.engage(actorName(), flagString(args, 'reason'));
      ctx.out('Kill switch ENGAGED. Running agents stop within 1 s; new runs are refused. Resume: uas kill --release');
      return 0;
    } finally {
      if (close) runtime.close();
    }
  },
};

export const classifyCommand: Command = {
  name: 'classify',
  description: 'file classification: public, internal, confidential, secret',
  usage: `uas classify <path> [${CLASSIFICATION_LEVELS.join('|')}|clear] | --list`,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const { runtime, close } = runtimeFor(ctx);
    try {
      const c = runtime.classifier;
      if (flagBool(args, 'list')) {
        const file = c.read();
        ctx.out(`default: ${file.default}`);
        for (const r of file.rules) ctx.out(`rule  ${r.match} → ${r.level}`);
        for (const [path, level] of Object.entries(file.files)) ctx.out(`file  ${path} → ${level}`);
        return 0;
      }
      const [path, level] = args.positionals;
      if (path === undefined) {
        ctx.err(this.usage);
        return 2;
      }
      if (level === undefined) {
        ctx.out(`${path}: ${c.levelOf(path)}`);
        return 0;
      }
      if (level !== 'clear' && !(CLASSIFICATION_LEVELS as readonly string[]).includes(level)) {
        ctx.err(`Unknown level "${level}". Use: ${CLASSIFICATION_LEVELS.join(', ')}, clear`);
        return 2;
      }
      c.set(path, level === 'clear' ? undefined : (level as ClassificationLevel), actorName());
      ctx.out(`${path}: ${c.levelOf(path)}`);
      return 0;
    } finally {
      if (close) runtime.close();
    }
  },
};

const INCIDENT_USAGE = `uas incident [list] [--all] [--json] | show <id> | open <title> [--severity ${INCIDENT_SEVERITIES.join('|')}] | resolve <id> --note <text>`;

const incidentLine = (i: Incident): string =>
  `${i.id}  ${i.status}  ${i.severity}  ${i.openedAt}  ${i.events.length} event(s)  ${i.title}`;

export const incidentCommand: Command = {
  name: 'incident',
  description: 'incidents from alerts and the kill switch: list, show, open, resolve',
  usage: INCIDENT_USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const { runtime, close } = runtimeFor(ctx);
    try {
      const audit = runtime.audit;
      const [action = 'list', ...rest] = args.positionals;
      const all = incidents(audit.query());
      const usage = (): number => {
        ctx.err(`usage: ${INCIDENT_USAGE}`);
        return 2;
      };
      switch (action) {
        case 'list': {
          const list = flagBool(args, 'all') ? all : all.filter((i) => i.status === 'open');
          if (flagBool(args, 'json')) ctx.out(JSON.stringify(list));
          else if (list.length === 0) ctx.out(flagBool(args, 'all') ? 'No incidents.' : 'No open incidents.');
          else for (const i of list) ctx.out(incidentLine(i));
          return 0;
        }
        case 'show': {
          const i = all.find((x) => x.id === rest[0]);
          if (i === undefined) {
            ctx.err(`No incident "${rest[0] ?? ''}". See them all: uas incident --all`);
            return 1;
          }
          ctx.out(incidentLine(i));
          if (i.resolvedAt !== undefined) ctx.out(`resolved ${i.resolvedAt} by ${i.resolvedBy}: ${i.resolution ?? ''}`);
          for (const e of i.events) {
            ctx.out(`  #${e.seq} ${e.ts} ${e.action} ${e.actor ?? '?'} -> ${e.target ?? '?'} (${e.outcome ?? ''})`);
          }
          return 0;
        }
        case 'open': {
          const title = rest.join(' ').trim();
          const severity = flagString(args, 'severity') ?? 'medium';
          if (title === '' || !(INCIDENT_SEVERITIES as readonly string[]).includes(severity)) return usage();
          audit.record({
            actor: actorName(),
            action: 'incident.open',
            target: 'manual',
            outcome: severity,
            context: { title, severity },
          });
          const id = incidents(audit.query()).at(-1)?.id ?? '?';
          ctx.out(`Opened ${id}. When it is handled: uas incident resolve ${id} --note "<what was done>"`);
          return 0;
        }
        case 'resolve': {
          const note = flagString(args, 'note');
          if (rest[0] === undefined || note === undefined) return usage();
          const i = all.find((x) => x.id === rest[0]);
          if (i === undefined || i.status !== 'open') {
            ctx.err(`"${rest[0]}" is not an open incident. See them: uas incident`);
            return 1;
          }
          audit.record({
            actor: actorName(),
            action: 'incident.resolve',
            target: i.id,
            outcome: 'ok',
            context: { note },
          });
          ctx.out(`Resolved ${i.id}.`);
          return 0;
        }
        default:
          return usage();
      }
    } finally {
      if (close) runtime.close();
    }
  },
};
