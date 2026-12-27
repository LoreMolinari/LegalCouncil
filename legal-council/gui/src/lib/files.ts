// Client-side checks for document upload. The server is the authority on accepted
// types and content; these checks only give fast feedback before a file is sent.

export const ALLOWED_EXTENSIONS = ['.pdf', '.docx', '.txt', '.md'] as const;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

type UploadCheck = { ok: true } | { ok: false; reason: 'unsupported_type' | 'too_large' };

export function checkUploadFile(file: { name: string; size: number }): UploadCheck {
  const dot = file.name.lastIndexOf('.');
  const extension = dot >= 0 ? file.name.slice(dot).toLowerCase() : '';
  if (!(ALLOWED_EXTENSIONS as readonly string[]).includes(extension)) {
    return { ok: false, reason: 'unsupported_type' };
  }
  if (file.size > MAX_FILE_BYTES) return { ok: false, reason: 'too_large' };
  return { ok: true };
}
