import '@testing-library/jest-dom/vitest';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Advanced } from './Advanced';

describe('Advanced (Phase 7e)', () => {
  it('is closed by default and holds what it is given', () => {
    render(
      <Advanced>
        <p>uas run "task"</p>
      </Advanced>
    );
    const fold = screen.getByText('Advanced').closest('details');
    expect(fold).not.toHaveAttribute('open');
    expect(fold).toContainElement(screen.getByText('uas run "task"'));
  });
});
