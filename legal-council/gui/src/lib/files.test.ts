import { describe, expect, it } from 'vitest';
import { MAX_FILE_BYTES, checkUploadFile } from './files';

describe('checkUploadFile', () => {
  it('accepts the supported extensions, case-insensitively', () => {
    for (const name of ['contract.pdf', 'Letter.DOCX', 'notes.txt', 'readme.md']) {
      expect(checkUploadFile({ name, size: 10 })).toEqual({ ok: true });
    }
  });

  it('rejects unsupported and extensionless files before sending them', () => {
    expect(checkUploadFile({ name: 'scan.rtf', size: 10 })).toEqual({
      ok: false,
      reason: 'unsupported_type',
    });
    expect(checkUploadFile({ name: 'archive', size: 10 })).toEqual({
      ok: false,
      reason: 'unsupported_type',
    });
    expect(checkUploadFile({ name: 'x.pdf.exe', size: 10 })).toEqual({
      ok: false,
      reason: 'unsupported_type',
    });
  });

  it('applies the 50 MB per-file limit', () => {
    expect(checkUploadFile({ name: 'big.pdf', size: MAX_FILE_BYTES })).toEqual({ ok: true });
    expect(checkUploadFile({ name: 'big.pdf', size: MAX_FILE_BYTES + 1 })).toEqual({
      ok: false,
      reason: 'too_large',
    });
  });
});
