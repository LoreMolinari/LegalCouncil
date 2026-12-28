// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18n from '@/lib/i18n';
import DropZone from './DropZone';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

afterEach(() => cleanup());

const file = new File(['testo'], 'nota.txt', { type: 'text/plain' });

/** Drops `file` on the zone and reports whether the browser default was prevented. */
function dropFile(): boolean {
  const zone = screen.getByText('Choose files').closest('.drop-zone')!;
  return !fireEvent.drop(zone, { dataTransfer: { files: [file] } });
}

it('hands dropped files over when no upload is running', () => {
  const onFiles = vi.fn();
  render(<DropZone progress={null} onFiles={onFiles} />);
  expect(dropFile()).toBe(true);
  expect(onFiles).toHaveBeenCalledWith([file]);
});

it('ignores a drop while an upload is running, without letting the browser open the file', () => {
  const onFiles = vi.fn();
  render(<DropZone progress={{ current: 1, total: 2 }} onFiles={onFiles} />);
  expect(dropFile()).toBe(true);
  expect(onFiles).not.toHaveBeenCalled();
});
