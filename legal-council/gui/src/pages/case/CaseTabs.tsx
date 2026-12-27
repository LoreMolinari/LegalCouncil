import { useRef, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { BarChart3, FileEdit, FileText, GitCompare, Play, Scale, Terminal } from 'lucide-react';

export type TabKey =
  'documents' | 'dossier' | 'simulation' | 'results' | 'comparison' | 'insights' | 'courtroom';
export const TABS: Array<{ key: TabKey; icon: typeof FileText }> = [
  { key: 'documents', icon: FileText },
  { key: 'dossier', icon: FileEdit },
  { key: 'simulation', icon: Play },
  { key: 'results', icon: BarChart3 },
  { key: 'comparison', icon: GitCompare },
  { key: 'insights', icon: Scale },
  { key: 'courtroom', icon: Terminal },
];

/** The case's tab strip with arrow, Home and End keys. Focus follows the selected tab. */
export default function CaseTabs({
  activeTab,
  onSelect,
}: {
  activeTab: TabKey;
  onSelect: (key: TabKey) => void;
}) {
  const { t } = useTranslation();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const onTabKey = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number | null = null;
    if (e.key === 'ArrowRight') next = (index + 1) % TABS.length;
    if (e.key === 'ArrowLeft') next = (index - 1 + TABS.length) % TABS.length;
    if (e.key === 'Home') next = 0;
    if (e.key === 'End') next = TABS.length - 1;
    if (next === null) return;
    e.preventDefault();
    onSelect(TABS[next].key);
    tabRefs.current[next]?.focus();
  };

  return (
    <div className="border-b border-dark-border">
      <div
        role="tablist"
        aria-label={t('caseDetail.tabsLabel')}
        className="flex gap-1 -mb-px overflow-x-auto scrollbar-thin"
      >
        {TABS.map((tab, index) => {
          const selected = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              ref={(el) => {
                tabRefs.current[index] = el;
              }}
              id={`tab-${tab.key}`}
              role="tab"
              type="button"
              aria-selected={selected}
              aria-controls={`panel-${tab.key}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => onSelect(tab.key)}
              onKeyDown={(e) => onTabKey(e, index)}
              className={`tab-button whitespace-nowrap px-4 py-2.5 text-sm font-medium ${
                selected ? 'tab-button-active' : 'tab-button-inactive'
              }`}
            >
              <tab.icon className="w-4 h-4 inline mr-1.5 -mt-0.5" aria-hidden="true" />
              {t(`caseDetail.tabs.${tab.key}`)}
            </button>
          );
        })}
      </div>
    </div>
  );
}
