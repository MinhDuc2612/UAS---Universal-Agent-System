import '@testing-library/jest-dom/vitest';
import { describe, it, expect } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { StatusPill } from '../components/StatusPill';
import { footerMode } from '../footerMode';
import { useTheme } from '../hooks/useTheme';

describe('StatusPill', () => {
  it('renders the connected state', () => {
    render(<StatusPill state="connected" />);
    expect(screen.getByRole('status')).toHaveTextContent('Connected');
  });

  it('renders the disconnected state', () => {
    render(<StatusPill state="disconnected" />);
    expect(screen.getByRole('status')).toHaveTextContent('Disconnected');
  });

  it('renders the connecting state', () => {
    render(<StatusPill state="connecting" />);
    expect(screen.getByRole('status')).toHaveTextContent('Connecting');
  });
});

describe('footerMode (v3 rule 8)', () => {
  it('is disconnected when the API is unreachable', () => {
    expect(footerMode('disconnected', ['ollama'])).toBe('disconnected');
    expect(footerMode('connecting', [])).toBe('disconnected');
  });

  it('is local-only when there are no providers', () => {
    expect(footerMode('connected', [])).toBe('local-only');
  });

  it('is local-only when every provider is local (ollama)', () => {
    expect(footerMode('connected', ['ollama'])).toBe('local-only');
  });

  it('is hybrid when any remote provider is present', () => {
    expect(footerMode('connected', ['ollama', 'anthropic'])).toBe('hybrid');
    expect(footerMode('connected', ['openai'])).toBe('hybrid');
  });
});

describe('useTheme', () => {
  it('defaults to dark and toggles the data-theme attribute', () => {
    const { result } = renderHook(useTheme);
    // No matchMedia in jsdom → dark default.
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    act(() => {
      result.current.toggle();
    });
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });
});

// Minimal renderHook helper (avoids an extra dependency).
function renderHook<T>(hook: () => T): { result: { current: T } } {
  let value!: T;
  function Harness() {
    value = hook();
    return null;
  }
  render(<Harness />);
  return {
    result: {
      get current() {
        return value;
      },
    },
  };
}
