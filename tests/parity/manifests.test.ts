/**
 * ECC parity — Manifests row (EC-004) and `scripts/profile.js` (read-only
 * show/preview/explain): context profiles over ECC's skill registry.
 * Reads the real ECC checkout (`reference/ECC`, audit commit).
 */
import { describe, expect, it } from 'vitest';
import { contextProfile, planProfile, skillRegistry, type RegistrySkill } from '../../src/ecosystem/ecc-data.js';
import { ECC_ROOT } from './ecc-import.js';

describe('ECC context profiles', () => {
  const skills = skillRegistry(ECC_ROOT);
  const ids = (plan: ReturnType<typeof planProfile>, s: string): string[] =>
    plan.entries.filter((e) => e.selection === s).map((e) => e.id);

  it('the registry lists every skill (328, as ECC plugin.json says)', () => {
    expect(skills).toHaveLength(328);
    expect(skills.find((s) => s.id === 'skill:tdd-workflow')?.description).toMatch(/failing test/);
  });

  it('lean@1 loads its 3 required skills within the blocking budget; the rest are routed', () => {
    const plan = planProfile(contextProfile(ECC_ROOT, 'lean'), skills);
    expect(ids(plan, 'selected')).toEqual(['skill:configure-ecc', 'skill:context-budget', 'skill:ecc-guide']);
    expect(ids(plan, 'routed')).toHaveLength(325);
    expect(plan.profile.budget).toEqual({ tokens: 8000, mode: 'blocking' });
    expect(plan.withinBudget).toBe(true);
  });

  it('full@1 selects all; its budget is report-only, so being over it is not an error', () => {
    const plan = planProfile(contextProfile(ECC_ROOT, 'full@1'), skills);
    expect(ids(plan, 'selected')).toHaveLength(328);
    expect(plan.withinBudget).toBe(false);
    expect(plan.profile.budget.mode).toBe('report-only');
  });

  it('include and exclude; refuses what ECC refuses', () => {
    const lean = contextProfile(ECC_ROOT, 'lean@1');
    const plan = planProfile(lean, skills, ['skill:tdd-workflow'], ['skill:api-design']);
    expect(plan.entries.find((e) => e.id === 'skill:tdd-workflow')).toMatchObject({
      selection: 'selected',
      reason: 'Explicitly included',
    });
    expect(ids(plan, 'excluded')).toEqual(['skill:api-design']);
    expect(() => planProfile(lean, skills, [], ['skill:ecc-guide'])).toThrow(/Cannot exclude required/);
    expect(() => planProfile(lean, skills, ['skill:nope'])).toThrow(/Unknown skill/);
    expect(() => planProfile(lean, skills, ['skill:api-design'], ['skill:api-design'])).toThrow(/overlap/);
    expect(() => contextProfile(ECC_ROOT, 'huge@9')).toThrow(/Unknown context profile/);
  });

  it('dependencies of a selected skill are selected too', () => {
    const fake: RegistrySkill[] = [
      { id: 'skill:a', name: 'a', description: 'A', dependencies: ['skill:b'] },
      { id: 'skill:b', name: 'b', description: 'B', dependencies: [] },
      { id: 'skill:c', name: 'c', description: 'C', dependencies: [] },
    ];
    const profile = {
      id: 't@1',
      description: '',
      selection: { eager: ['skill:a'], required: ['skill:a'] },
      budget: { tokens: 100, mode: 'blocking' as const },
    };
    const plan = planProfile(profile, fake);
    expect(plan.entries.map((e) => `${e.id}:${e.selection}`)).toEqual([
      'skill:a:selected',
      'skill:b:selected',
      'skill:c:routed',
    ]);
    expect(() => planProfile(profile, fake, [], ['skill:b'])).toThrow(/dependency is excluded/);
  });
});
