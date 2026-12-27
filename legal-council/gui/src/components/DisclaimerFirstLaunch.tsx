import { useTranslation } from 'react-i18next';
import { useStore } from '@/lib/store';
import { Dialog, DialogPanel, DialogTitle, Button } from '@headlessui/react';
import { Shield, AlertTriangle, Scale } from 'lucide-react';
import { useState } from 'react';

function DisclaimerKeyPoints() {
  const { t } = useTranslation();
  const points = [
    t('disclaimer.point1'),
    t('disclaimer.point2'),
    t('disclaimer.point3'),
    t('disclaimer.point4'),
  ];
  return (
    <div className="bg-dark-elevated/50 rounded-lg p-4 mb-6 border border-dark-border">
      <p className="text-xs font-semibold text-legal-300 mb-3 uppercase tracking-wide">
        {t('disclaimer.firstLaunch')}
      </p>
      <ul className="space-y-2.5">
        {points.map((item) => (
          <li key={item} className="flex items-start gap-2.5 text-xs text-gray-300">
            <span className="w-1.5 h-1.5 rounded-full bg-accent-primary mt-1.5 flex-shrink-0" />
            <span>{item}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function DisclaimerFirstLaunch() {
  const { t } = useTranslation();
  const markAcknowledged = useStore((s) => s.markDisclaimerAcknowledged);
  const [isOpen, setIsOpen] = useState(true);

  const handleAccept = () => {
    markAcknowledged();
    setIsOpen(false);
  };

  return (
    <Dialog
      open={isOpen}
      onClose={() => {}}
      className="fixed inset-0 z-[100] flex items-center justify-center p-4"
    >
      <div className="fixed inset-0 bg-black/80 backdrop-blur-sm" />
      <DialogPanel className="relative bg-dark-surface border border-dark-border rounded-xl shadow-2xl max-w-lg w-full p-6">
        <div className="flex items-center gap-3 mb-5">
          <div className="p-2.5 rounded-xl bg-accent-danger/10 border border-accent-danger/20">
            <Scale className="w-7 h-7 text-accent-danger" />
          </div>
          <DialogTitle className="text-xl font-bold text-gray-100">
            {t('disclaimer.dialogTitle')}
          </DialogTitle>
        </div>

        <div className="bg-legal-950/40 border border-legal-800/50 rounded-lg p-4 mb-5">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-5 h-5 mt-0.5 flex-shrink-0 text-accent-warning" />
            <div>
              <p className="text-sm font-medium text-legal-200 mb-1">{t('disclaimer.banner')}</p>
              <p className="text-xs text-gray-400 leading-relaxed">{t('disclaimer.dialogBody')}</p>
            </div>
          </div>
        </div>

        <DisclaimerKeyPoints />

        <div className="flex items-center justify-center">
          <Button onClick={handleAccept} className="legal-btn-primary gap-2 px-8 py-3 text-base">
            <Shield className="w-4 h-4" />
            {t('disclaimer.acknowledge')}
          </Button>
        </div>
      </DialogPanel>
    </Dialog>
  );
}
