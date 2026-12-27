// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import type { TranscriptEntry } from '@/lib/api';
import { useCourtroomState } from '@/hooks/useCourtroomState';
import CourtroomScreen from './CourtroomScreen';

vi.mock('@/hooks/useCourtroomState', () => ({ useCourtroomState: vi.fn() }));
vi.mock('./CourtroomHeader', () => ({ default: () => null }));
vi.mock('./CourtroomTable', () => ({ default: () => null }));
vi.mock('./CourtroomTranscript', () => ({ default: () => null }));
vi.mock('./ExportAllBanner', () => ({
  default: ({ runId }: { runId: string }) => <div>Export parent {runId}</div>,
}));

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('offers the parent export in both views at the retained-tail limit', () => {
  const entries = Array.from({ length: 200 }, () => ({}) as TranscriptEntry);
  vi.mocked(useCourtroomState).mockReturnValue({
    selectedSubRun: 'parent-run-1',
    polling: { entriesBySubRun: { 'parent-run-1': entries }, seats: [] },
    isPending: false,
    observedPhases: [],
    reducedMotion: false,
  } as unknown as ReturnType<typeof useCourtroomState>);
  render(<CourtroomScreen runId="parent-run" />);
  expect(screen.getByText('Export parent parent-run')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Transcript' }));
  expect(screen.getByText('Export parent parent-run')).toBeTruthy();
});

it('does not show a truncation warning below the retained-tail limit', () => {
  vi.mocked(useCourtroomState).mockReturnValue({
    selectedSubRun: 'parent-run-1',
    polling: { entriesBySubRun: { 'parent-run-1': [{} as TranscriptEntry] }, seats: [] },
    isPending: false,
    observedPhases: [],
    reducedMotion: false,
  } as unknown as ReturnType<typeof useCourtroomState>);
  render(<CourtroomScreen runId="parent-run" />);
  expect(screen.queryByText('Export parent parent-run')).toBeNull();
});
