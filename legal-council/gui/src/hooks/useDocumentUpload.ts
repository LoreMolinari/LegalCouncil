import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import toast from 'react-hot-toast';
import { ApiError, api, type Classification, type Side } from '@/lib/api';
import { checkUploadFile } from '@/lib/files';
import { describeError } from '@/components/ui';
import { useAsyncAction } from './useAsyncAction';

interface UploadFailure {
  name: string;
  message: string;
}

interface Options {
  caseId: string;
  side: Side;
  classification: Classification;
  /** Called once when at least one file was stored (the list reloads). */
  onUploaded: () => void;
}

/** Why this file is not worth sending, or undefined. */
function localRefusal(file: File, t: TFunction): string | undefined {
  const check = checkUploadFile(file);
  if (check.ok) return undefined;
  return check.reason === 'too_large' ? t('documents.tooLarge') : t('documents.unsupportedType');
}

/**
 * Uploads a batch file by file. Files the server refuses are listed per name; network and token
 * failures stop the batch and surface through `error`.
 */
export function useDocumentUpload({ caseId, side, classification, onUploaded }: Options) {
  const { t } = useTranslation();
  const [progress, setProgress] = useState<{ current: number; total: number } | null>(null);
  const [errors, setErrors] = useState<UploadFailure[]>([]);
  /** Names of stored files with text that a reader may not see. */
  const [flagged, setFlagged] = useState<string[]>([]);
  const action = useAsyncAction();

  const uploadFiles = async (files: File[]) => {
    if (files.length === 0) return;
    setErrors([]);
    setFlagged([]);
    let uploaded = 0;
    let lastName = '';
    const failures: UploadFailure[] = [];
    const invisible: string[] = [];
    await action.run(async () => {
      try {
        for (const [index, file] of files.entries()) {
          setProgress({ current: index + 1, total: files.length });
          const refusal = localRefusal(file, t);
          if (refusal) {
            failures.push({ name: file.name, message: refusal });
            continue;
          }
          try {
            const { warnings } = await api.uploadDocumentRaw(caseId, file, {
              side,
              classification,
            });
            if (warnings.includes('possibly_invisible_text')) invisible.push(file.name);
            uploaded += 1;
            lastName = file.name;
          } catch (err) {
            // Server validation (400 validation_failed, 413 payload_too_large) is shown per file.
            // Network or token failures are thrown: they stop the batch and reach upload.error.
            if (!(err instanceof ApiError && err.kind === 'http')) throw err;
            const info = describeError(err, t);
            failures.push({
              name: file.name,
              message: [info.title, info.detail].filter(Boolean).join(' '),
            });
          }
        }
      } finally {
        setProgress(null);
        setErrors(failures);
        setFlagged(invisible);
        if (uploaded > 0) {
          toast.success(t('documents.uploaded', { name: lastName }));
          onUploaded();
        }
      }
    });
  };

  return { uploadFiles, progress, errors, flagged, error: action.error, busy: action.busy };
}

export type DocumentUploadState = ReturnType<typeof useDocumentUpload>;
