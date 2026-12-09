import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const matrixPath = join(here, '..', '..', 'docs', 'parity-matrix.md');
const matrix = readFileSync(matrixPath, 'utf8');

/**
 * M0 parity gate: the parity matrix is the living tracker for ECC feature
 * parity. Until M7 (ECC Ecosystem Import) lands, the structural invariants
 * below are what CI can enforce:
 *  - the matrix exists and is non-trivial
 *  - it references provenance (ECC commit) so parity claims are auditable
 *  - it tracks every UAS domain prefix
 *  - no row is falsely marked ✅ (done) without a test reference
 */
describe('parity matrix (M0 structural gate)', () => {
  it('exists and is non-trivial', () => {
    expect(matrix.length).toBeGreaterThan(1000);
  });

  it('records ECC provenance (commit) for auditability', () => {
    expect(matrix).toMatch(/4adeee6/);
  });

  it('tracks every UAS domain prefix', () => {
    const domains = ['RT', 'IN', 'LMH', 'EC', 'SE', 'IF', 'SG', 'IP', 'CC', 'EV'];
    for (const d of domains) {
      expect(matrix, `missing domain ${d}`).toContain(d);
    }
  });

  it('has a parity summary table', () => {
    expect(matrix).toContain('Parity Summary');
  });

  it('does not mark any row ✅ without a test reference', () => {
    // Feature rows only: the summary table counts ✅, it does not claim one.
    const doneRows = matrix
      .split('## Parity Summary')[0]!
      .split('\n')
      .filter((l) => l.startsWith('|') && l.split('|').some((c) => c.trim().startsWith('✅')));
    expect(doneRows.length).toBeGreaterThan(0);
    for (const row of doneRows) {
      expect(row, `✅ row without test: ${row}`).toMatch(/`[^`]*(tests\/|e2e\/|\.test\.)[^`]*`/);
    }
  });
});
