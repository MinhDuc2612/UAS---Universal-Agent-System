/**
 * UAS — Local DLP/privacy filter tests (SG-011).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, readAuditLog } from '../../../src/security/audit-log.js';
import { DlpFilter, DEFAULT_DLP_POLICY } from '../../../src/security/dlp.js';

describe('DlpFilter (SG-011)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'uas-dlp-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe('secret detection (reuses SG-003 shapes)', () => {
    it('blocks a known provider API key before a cloud call (fail closed)', () => {
      const dlp = new DlpFilter();
      const result = dlp.checkOutbound('key=sk-abcdef1234567890abcdef', { destination: 'https://api.example.com' });
      expect(result.blocked).toBe(true);
      expect(result.decision).toBe('block');
      expect(result.value).toBeUndefined();
      expect(result.findings.some((f) => f.category === 'secret')).toBe(true);
    });

    it('blocks a private key block', () => {
      const dlp = new DlpFilter();
      const result = dlp.filter('-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----');
      expect(result.blocked).toBe(true);
      expect(result.decision).toBe('block');
    });

    it('blocks a GitHub token embedded in an object', () => {
      const dlp = new DlpFilter();
      const result = dlp.filter({ headers: { authorization: 'Bearer ghp_abcdefghijklmnopqrstuvwxyz1234' } });
      expect(result.blocked).toBe(true);
    });

    it('allows clean text (no findings)', () => {
      const dlp = new DlpFilter();
      const result = dlp.filter('The quick brown fox jumps over the lazy dog.');
      expect(result.decision).toBe('allow');
      expect(result.blocked).toBe(false);
      expect(result.findings).toHaveLength(0);
      expect(result.value).toBe('The quick brown fox jumps over the lazy dog.');
    });
  });

  describe('PII detection + policy', () => {
    it('redacts an email address by default', () => {
      const dlp = new DlpFilter();
      const result = dlp.filter('Contact jane.doe@example.com for details');
      expect(result.decision).toBe('redact');
      expect(result.blocked).toBe(false);
      expect(result.value).toBe('Contact [REDACTED:email] for details');
      expect(String(result.value)).not.toContain('jane.doe@example.com');
    });

    it('blocks an SSN by default (sensitive PII)', () => {
      const dlp = new DlpFilter();
      const result = dlp.filter('SSN: 123-45-6789');
      expect(result.decision).toBe('block');
      expect(result.blocked).toBe(true);
    });

    it('redacts a US phone number', () => {
      const dlp = new DlpFilter();
      const result = dlp.filter('Call 415-555-0142 now');
      expect(result.decision).toBe('redact');
      expect(String(result.value)).not.toContain('415-555-0142');
    });

    it('redacts a street address', () => {
      const dlp = new DlpFilter();
      const result = dlp.filter('Ship to 1600 Pennsylvania Ave, Washington');
      expect(result.decision).toBe('redact');
      expect(String(result.value)).not.toContain('1600 Pennsylvania Ave');
    });

    it('redacts health-related data', () => {
      const dlp = new DlpFilter();
      const result = dlp.filter('The patient was diagnosed with a condition');
      expect(result.decision).toBe('redact');
      expect(String(result.value)).not.toContain('diagnosed');
    });

    it('leaves personal names by default (high false-positive risk)', () => {
      const dlp = new DlpFilter();
      const result = dlp.filter('Hello John Smith, welcome');
      // No email/phone/ssn/address/health/secret here → allowed.
      expect(result.decision).toBe('allow');
    });

    it('redacts PII inside nested structures', () => {
      const dlp = new DlpFilter();
      const result = dlp.filter({ user: { email: 'a@b.co', phone: '+14155550142' } });
      expect(result.decision).toBe('redact');
      const v = result.value as { user: { email: string; phone: string } };
      expect(v.user.email).toBe('[REDACTED:email]');
      expect(v.user.phone).toBe('[REDACTED:phone (E.164)]');
    });
  });

  describe('tunable policy (false-positive control)', () => {
    it('honors a per-category action override (e.g. allow email)', () => {
      const dlp = new DlpFilter({ policy: { actions: { email: 'allow', secret: 'block' } } });
      const result = dlp.filter('Reach me at jane.doe@example.com');
      expect(result.decision).toBe('allow');
      expect(result.value).toBe('Reach me at jane.doe@example.com');
    });

    it('can escalate a category to block (e.g. phone → block)', () => {
      const dlp = new DlpFilter({ policy: { actions: { phone: 'block' } } });
      const result = dlp.filter('Call 415-555-0142');
      expect(result.decision).toBe('block');
      expect(result.blocked).toBe(true);
    });

    it('can enable name detection when configured', () => {
      const dlp = new DlpFilter({ policy: { actions: { name: 'redact' } } });
      const result = dlp.filter('Please ask for Mr. John Smith');
      expect(result.decision).toBe('redact');
      expect(String(result.value)).not.toContain('John Smith');
    });

    it('actionFor reports the configured action (allow when unset)', () => {
      const dlp = new DlpFilter();
      expect(dlp.actionFor('secret')).toBe('block');
      expect(dlp.actionFor('email')).toBe('redact');
      expect(dlp.actionFor('name')).toBe('allow');
    });

    it('DEFAULT_DLP_POLICY blocks secrets+ssn, redacts PII, allows name', () => {
      expect(DEFAULT_DLP_POLICY.actions.secret).toBe('block');
      expect(DEFAULT_DLP_POLICY.actions.ssn).toBe('block');
      expect(DEFAULT_DLP_POLICY.actions.email).toBe('redact');
      expect(DEFAULT_DLP_POLICY.actions.phone).toBe('redact');
      expect(DEFAULT_DLP_POLICY.actions.address).toBe('redact');
      expect(DEFAULT_DLP_POLICY.actions.health).toBe('redact');
      expect(DEFAULT_DLP_POLICY.actions.name).toBe('allow');
    });
  });

  describe('audit log integration (SG-012)', () => {
    it('records a dlp.decision entry on a blocked outbound call', () => {
      const log = new AuditLog({ dir });
      const dlp = new DlpFilter({ audit: log });
      const result = dlp.checkOutbound('sk-abcdef1234567890abcdef', {
        destination: 'https://api.example.com',
        actor: 'agent-1',
      });
      expect(result.blocked).toBe(true);

      const entries = log.query({ action: 'dlp.decision' });
      expect(entries).toHaveLength(1);
      const e = entries[0];
      expect(e?.target).toBe('https://api.example.com');
      expect(e?.outcome).toBe('block');
      expect(e?.actor).toBe('agent-1');
      expect(e?.context).toEqual({ categories: ['secret'], count: 1, blocked: true });
    });

    it('records a dlp.decision entry with redact outcome + categories', () => {
      const log = new AuditLog({ dir });
      const dlp = new DlpFilter({ audit: log });
      dlp.checkOutbound('Email me at a@b.co', { destination: 'api' });
      const e = log.query({ action: 'dlp.decision' })[0];
      expect(e?.outcome).toBe('redact');
      expect(e?.context).toEqual({ categories: ['email'], count: 1, blocked: false });
    });

    it('never writes matched secret/PII values to the audit log', () => {
      const log = new AuditLog({ dir });
      const dlp = new DlpFilter({ audit: log });
      dlp.checkOutbound('sk-abcdef1234567890abcdef and jane.doe@example.com', { destination: 'api' });
      const raw = readAuditLog(log.path)
        .map((e) => JSON.stringify(e))
        .join('\n');
      expect(raw).not.toContain('sk-abcdef1234567890abcdef');
      expect(raw).not.toContain('jane.doe@example.com');
      // The decision is still recorded.
      expect(raw).toContain('dlp.decision');
    });

    it('does not record an audit entry when no AuditLog is configured', () => {
      const dlp = new DlpFilter();
      // No throw, no audit side effect.
      expect(dlp.checkOutbound('sk-abcdef1234567890abcdef').blocked).toBe(true);
    });
  });

  describe('offline / local', () => {
    it('runs entirely in-process with no network (no fetch involved)', () => {
      // The filter has no network dependency; exercising it must not touch the
      // network. We assert it completes synchronously and produces a result.
      const dlp = new DlpFilter();
      const result = dlp.filter('sk-abcdef1234567890abcdef');
      expect(result).toBeDefined();
      expect(result.decision).toBe('block');
    });

    it('reports per-category detection counts (false-positive measurement hook)', () => {
      const dlp = new DlpFilter();
      dlp.filter('sk-abcdef1234567890abcdef a@b.co 123-45-6789');
      const s = dlp.stats();
      expect(s.secret).toBe(1);
      expect(s.email).toBe(1);
      expect(s.ssn).toBe(1);
    });
  });
});
