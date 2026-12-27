export default {
  caseDetail: {
    rename: {
      label: 'Nome della pratica',
      hint: "Mostrato nelle liste e nei titoli. Se vuoto, viene mostrato l'identificativo.",
      edit: 'Rinomina',
      save: 'Salva nome',
      clear: 'Rimuovi nome',
      saved: 'Nome della pratica salvato.',
    },
    delete: {
      button: 'Elimina pratica',
      title: 'Eliminare questa pratica?',
      body: 'Questo elimina in modo permanente la pratica e tutto ciò che è memorizzato per essa. Non si può annullare.',
      willRemove: 'Verrà eliminato quanto segue:',
      documents: 'Documenti caricati ({{count}}), comprese le loro copie su questo computer',
      dossier: 'Il testo del dossier',
      insights: "L'analisi generata, se presente",
      runs: 'Esecuzioni di simulazione ({{count}}), con le loro trascrizioni e i risultati',
      confirm: 'Elimina pratica',
      deleted: 'Pratica eliminata.',
      blockedRun:
        'È in corso una simulazione di questa pratica. Interrompila prima, poi elimina la pratica.',
    },
    notFound: 'Questa pratica non è stata trovata sul server locale.',
    backToCases: 'Torna alle pratiche',
    loadFailed: 'Non è stato possibile caricare la pratica.',
    tabsLabel: 'Sezioni della pratica',
    tabs: {
      documents: 'Documenti',
      dossier: 'Dossier',
      simulation: 'Simulazione',
      results: 'Risultati',
      comparison: 'Confronto',
      insights: 'Analisi',
      courtroom: 'Aula',
    },
  },
};
