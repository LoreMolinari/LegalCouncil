export default {
  errors: {
    generic: 'Qualcosa non ha funzionato. Riprova.',
    unauthorized: 'Il token API è stato respinto.',
    detail: 'Messaggio del server: {{message}}',
    codes: {
      validation_failed: 'Alcuni dati non sono validi.',
      invalid_json: 'La richiesta non è stata letta.',
      unauthorized: 'Il token API manca o non è corretto.',
      forbidden_host: 'Il server ha rifiutato questo nome host.',
      forbidden_origin:
        "Il server ha rifiutato l'origine di questa pagina. Apri l'app su http://localhost:5173.",
      not_found: 'Non trovato.',
      method_not_allowed: 'Questa operazione non è consentita qui.',
      conflict: 'Questa operazione non è consentita nello stato attuale.',
      budget_exceeded: 'Questa esecuzione supererebbe il budget stimato.',
      precondition_failed: 'Manca un passaggio richiesto.',
      payload_too_large: 'Il file o la richiesta sono troppo grandi.',
      unsupported_media_type: 'Il formato della richiesta non è supportato.',
      confirmation_required: 'Serve una conferma prima di questa operazione.',
      internal_error: 'Il server ha avuto un errore interno. I dettagli sono nel log del server.',
      unavailable: 'Il server locale non è raggiungibile.',
      invalid_response: "Il server ha inviato una risposta che l'app non riesce a leggere.",
      unknown: 'Il server ha restituito un errore imprevisto.',
    },
  },
};
