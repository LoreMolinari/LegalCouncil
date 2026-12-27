import { useTranslation } from 'react-i18next';
import { FileText } from 'lucide-react';
import { useStore } from '@/lib/store';
import type { DocumentView } from '@/lib/api';
import { localeFor } from '@/lib/format';
import type { LoadState } from '@/hooks/useLoad';
import type { DocumentEditState } from '@/hooks/useDocumentEdit';
import { Loadable } from '../Loadable';
import { EmptyState } from '../ui';
import DocumentRow from './DocumentRow';

interface Props {
  docs: LoadState<DocumentView[]>;
  dossierFinalized: boolean;
  edit: DocumentEditState;
  onRemove: (doc: DocumentView) => void;
}

/** The case's documents from the server, one DocumentRow each. */
export default function DocumentList({ docs, dossierFinalized, edit, onRemove }: Props) {
  const { t } = useTranslation();
  const locale = localeFor(useStore((s) => s.language));
  const emptyDocuments = (
    <EmptyState icon={<FileText className="w-12 h-12" />} message={t('documents.empty')} />
  );

  return (
    <div className="space-y-3">
      <h3 className="text-sm font-semibold text-gray-100">{t('documents.title')}</h3>
      <Loadable state={docs} empty={emptyDocuments} errorFirst>
        {(documents) =>
          documents.length === 0 ? (
            emptyDocuments
          ) : (
            <>
              <p className="text-xs text-gray-500" aria-live="polite">
                {t('documents.list', { count: documents.length })}
              </p>
              <ul className="space-y-2">
                {documents.map((doc) => (
                  <DocumentRow
                    key={doc.id}
                    doc={doc}
                    locale={locale}
                    dossierFinalized={dossierFinalized}
                    edit={edit}
                    onRemove={onRemove}
                  />
                ))}
              </ul>
            </>
          )
        }
      </Loadable>
    </div>
  );
}
