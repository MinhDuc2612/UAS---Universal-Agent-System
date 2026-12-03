import { describe, expect, it } from 'vitest';
import { ACP_AGENT_METHODS, ACP_SPEC_VERSION, AcpSession } from '../../src/interop/acp.js';

describe('ACP types (IP-002)', () => {
  it('exposes a spec version constant (pin tracked as U-6)', () => {
    expect(typeof ACP_SPEC_VERSION).toBe('string');
    expect(ACP_SPEC_VERSION.length).toBeGreaterThan(0);
  });

  it('declares the agent method surface', () => {
    expect(ACP_AGENT_METHODS).toContain('initialize');
    expect(ACP_AGENT_METHODS).toContain('session/new');
    expect(ACP_AGENT_METHODS).toContain('session/prompt');
    expect(ACP_AGENT_METHODS).toContain('session/cancel');
  });

  it('session state machine: valid path', () => {
    const session = new AcpSession('s1');
    expect(session.state).toBe('initializing');
    session.transition('active');
    session.pushUpdate({ type: 'messageDelta', role: 'assistant', text: 'hello' });
    session.transition('suspended');
    session.transition('active');
    session.transition('closed');
    expect(session.state).toBe('closed');
    expect(session.getUpdates()).toHaveLength(1);
  });

  it('session state machine: invalid transitions throw', () => {
    const session = new AcpSession('s2');
    expect(() => session.transition('closed')).toThrow(/Invalid ACP session transition/);
    session.transition('active');
    session.transition('closed');
    expect(() => session.transition('active')).toThrow(/Invalid ACP session transition/);
  });

  it('updates only allowed while active', () => {
    const session = new AcpSession('s3');
    expect(() => session.pushUpdate({ type: 'messageDelta', role: 'user', text: 'x' })).toThrow(/state initializing/);
    session.transition('active');
    session.pushUpdate({
      type: 'toolCall',
      toolCallId: 't1',
      name: 'read_file',
      status: 'inProgress',
    });
    expect(session.getUpdates()).toHaveLength(1);
  });
});
