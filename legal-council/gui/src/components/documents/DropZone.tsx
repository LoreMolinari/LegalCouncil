import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Upload } from 'lucide-react';
import { ALLOWED_EXTENSIONS } from '@/lib/files';

/** Drag-and-drop target and file picker. Hands the chosen files to `onFiles`. */
export default function DropZone({
  progress,
  onFiles,
}: {
  progress: { current: number; total: number } | null;
  onFiles: (files: File[]) => void;
}) {
  const { t } = useTranslation();
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const pick = (list: FileList | null) => {
    if (!list) return;
    onFiles(Array.from(list));
    if (inputRef.current) inputRef.current.value = '';
  };

  return (
    <div
      className={`drop-zone ${dragging ? 'drop-zone-active' : ''} ${progress ? 'opacity-70' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        // The picker is disabled during an upload; a drop must not start a second, overlapping batch.
        if (progress === null) pick(e.dataTransfer.files);
      }}
    >
      <Upload
        className={`w-10 h-10 mx-auto mb-3 ${dragging ? 'text-accent-primary' : 'text-gray-500'}`}
        aria-hidden="true"
      />
      <p className="text-sm text-gray-300 mb-1">{t('documents.dropZone')}</p>
      <p className="text-xs text-gray-500 mb-3">{t('documents.orChoose')}</p>
      <label className="legal-btn-primary cursor-pointer">
        {t('documents.chooseFiles')}
        <input
          ref={inputRef}
          id="doc-file"
          type="file"
          multiple
          accept={ALLOWED_EXTENSIONS.join(',')}
          className="sr-only"
          onChange={(e) => pick(e.target.files)}
          disabled={progress !== null}
        />
      </label>
      <p className="text-xs text-gray-500 mt-3">{t('documents.supported')}</p>
    </div>
  );
}
