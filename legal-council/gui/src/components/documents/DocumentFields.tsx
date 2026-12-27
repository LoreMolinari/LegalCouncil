import { useTranslation } from 'react-i18next';
import type { Classification, Side } from '@/lib/api';

const CLASSIFICATIONS: Classification[] = [
  'claim',
  'defense',
  'evidence',
  'submission',
  'testimony',
  'other',
];

/** Side selector: labelled select used by the upload controls and the row edit form. */
export function SideSelect({
  id,
  sides,
  value,
  onChange,
}: {
  id: string;
  /** The sides the case's procedure type accepts. */
  sides: readonly Side[];
  value: Side;
  onChange: (side: Side) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-xs text-gray-400">
        {t('documents.sideLabel')}
      </label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value as Side)}
        className="legal-input text-sm"
      >
        {sides.map((s) => (
          <option key={s} value={s}>
            {t(`documents.side.${s}`)}
          </option>
        ))}
      </select>
    </div>
  );
}

/** Classification selector: labelled select used by the upload controls and the row edit form. */
export function ClassificationSelect({
  id,
  value,
  onChange,
}: {
  id: string;
  value: Classification;
  onChange: (classification: Classification) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-xs text-gray-400">
        {t('documents.classificationLabel')}
      </label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value as Classification)}
        className="legal-input text-sm"
      >
        {CLASSIFICATIONS.map((c) => (
          <option key={c} value={c}>
            {t(`documents.classification.${c}`)}
          </option>
        ))}
      </select>
    </div>
  );
}
