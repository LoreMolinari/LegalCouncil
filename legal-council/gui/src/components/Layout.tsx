import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { NavLink } from 'react-router-dom';
import {
  Scale,
  LayoutDashboard,
  Briefcase,
  BarChart3,
  Settings as SettingsIcon,
  Menu,
  X,
  ChevronDown,
  type LucideIcon,
} from 'lucide-react';
import {
  Dialog,
  DialogPanel,
  DialogTitle,
  Menu as HeadlessMenu,
  MenuButton,
  MenuItem,
  MenuItems,
} from '@headlessui/react';
import { useStore } from '@/lib/store';
import { changeLanguage as switchLanguage } from '@/lib/language';
import { SimulatedNotice } from '@/components/ui';

interface LayoutProps {
  children: React.ReactNode;
}

type NavItem = { path: string; icon: LucideIcon; label: string };

/** Main content keeps the desktop sidebar's width so the gap closes when it collapses. */
function mainClass(sidebarOpen: boolean): string {
  return `min-h-screen flex flex-col transition-all duration-300 ${sidebarOpen ? 'lg:ml-64' : 'lg:ml-16'}`;
}

function expandedLinkClass({ isActive }: { isActive: boolean }): string {
  return `w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors ${
    isActive
      ? 'bg-accent-primary/10 text-accent-secondary'
      : 'text-gray-300 hover:text-white hover:bg-dark-elevated'
  }`;
}

function collapsedLinkClass({ isActive }: { isActive: boolean }): string {
  return `p-2.5 rounded-lg transition-colors ${
    isActive
      ? 'bg-accent-primary/10 text-accent-secondary'
      : 'text-gray-400 hover:text-white hover:bg-dark-elevated'
  }`;
}

function useNavItems(): NavItem[] {
  const { t } = useTranslation();
  return [
    { path: '/', icon: LayoutDashboard, label: t('nav.dashboard') },
    { path: '/cases', icon: Briefcase, label: t('nav.cases') },
    { path: '/insights', icon: BarChart3, label: t('nav.insights') },
    { path: '/settings', icon: SettingsIcon, label: t('nav.settings') },
  ];
}

function Brand({ labelClassName }: { labelClassName: string }) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-2">
      <Scale className="w-6 h-6 text-accent-primary" />
      <span className={labelClassName}>{t('app.title')}</span>
    </div>
  );
}

const SIDEBAR_BRAND = 'font-serif text-lg font-bold text-gray-100';

function ExpandedNav(props: {
  items: NavItem[];
  className: string;
  iconClassName: string;
  onNavigate?: () => void;
}) {
  return (
    <nav className={props.className}>
      {props.items.map((item) => (
        <NavLink
          key={item.path}
          to={item.path}
          onClick={props.onNavigate}
          className={expandedLinkClass}
        >
          <item.icon className={props.iconClassName} />
          {item.label}
        </NavLink>
      ))}
    </nav>
  );
}

function CollapsedNav({ items }: { items: NavItem[] }) {
  return (
    <nav className="flex flex-col items-center gap-2 px-2 py-4 space-y-1">
      {items.map((item) => (
        <NavLink
          key={item.path}
          to={item.path}
          aria-label={item.label}
          className={collapsedLinkClass}
          title={item.label}
        >
          <item.icon className="w-5 h-5" />
        </NavLink>
      ))}
    </nav>
  );
}

function LanguageOption({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <MenuItem>
      <button
        type="button"
        onClick={onClick}
        className="w-full text-left px-3 py-2 text-sm text-gray-300 hover:bg-dark-border transition-colors"
      >
        {label}
      </button>
    </MenuItem>
  );
}

function LanguageMenu({ onPick }: { onPick: (lang: 'it' | 'en') => void }) {
  const { t } = useTranslation();
  const language = useStore((s) => s.language);
  return (
    <div className="p-4 border-t border-dark-border">
      <HeadlessMenu as="div" className="relative">
        <MenuButton className="w-full flex items-center justify-between px-3 py-2 rounded-md text-sm text-gray-300 hover:bg-dark-elevated transition-colors">
          <span>{language === 'it' ? t('common.language.it') : t('common.language.en')}</span>
          <ChevronDown className="w-4 h-4" />
        </MenuButton>
        <MenuItems
          anchor="bottom start"
          className="w-40 bg-dark-elevated border border-dark-border rounded-lg shadow-lg py-1 z-50"
        >
          <LanguageOption label={t('common.language.it')} onClick={() => onPick('it')} />
          <LanguageOption label={t('common.language.en')} onClick={() => onPick('en')} />
        </MenuItems>
      </HeadlessMenu>
    </div>
  );
}

interface MobileSidebarProps {
  open: boolean;
  onClose: () => void;
  items: NavItem[];
  onPickLanguage: (lang: 'it' | 'en') => void;
}

function MobileSidebar({ open, onClose, items, onPickLanguage }: MobileSidebarProps) {
  const { t } = useTranslation();
  return (
    <Dialog open={open} onClose={onClose} className="fixed inset-0 z-50 lg:hidden">
      <div className="fixed inset-0 bg-black/60" aria-hidden="true" />
      <DialogPanel className="fixed inset-y-0 left-0 w-72 bg-dark-surface border-r border-dark-border">
        <DialogTitle className="sr-only">{t('app.title')}</DialogTitle>
        <div className="flex items-center justify-between p-4">
          <Brand labelClassName={SIDEBAR_BRAND} />
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md text-gray-400 hover:text-gray-200"
            aria-label={t('common.closeMenu')}
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        <ExpandedNav
          items={items}
          className="px-3 py-4 space-y-1"
          iconClassName="w-5 h-5"
          onNavigate={onClose}
        />
        <LanguageMenu onPick={onPickLanguage} />
      </DialogPanel>
    </Dialog>
  );
}

function DesktopSidebar(props: { items: NavItem[]; onPickLanguage: (lang: 'it' | 'en') => void }) {
  const { t } = useTranslation();
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const toggleSidebar = useStore((s) => s.toggleSidebar);
  return (
    <aside
      className={`hidden lg:flex flex-col fixed inset-y-0 left-0 bg-dark-surface border-r border-dark-border transition-all duration-300 ${
        sidebarOpen ? 'w-64' : 'w-16'
      }`}
    >
      <div className="flex items-center justify-between p-4 border-b border-dark-border">
        {sidebarOpen && <Brand labelClassName={SIDEBAR_BRAND} />}
        <button
          type="button"
          onClick={toggleSidebar}
          className="p-1 rounded-md text-gray-400 hover:text-gray-200 ml-auto"
          aria-label={t('common.toggleSidebar')}
          aria-expanded={sidebarOpen}
        >
          {sidebarOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
        </button>
      </div>
      {sidebarOpen ? (
        <ExpandedNav
          items={props.items}
          className="px-3 py-4 space-y-1 flex-1"
          iconClassName="w-5 h-5 flex-shrink-0"
        />
      ) : (
        <CollapsedNav items={props.items} />
      )}
      {sidebarOpen && <LanguageMenu onPick={props.onPickLanguage} />}
    </aside>
  );
}

function MobileHeader({ onOpenMenu }: { onOpenMenu: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="lg:hidden flex items-center justify-between p-4 bg-dark-surface border-b border-dark-border">
      <button
        type="button"
        onClick={onOpenMenu}
        className="p-1 rounded-md text-gray-400 hover:text-white"
        aria-label={t('common.openMenu')}
      >
        <Menu className="w-5 h-5" />
      </button>
      <Brand labelClassName="font-serif font-bold" />
      <div className="w-6" /> {/* spacer */}
    </div>
  );
}

function LayoutFooter() {
  const { t } = useTranslation();
  const appVersion = useStore((s) => s.appVersion);
  return (
    <footer className="mt-auto border-t border-dark-border px-6 py-5 text-center text-xs text-gray-500 lg:px-12">
      <div className="inline-flex flex-wrap items-center justify-center gap-x-2 gap-y-1">
        <SimulatedNotice className="border-0 bg-transparent p-0" />
        <span aria-hidden="true">·</span>
        <span>
          {t('app.title')} {appVersion ? `v${appVersion}` : t('app.version')}
        </span>
        <span aria-hidden="true">·</span>
        <span>
          Design system:{' '}
          <a
            href="https://designmd.ai/chef/thoughtstream"
            target="_blank"
            rel="noreferrer"
            className="text-gray-300 underline underline-offset-4 hover:text-gray-100"
          >
            Thoughtstream on Designmd
          </a>
        </span>
      </div>
    </footer>
  );
}

export default function Layout({ children }: LayoutProps) {
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const [mobileOpen, setMobileOpen] = useState(false);
  const navItems = useNavItems();

  const changeLanguage = (lang: 'it' | 'en') => {
    void switchLanguage(lang);
    setMobileOpen(false);
  };

  return (
    <>
      <MobileSidebar
        open={mobileOpen}
        onClose={() => setMobileOpen(false)}
        items={navItems}
        onPickLanguage={changeLanguage}
      />
      <DesktopSidebar items={navItems} onPickLanguage={changeLanguage} />
      <main className={mainClass(sidebarOpen)}>
        <MobileHeader onOpenMenu={() => setMobileOpen(true)} />
        <div className="flex-1 p-6 lg:p-12">{children}</div>
        <LayoutFooter />
      </main>
    </>
  );
}
