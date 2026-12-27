// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import '@/lib/i18n';
import { useStore } from '@/lib/store';
import Layout from '@/components/Layout';

beforeEach(() => useStore.setState({ sidebarOpen: true }));
afterEach(() => cleanup());

function renderLayout(initialEntry = '/') {
  const view = render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Layout>
        <p>page</p>
      </Layout>
    </MemoryRouter>,
  );
  const main = view.container.querySelector('main') as HTMLElement;
  const aside = view.container.querySelector('aside') as HTMLElement;
  return { main, aside };
}

describe('Layout sidebar', () => {
  it('leaves the content margin at the expanded sidebar width while open', () => {
    const { main, aside } = renderLayout();
    expect(aside.className).toContain('w-64');
    expect(main.className).toContain('lg:ml-64');
    expect(main.className).not.toContain('lg:ml-16');
  });

  it('exposes desktop destinations as links and marks the current page', () => {
    renderLayout('/cases');
    const casesLink = screen.getByRole('link', { name: 'Pratiche' });
    expect(casesLink.getAttribute('href')).toBe('/cases');
    expect(casesLink.getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: 'Dashboard' }).getAttribute('aria-current')).toBeNull();
  });

  it('names collapsed icon links accessibly', () => {
    renderLayout();
    act(() => useStore.getState().toggleSidebar());
    expect(screen.getByRole('link', { name: 'Pratiche' }).getAttribute('href')).toBe('/cases');
  });

  it('names the mobile dialog and closes it after following a navigation link', () => {
    renderLayout('/');
    fireEvent.click(screen.getByRole('button', { name: 'Apri il menu' }));
    const dialog = screen.getByRole('dialog', { name: 'Consiglio Legale' });
    const casesLink = within(dialog).getByRole('link', { name: 'Pratiche' });
    expect(casesLink.getAttribute('aria-current')).toBeNull();
    fireEvent.click(casesLink);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('link', { name: 'Pratiche' }).getAttribute('aria-current')).toBe(
      'page',
    );
  });

  it('moves the content margin with the sidebar, so the gap closes when it collapses', () => {
    const { main, aside } = renderLayout();
    act(() => useStore.getState().toggleSidebar());
    expect(aside.className).toContain('w-16');
    expect(main.className).toContain('lg:ml-16');
    expect(main.className).not.toContain('lg:ml-64');

    act(() => useStore.getState().toggleSidebar());
    expect(main.className).toContain('lg:ml-64');
    expect(main.className).not.toContain('lg:ml-16');
  });
});
