import { describe, expect, it } from 'vitest';
import {
  CompatibilityEngine,
  createCompatibilityEngine,
  defaultModels,
  detectModelProfile,
  EDITORS,
  uasRuntimeProfile,
  type EditorProfile,
  type ModelProfile,
} from '../../../src/interop/compatibility.js';

/** A model with every capability on. */
const FULL: ModelProfile = {
  id: 'full-model',
  provider: 'anthropic',
  capabilities: { toolCalling: true, streaming: true, multimodal: true, structuredOutput: true },
};

/** A model with no capabilities (conservative). */
const NONE: ModelProfile = {
  id: 'none-model',
  provider: 'mystery',
  capabilities: { toolCalling: false, streaming: false, multimodal: false, structuredOutput: false },
};

/** A model that streams but cannot call tools. */
const NO_TOOLS: ModelProfile = {
  id: 'no-tools',
  provider: 'ollama',
  capabilities: { toolCalling: false, streaming: true, multimodal: false, structuredOutput: false },
};

/** A minimal editor that only needs tool calling + streaming + ACP. */
const MIN_EDITOR: EditorProfile = {
  id: 'min',
  name: 'Min',
  implemented: true,
  requiresModel: { toolCalling: true, streaming: true },
  wantsModel: {},
  requires: { acp: true },
  wants: {},
  protocols: [{ name: 'acp', versions: [1] }],
};

function engine(models: readonly ModelProfile[], editors: readonly EditorProfile[]): CompatibilityEngine {
  return new CompatibilityEngine({
    runtime: uasRuntimeProfile('0.1.0'),
    models,
    editors,
  });
}

describe('compatibility engine (IP-010)', () => {
  describe('check()', () => {
    it('is compatible when every required capability is present', () => {
      const r = engine([FULL], [MIN_EDITOR]).check('full-model', 'min');
      expect(r.status).toBe('compatible');
      expect(r.gaps).toEqual([]);
    });

    it('is incompatible when a required model capability is missing', () => {
      const r = engine([NO_TOOLS], [MIN_EDITOR]).check('no-tools', 'min');
      expect(r.status).toBe('incompatible');
      expect(r.gaps.some((g) => g.dimension === 'model' && g.key === 'toolCalling' && g.required)).toBe(true);
    });

    it('is degraded when only an optional capability is missing', () => {
      const editor: EditorProfile = {
        ...MIN_EDITOR,
        id: 'wants-mm',
        wantsModel: { multimodal: true },
      };
      const model: ModelProfile = {
        ...FULL,
        id: 'no-mm',
        capabilities: { toolCalling: true, streaming: true, multimodal: false, structuredOutput: true },
      };
      const r = engine([model], [editor]).check('no-mm', 'wants-mm');
      expect(r.status).toBe('degraded');
      expect(r.gaps).toHaveLength(1);
      expect(r.gaps[0]!.required).toBe(false);
      expect(r.gaps[0]!.key).toBe('multimodal');
    });

    it('is incompatible when the adapter is not implemented', () => {
      const editor: EditorProfile = { ...MIN_EDITOR, id: 'cursor', implemented: false };
      const r = engine([FULL], [editor]).check('full-model', 'cursor');
      expect(r.status).toBe('incompatible');
      expect(r.gaps.some((g) => g.dimension === 'adapter' && g.required)).toBe(true);
    });

    it('is incompatible when the runtime does not offer a required capability', () => {
      const editor: EditorProfile = { ...MIN_EDITOR, requires: { acp: true, restApi: true } };
      const base = uasRuntimeProfile('0.1.0');
      const runtime = { ...base, offers: { ...base.offers, restApi: false } };
      const e = new CompatibilityEngine({ runtime, models: [FULL], editors: [editor] });
      const r = e.check('full-model', 'min');
      expect(r.status).toBe('incompatible');
      expect(r.gaps.some((g) => g.dimension === 'runtime' && g.key === 'restApi')).toBe(true);
    });

    it('is incompatible when protocol versions do not overlap', () => {
      const editor: EditorProfile = { ...MIN_EDITOR, protocols: [{ name: 'acp', versions: [2] }] };
      const r = engine([FULL], [editor]).check('full-model', 'min');
      expect(r.status).toBe('incompatible');
      const gap = r.gaps.find((g) => g.dimension === 'protocol');
      expect(gap).toBeDefined();
      expect(gap!.detail).toContain('2');
    });

    it('is compatible when protocol versions overlap', () => {
      const editor: EditorProfile = { ...MIN_EDITOR, protocols: [{ name: 'acp', versions: [1, 2] }] };
      const r = engine([FULL], [editor]).check('full-model', 'min');
      expect(r.status).toBe('compatible');
    });

    it('throws on an unknown model id', () => {
      expect(() => engine([FULL], [MIN_EDITOR]).check('ghost', 'min')).toThrow(/Unknown model/);
    });

    it('throws on an unknown editor id', () => {
      expect(() => engine([FULL], [MIN_EDITOR]).check('full-model', 'ghost')).toThrow(/Unknown editor/);
    });
  });

  describe('matrix()', () => {
    it('produces a rows × editors grid', () => {
      const m = engine([FULL, NONE], [MIN_EDITOR]).matrix();
      expect(m.rows).toHaveLength(2);
      expect(m.rows[0]).toHaveLength(1);
      expect(m.rows[0]![0]!.status).toBe('compatible');
      expect(m.rows[1]![0]!.status).toBe('incompatible');
    });

    it('carries the runtime, models, and editors', () => {
      const m = engine([FULL], [MIN_EDITOR]).matrix();
      expect(m.runtime.id).toBe('uas');
      expect(m.models).toHaveLength(1);
      expect(m.editors).toHaveLength(1);
    });
  });

  describe('gaps()', () => {
    it('surfaces every gap across the matrix, de-duplicated', () => {
      const gaps = engine([NO_TOOLS], [MIN_EDITOR]).gaps();
      expect(gaps.some((g) => g.key === 'toolCalling' && g.dimension === 'model')).toBe(true);
    });

    it('is empty when everything is compatible', () => {
      expect(engine([FULL], [MIN_EDITOR]).gaps()).toEqual([]);
    });

    it('de-duplicates a gap that appears for multiple editors', () => {
      const e1: EditorProfile = { ...MIN_EDITOR, id: 'e1' };
      const e2: EditorProfile = { ...MIN_EDITOR, id: 'e2' };
      const gaps = engine([NO_TOOLS], [e1, e2]).gaps();
      // The same (model, editor, dimension, key) never repeats; two editors →
      // two distinct cells, so two toolCalling gaps (one per editor).
      expect(gaps.filter((g) => g.key === 'toolCalling')).toHaveLength(2);
    });
  });

  describe('summary()', () => {
    it('counts by status', () => {
      const s = engine([FULL, NONE], [MIN_EDITOR]).summary();
      expect(s.compatible).toBe(1);
      expect(s.incompatible).toBe(1);
      expect(s.degraded).toBe(0);
      expect(s.total).toBe(2);
    });
  });

  describe('built-in profiles', () => {
    it('detectModelProfile uses the IN-008 tables', () => {
      const p = detectModelProfile('anthropic', 'claude-sonnet-4-5');
      expect(p.capabilities.toolCalling).toBe(true);
      expect(p.capabilities.multimodal).toBe(true);
    });

    it('defaultModels spans the capability space', () => {
      const models = defaultModels();
      expect(models.length).toBeGreaterThan(0);
      // At least one model lacks tool calling (a small local model) so the
      // matrix surfaces a real gap.
      expect(models.some((m) => !m.capabilities.toolCalling)).toBe(true);
    });

    it('every built-in editor works with a full-capability model', () => {
      expect(EDITORS.map((e) => e.id)).toEqual(['zed', 'cursor', 'vscode', 'claude-code', 'opencode', 'codex']);
      const e = createCompatibilityEngine({ version: '0.1.0' });
      for (const { id } of EDITORS) expect(e.check('claude-sonnet-4-5', id).gaps).toEqual([]);
    });

    it('createCompatibilityEngine builds a working engine end to end', () => {
      const e = createCompatibilityEngine({ version: '0.1.0' });
      const m = e.matrix();
      expect(m.runtime.version).toBe('0.1.0');
      // Zed + a full-capability model is compatible.
      const zedIdx = m.editors.findIndex((x) => x.id === 'zed');
      const claudeIdx = m.models.findIndex((x) => x.id === 'claude-sonnet-4-5');
      expect(m.rows[claudeIdx]![zedIdx]!.status).toBe('compatible');
      // A no-tool-calling model is incompatible with Zed.
      const noToolsIdx = m.models.findIndex((x) => !x.capabilities.toolCalling);
      expect(m.rows[noToolsIdx]![zedIdx]!.status).toBe('incompatible');
    });

    it('summary is consistent with the matrix', () => {
      const e = createCompatibilityEngine({ version: '0.1.0' });
      const s = e.summary();
      expect(s.total).toBe(e.modelProfiles.length * e.editorProfiles.length);
    });
  });
});
