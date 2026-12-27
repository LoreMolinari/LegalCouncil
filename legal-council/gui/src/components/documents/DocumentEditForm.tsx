import { useTranslation } from 'react-i18next';
import type { DocumentView } from '@/lib/api';
import type { DocumentEditState } from '@/hooks/useDocumentEdit';
import { ErrorNotice } from '../ui';
import { ClassificationSelect, SideSelect } from './DocumentFields';

/** Side and classification form under a document row. Opened by the row's edit button. */
export default function DocumentEditForm({
  doc,
  edit,
}: {
  doc: DocumentView;
  edit: DocumentEditState;
}) {
  const { t } = useTranslation();
  return (
    <form
      className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end"
      onSubmit={(e) => {
        e.preventDefault();
        void edit.save(doc.id);
      }}
    >
      <SideSelect
        id={`edit-side-${doc.id}`}
        sides={edit.sides}
        value={edit.side}
        onChange={edit.setSide}
      />
      <ClassificationSelect
        id={`edit-class-${doc.id}`}
        value={edit.classification}
        onChange={edit.setClassification}
      />
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={edit.busy}
          className="legal-btn-primary px-3 py-1.5 text-xs"
        >
          {edit.busy ? t('common.loading') : t('documents.editSave')}
        </button>
        <button
          type="button"
          onClick={edit.cancel}
          className="legal-btn-secondary px-3 py-1.5 text-xs"
        >
          {t('documents.editCancel')}
        </button>
      </div>
      <div className="sm:col-span-3">
        <ErrorNotice error={edit.error} />
      </div>
    </form>
  );
}
