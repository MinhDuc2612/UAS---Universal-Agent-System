import { describe, expect, it } from 'vitest';
import { HOOK_EVENTS, HooksEngine, type HookEvent } from '../../src/infrastructure/hooks/index.js';

describe('canonical events (IF-003)', () => {
  it('exposes exactly the 8 canonical events, frozen', () => {
    expect(HOOK_EVENTS).toEqual([
      'SessionStart',
      'SessionEnd',
      'UserPromptSubmit',
      'PreToolUse',
      'PostToolUse',
      'PreCompact',
      'Notification',
      'Stop',
    ]);
    expect(Object.isFrozen(HOOK_EVENTS)).toBe(true);
  });
});

describe('hooks engine (IF-003)', () => {
  it('registers, counts, and unregisters hooks per event', () => {
    const engine = new HooksEngine();
    const id = engine.register('SessionStart', () => {});
    expect(engine.countFor('SessionStart')).toBe(1);
    expect(engine.countFor('Stop')).toBe(0);
    expect(engine.unregister(id)).toBe(true);
    expect(engine.countFor('SessionStart')).toBe(0);
    expect(engine.unregister(id)).toBe(false);
  });

  it('fires hooks in registration order with per-emission seq', async () => {
    const engine = new HooksEngine();
    const seen: Array<{ event: HookEvent; data: number; seq: number }> = [];
    engine.register<number>('PreToolUse', (ctx) => {
      seen.push({ event: ctx.event, data: ctx.data, seq: ctx.seq });
    });
    engine.register<number>('PreToolUse', (ctx) => {
      seen.push({ event: ctx.event, data: ctx.data, seq: ctx.seq });
    });

    const result = await engine.emit('PreToolUse', 42);
    expect(result.ran).toBe(2);
    expect(result.aborted).toBe(false);
    expect(seen).toEqual([
      { event: 'PreToolUse', data: 42, seq: 1 },
      { event: 'PreToolUse', data: 42, seq: 1 },
    ]);
    // seq increments per emission, not per hook.
    const second = await engine.emit('PreToolUse', 7);
    expect(second.results.every((r) => r.ok)).toBe(true);
  });

  it('fires on all 8 events', async () => {
    const engine = new HooksEngine();
    const fired: HookEvent[] = [];
    for (const event of HOOK_EVENTS) {
      engine.register(event, (ctx) => {
        fired.push(ctx.event);
      });
    }
    for (const event of HOOK_EVENTS) await engine.emit(event, null);
    expect(fired).toEqual([...HOOK_EVENTS]);
  });

  it('standard profile: a throwing hook is recorded, remaining hooks still run', async () => {
    const engine = new HooksEngine('standard');
    const ran: string[] = [];
    engine.register('Stop', () => {
      throw new Error('boom');
    });
    engine.register('Stop', () => {
      ran.push('second');
    });

    const result = await engine.emit('Stop', null);
    expect(result.aborted).toBe(false);
    expect(result.ran).toBe(1);
    expect(result.results[0]?.ok).toBe(false);
    expect(result.results[0]?.error).toBe('boom');
    expect(result.results[1]?.ok).toBe(true);
    expect(ran).toEqual(['second']);
  });

  it('strict profile: a throwing hook aborts the event and no later hook runs', async () => {
    const engine = new HooksEngine('strict');
    const ran: string[] = [];
    engine.register('Stop', () => {
      throw new Error('boom');
    });
    engine.register('Stop', () => {
      ran.push('second');
    });

    const result = await engine.emit('Stop', null);
    expect(result.aborted).toBe(true);
    expect(result.ran).toBe(0);
    expect(result.results).toHaveLength(1);
    expect(ran).toEqual([]);
  });

  it('awaits async hooks before running later hooks', async () => {
    const engine = new HooksEngine();
    const order: string[] = [];
    engine.register('Notification', async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push('async');
    });
    engine.register('Notification', () => {
      order.push('sync');
    });
    await engine.emit('Notification', null);
    expect(order).toEqual(['async', 'sync']);
  });
});
