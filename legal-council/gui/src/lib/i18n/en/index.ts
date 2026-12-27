import app from './app';
import nav from './nav';
import disclaimer from './disclaimer';
import connection from './connection';
import errors from './errors';
import common from './common';
import dashboard from './dashboard';
import cases from './cases';
import caseDetail from './caseDetail';
import documents from './documents';
import dossier from './dossier';
import runs from './runs';
import results from './results';
import room from './room';
import comparison from './comparison';
import insights from './insights';
import settings from './settings';

export default {
  ...app,
  ...nav,
  ...disclaimer,
  ...connection,
  ...errors,
  ...common,
  ...dashboard,
  ...cases,
  ...caseDetail,
  ...documents,
  ...dossier,
  ...runs,
  ...results,
  ...room,
  ...comparison,
  ...insights,
  ...settings,
};
