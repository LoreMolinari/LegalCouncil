import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';
import { api, type Classification, type DocumentView, type Side } from '@/lib/api';
import { useAsyncAction } from './useAsyncAction';

export interface DocumentEditState {
  /** The one document whose side/classification form is open, or null. */
  editingId: string | null;
  /** The sides the case's procedure type accepts; the form offers only these. */
  sides: readonly Side[];
  side: Side;
  setSide: (side: Side) => void;
  classification: Classification;
  setClassification: (classification: Classification) => void;
  busy: boolean;
  error: unknown;
  start: (doc: DocumentView) => void;
  cancel: () => void;
  save: (documentId: string) => Promise<boolean>;
}

/** Edit form state for the document list: one open row at a time. */
export function useDocumentEdit(
  caseId: string,
  sides: readonly Side[],
  onSaved: () => void,
): DocumentEditState {
  const { t } = useTranslation();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [side, setSide] = useState<Side>(sides[0]);
  const [classification, setClassification] = useState<Classification>('other');
  const action = useAsyncAction();

  const start = (doc: DocumentView) => {
    setEditingId(doc.id);
    // A side stored before the server checked it against the case type would be refused on save.
    setSide(sides.includes(doc.side) ? doc.side : sides[0]);
    setClassification(doc.classification);
    action.reset();
  };

  const cancel = () => {
    setEditingId(null);
    action.reset();
  };

  // Keep the selections on failure so the user can retry; a 409 means the dossier was finalized meanwhile.
  const save = (documentId: string) =>
    action.run(async () => {
      await api.updateDocument(caseId, documentId, { side, classification });
      toast.success(t('documents.updated'));
      setEditingId(null);
      onSaved();
    });

  return {
    editingId,
    sides,
    side,
    setSide,
    classification,
    setClassification,
    busy: action.busy,
    error: action.error,
    start,
    cancel,
    save,
  };
}
