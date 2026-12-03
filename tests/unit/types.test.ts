import { describe, expect, it } from 'vitest';
import type { CapabilityKind, Priority, Requirement } from '../../src/types/index.js';

describe('UAS foundation (M0)', () => {
  it('exposes shared types', () => {
    const priority: Priority = 'P0';
    const kind: CapabilityKind = 'agent';
    expect(priority).toBe('P0');
    expect(kind).toBe('agent');
  });

  it('models a requirement', () => {
    const req: Requirement = {
      id: 'RT-001',
      name: 'Agent loop',
      priority: 'P0',
      deps: [],
      status: 'not-started',
      acceptance: 'Completes a task headless with no network, model, or editor.',
    };
    expect(req.id).toBe('RT-001');
    expect(req.status).toBe('not-started');
  });
});
