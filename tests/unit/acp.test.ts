import { describe, expect, it } from 'vitest';
import { ACP_AGENT_METHODS, ACP_PROTOCOL_VERSION, ACP_SPEC_VERSION, AcpSession } from '../../src/interop/acp.js';

describe('ACP types (IP-002)', () => {
  it('pins ACP protocolVersion 1 (U-6 resolved: stable v1 wire)', () => {
    expect(ACP_PROTOCOL_VERSION).toBe(1);
    expect(ACP_SPEC_VERSION).toBe('v1');
  });

  it('declares the agent method surface', () => {
    expect(ACP_AGENT_METHODS).toContain('initialize');
    expect(ACP_AGENT_METHODS).toContain('session/new');
    expect(ACP_AGENT_METHODS).toContain('session/load');
    expect(ACP_AGENT_METHODS).toContain('session/prompt');
    expect(ACP_AGENT_METHODS).toContain('session/cancel');
  });

  it('session state machine: valid path', () => {
    const session = new AcpSession('s1');
    expect(session.state).toBe('initializing');
    session.transition('active');
    session.pushUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } });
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
    expect(() =>
      session.pushUpdate({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'x' } })
    ).toThrow(/state initializing/);
    session.transition('active');
    session.pushUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      title: 'read src/a.ts',
      kind: 'read',
      status: 'in_progress',
    });
    expect(session.getUpdates()).toHaveLength(1);
  });
});
