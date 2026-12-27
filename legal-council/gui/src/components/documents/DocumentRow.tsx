import { useTranslation } from 'react-i18next';
import { FileText, Pencil, Trash2 } from 'lucide-react';
import type { DocumentView } from '@/lib/api';
import { formatBytes, formatDate } from '@/lib/format';
import type { DocumentEditState } from '@/hooks/useDocumentEdit';
import DocumentEditForm from './DocumentEditForm';

interface Props {
  doc: DocumentView;
  locale: string;
  dossierFinalized: boolean;
  edit: DocumentEditState;
  onRemove: (doc: DocumentView) => void;
}

/** One document: name, facts, edit and remove buttons, and the edit form when open. */
export default function DocumentRow({ doc, locale, dossierFinalized, edit, onRemove }: Props) {
  const { t } = useTranslation();
  const editing = edit.editingId === doc.id;
  const lockedId = `doc-locked-${doc.id}`;

  return (
    <li className="p-3 rounded-lg bg-dark-elevated border border-dark-border space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <FileText className="w-4 h-4 text-accent-primary flex-shrink-0" aria-hidden="true" />
          <div className="min-w-0">
            <p className="text-sm text-gray-200 truncate">{doc.filename}</p>
            <p className="text-xs text-gray-500">
              {t(`documents.side.${doc.side}`)} ·{' '}
              {t(`documents.classification.${doc.classification}`)} · {t('documents.size')}{' '}
              {formatBytes(doc.size_bytes, locale)} · {t('documents.added')}{' '}
              {formatDate(doc.created_at, locale)}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1 flex-shrink-0">
          <button
            type="button"
            onClick={() => (dossierFinalized ? undefined : edit.start(doc))}
            aria-disabled={dossierFinalized}
            aria-describedby={dossierFinalized ? lockedId : undefined}
            className={`p-1.5 rounded transition-colors ${dossierFinalized ? 'text-gray-600 cursor-not-allowed' : 'text-gray-400 hover:text-accent-primary hover:bg-accent-primary/10'}`}
            aria-label={`${t('documents.editButton')}: ${doc.filename}`}
          >
            <Pencil className="w-4 h-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => onRemove(doc)}
            className="p-1.5 rounded text-gray-400 hover:text-accent-danger hover:bg-accent-danger/10 transition-colors"
            aria-label={`${t('documents.remove')}: ${doc.filename}`}
          >
            <Trash2 className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>
      {dossierFinalized && (
        <p id={lockedId} className="text-xs text-accent-warning">
          {t('documents.lockedFinalized')}
        </p>
      )}
      {editing && <DocumentEditForm doc={doc} edit={edit} />}
    </li>
  );
}
