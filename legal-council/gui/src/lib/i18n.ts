import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import it from './i18n/it'; // directory index.ts re-exports all namespaces
import en from './i18n/en';

i18n.use(initReactI18next).init({
  resources: {
    it: { translation: it },
    en: { translation: en },
  },
  lng: 'it',
  fallbackLng: 'en',
  interpolation: {
    escapeValue: false,
  },
});

export default i18n;
