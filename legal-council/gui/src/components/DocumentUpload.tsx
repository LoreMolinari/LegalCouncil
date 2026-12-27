import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  api,
  SIDES_BY_PROCEDURE,
  type Classification,
  type DocumentView,
  type ProcedureType,
  type Side,
} from '@/lib/api';
import { useSharedLoad } from '@/hooks/useSharedLoad';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { useDocumentUpload } from '@/hooks/useDocumentUpload';
import { useDocumentEdit } from '@/hooks/useDocumentEdit';
import { ConfirmDialog, ErrorNotice, SimulatedNotice } from './ui';
import UploadControls from './documents/UploadControls';
import DocumentList from './documents/DocumentList';
import toast from 'react-hot-toast';

interface Props {
  caseId: string;
  /** The case's procedure type, which decides the document sides the server accepts. */
  procedureType: ProcedureType;
  /** A finalized dossier locks document side and classification. */
  dossierFinalized?: boolean;
}

/** The upload side, kept to the sides the case's procedure type accepts. */
function useSideChoice(procedureType: ProcedureType) {
  const sides = SIDES_BY_PROCEDURE[procedureType];
  const [chosen, setSide] = useState<Side>(sides[0]);
  return { sides, side: sides.includes(chosen) ? chosen : sides[0], setSide };
}

export default function DocumentUpload({ caseId, procedureType, dossierFinalized = false }: Props) {
  const { t } = useTranslation();
  const docs = useSharedLoad(`documents:${caseId}`, () => api.listDocuments(caseId));
  const { sides, side, setSide } = useSideChoice(procedureType);
  const [classification, setClassification] = useState<Classification>('other');
  const upload = useDocumentUpload({ caseId, side, classification, onUploaded: docs.reload });
  const edit = useDocumentEdit(caseId, sides, docs.reload);
  const [pendingDelete, setPendingDelete] = useState<DocumentView | null>(null);
  const remove = useAsyncAction();
  const confirmDelete = async () => {
    if (!pendingDelete) return;
    await remove.run(async () => {
      await api.deleteDocument(caseId, pendingDelete.id);
      setPendingDelete(null);
      toast.success(t('documents.removed'));
      docs.reload();
    });
  };

  return (
    <div className="space-y-5">
      <SimulatedNotice />

      <UploadControls
        sides={sides}
        side={side}
        onSideChange={setSide}
        classification={classification}
        onClassificationChange={setClassification}
        upload={upload}
      />

      <DocumentList
        docs={docs}
        dossierFinalized={dossierFinalized}
        edit={edit}
        onRemove={(doc) => {
          remove.reset();
          setPendingDelete(doc);
        }}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t('documents.removeTitle')}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => void confirmDelete()}
        confirmLabel={t('common.delete')}
        busy={remove.busy}
      >
        <p>{t('documents.removeBody', { name: pendingDelete?.filename ?? '' })}</p>
        <ErrorNotice error={remove.error} />
      </ConfirmDialog>
    </div>
  );
}
