import { useTranslation } from 'react-i18next';
import type { Classification, Side } from '@/lib/api';
import type { DocumentUploadState } from '@/hooks/useDocumentUpload';
import { ErrorNotice, LoadingText } from '../ui';
import { ClassificationSelect, SideSelect } from './DocumentFields';
import DropZone from './DropZone';

interface Props {
  /** The sides the case's procedure type accepts. */
  sides: readonly Side[];
  side: Side;
  onSideChange: (side: Side) => void;
  classification: Classification;
  onClassificationChange: (classification: Classification) => void;
  upload: DocumentUploadState;
}

/**
 * Upload card: side and classification apply to the files chosen here. The API has no route to
 * change them after upload except the row edit form.
 */
export default function UploadControls({
  sides,
  side,
  onSideChange,
  classification,
  onClassificationChange,
  upload,
}: Props) {
  const { t } = useTranslation();
  const { progress, errors, flagged } = upload;

  return (
    <div className="legal-card space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <SideSelect id="doc-side" sides={sides} value={side} onChange={onSideChange} />
        <ClassificationSelect
          id="doc-classification"
          value={classification}
          onChange={onClassificationChange}
        />
      </div>

      <DropZone progress={progress} onFiles={(files) => void upload.uploadFiles(files)} />

      {progress && (
        <LoadingText
          label={t('documents.uploading', { current: progress.current, total: progress.total })}
        />
      )}
      <ErrorNotice error={upload.error} onRetry={undefined} />
      {errors.length > 0 && (
        <ul className="space-y-2" aria-label={t('common.error')}>
          {errors.map((e, i) => (
            <li key={i} role="alert" className="text-xs text-accent-danger">
              {t('documents.uploadFailed', { name: e.name })} {e.message}
            </li>
          ))}
        </ul>
      )}
      {flagged.length > 0 && (
        <ul role="status" className="space-y-2">
          {flagged.map((name, i) => (
            <li key={i} className="text-xs text-accent-warning">
              {t('documents.possiblyInvisible', { name })}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
