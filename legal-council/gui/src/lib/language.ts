import i18n from './i18n';
import { useStore, type Language } from './store';

/** Switches the UI language in the local store and document. */
export function changeLanguage(lang: Language): void {
  useStore.getState().setLanguage(lang);
  void i18n.changeLanguage(lang);
  document.documentElement.lang = lang;
}
