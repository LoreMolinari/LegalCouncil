export default {
  settings: {
    title: 'Impostazioni',
    connection: {
      title: 'Token API',
      label: "Token dell'API locale",
      hint: 'Apri il link mostrato dal server di Legal Council per connetterti. Non incollare nel browser il token API permanente.',
      placeholder: 'Incolla il token…',
      save: 'Usa questo token',
      forget: 'Dimentica token',
      saved: 'Token impostato per questa sessione.',
      notAToken: 'Non è un token. Riapri il link mostrato dal server di Legal Council.',
      forgotten: 'Token rimosso da questa sessione.',
      server: 'Indirizzo del server',
      status: 'Stato della connessione',
    },
    language: 'Lingua',
    serverSettings: {
      title: 'Impostazioni del motore',
      lead: 'Salvate dal server locale. Le modifiche valgono per le nuove esecuzioni.',
      costCapMultiplier: 'Moltiplicatore del tetto di costo stimato',
      globalBudget: 'Budget massimo globale stimato (USD)',
      globalBudgetHint:
        'Limite massimo per la somma dei tetti di costo stimati delle simulazioni in corso. Tra 0 e 10.000.',
      costCapMultiplierHint: 'Moltiplica il costo stimato per ottenere il tetto suggerito.',
      defaultProvider: 'Provider IA predefinito',
      defaultModel: 'Modello predefinito',
      defaultModelHint:
        'Obbligatorio per avviare le esecuzioni, tranne con mock. Con LiteLLM, usa il nome del modello configurato sul proxy.',
      litellmBaseUrl: 'URL del proxy LiteLLM',
      litellmBaseUrlHint:
        'Ad esempio http://127.0.0.1:4000. Usa 127.0.0.1 invece di localhost: localhost può raggiungere un altro programma in ascolto su ::1. Un proxy non può garantire dove viene eseguito il modello.',
      litellmLocalhostWarning:
        "L'URL del proxy LiteLLM usa localhost, che può raggiungere un altro programma in ascolto sulla stessa porta dell'altro indirizzo di loopback (127.0.0.1 o ::1). Quel programma riceverebbe i dati del caso e la chiave del proxy. Usa invece {{suggestion}}.",
      engineSavedOnChange:
        'Provider, modello e URL del proxy vengono salvati appena li modifichi. Le esecuzioni avviate dopo li usano.',
      engineSaving: 'Salvataggio…',
      engineFromEnvironment:
        "Gestito dall'ambiente del server. Modifica o rimuovi la variabile d'ambiente per cambiare questa impostazione.",
      save: 'Salva impostazioni del motore',
      saved: 'Impostazioni del motore salvate.',
      unavailable: 'Collegati al server locale per modificare queste impostazioni.',
    },
    providers: {
      title: 'Provider IA',
      lead: 'Le chiavi vengono salvate nel portachiavi del sistema della macchina su cui gira il server. Dopo il salvataggio non vengono più mostrate. Puoi anche usare `lc keys set <provider>` da terminale.',
      keyLabel: 'Chiave API',
      keyLabelOptional: 'Chiave del proxy (facoltativa: solo se il proxy ha una master key)',
      keyPlaceholder: 'Incolla la chiave',
      replacePlaceholder: 'Incolla una nuova chiave per sostituire quella salvata',
      saveKey: 'Salva chiave',
      removeKey: 'Rimuovi chiave',
      removeTitle: 'Rimuovere la chiave {{provider}}?',
      removeBody:
        'La chiave viene eliminata dal portachiavi del sistema. Le esecuzioni che usano {{provider}} non possono partire finché non aggiungi una nuova chiave.',
      keySaved: 'Chiave {{provider}} salvata.',
      keyRemoved: 'Chiave {{provider}} rimossa.',
      fromEnvironment:
        "Questa chiave proviene da una variabile d'ambiente del processo server. Modificala lì.",
      otherLead: 'Altri provider (non usati per le esecuzioni):',
      keyConfigured: 'Chiave configurata',
      keyMissing: 'Nessuna chiave',
      source: 'Fonte della chiave: {{source}}',
      none: 'Il server non riporta provider.',
    },
    sources: {
      environment: "variabile d'ambiente",
      stored: 'impostazione salvata',
      default: 'predefinito',
      keychain: 'portachiavi del sistema',
    },
    legacy: {
      title: 'Dati del browser delle versioni precedenti',
      lead: 'Le versioni precedenti conservavano in questo browser casi demo e testo dei fascicoli. Il server non li legge. Il ripristino rimuove solo queste voci di Legal Council; i dati sul server non sono toccati.',
      reset: 'Reimposta dati del browser',
      resetTitle: 'Reimpostare i dati del browser di Consiglio Legale?',
      resetBody:
        'Verranno rimosse le seguenti voci del browser. I dati sul server (pratiche, documenti, dossier, esecuzioni, impostazioni e chiavi dei provider nel portachiavi) non vengono toccati.',
      resetNothing: 'Non sono state trovate voci del browser di Consiglio Legale.',
      resetConfirm: 'Rimuovi dati del browser',
      resetDone: 'Dati del browser rimossi.',
      resetFailed: 'Non è stato possibile rimuovere i dati del browser.',
    },
    about: {
      title: 'Informazioni',
      version: 'Versione',
      api: "Versione dell'API",
    },
  },
};
