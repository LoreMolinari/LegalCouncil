export default {
  dossier: {
    title: 'Dossier della pratica',
    facts: 'Fatti',
    issues: 'Questioni',
    timeline: 'Cronologia',
    factsRequired: 'Per finalizzare il dossier servono i fatti.',
    placeholderFacts: 'Descrivi i fatti della pratica…',
    placeholderIssues: 'Elenca le questioni giuridiche…',
    placeholderTimeline: 'Date ed eventi in ordine…',
    edit: 'Modifica',
    save: 'Salva dossier',
    saving: 'Salvataggio…',
    cancel: 'Annulla',
    saved: 'Dossier salvato.',
    empty: 'Il dossier è vuoto. Scrivilo tu o crea una bozza dai documenti caricati.',
    finalize: 'Finalizza dossier',
    finalizing: 'Finalizzazione…',
    finalized: 'Finalizzato',
    finalizedNote: 'Il dossier è finalizzato e non modificabile. Riaprilo per modificarlo.',
    reopen: 'Riapri dossier',
    finalizedDone: 'Dossier finalizzato. Ora puoi stimare e creare esecuzioni.',
    reopened: 'Dossier riaperto per la modifica.',
    editingFirst: 'Salva o annulla le modifiche prima di creare una bozza o cambiare lo stato.',
    draft: {
      localTitle: 'Bozza locale (predefinita)',
      localHint:
        'Costruita dal testo dei documenti caricati su questo computer. Nulla lascia questa macchina.',
      localReplace: 'La bozza può sostituire il testo attuale del dossier.',
      localConfirmTitle: 'Sostituire il testo del dossier con una bozza locale?',
      localConfirmBody: 'La bozza locale può sostituire il testo che hai ora nel dossier.',
      local: 'Crea bozza locale',
      aiTitle: 'Bozza con IA',
      aiHint:
        'Usa il testo estratto dai documenti di questa pratica per scrivere la bozza. I file originali non vengono inviati.',
      aiProvider:
        'Destinazione: {{destination}}, modello {{model}}. Un proxy può inoltrare il testo a un altro provider.',
      aiProviderUnknown:
        'Destinazione non disponibile. Controlla le Impostazioni prima di procedere.',
      mockDestination: 'Mock locale (senza rete)',
      urlMissing: 'URL del proxy non configurato',
      modelMissing: 'non configurato',
      aiConsent:
        'Capisco che il testo estratto dai documenti di questa pratica potrebbe essere inviato alla destinazione indicata sopra per scrivere la bozza.',
      ai: 'Crea bozza con IA',
      running: 'Creazione della bozza…',
      done: 'Bozza creata. Rivedila prima di finalizzare.',
    },
    extractionFailed:
      'Non è stato possibile leggere un documento. Controlla tipo e contenuto, poi riprova.',
  },
};
