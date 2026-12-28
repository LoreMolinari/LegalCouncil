export default {
  settings: {
    title: 'Settings',
    connection: {
      title: 'API token',
      label: 'Local API token',
      hint: 'Open the link printed by the current Legal Council server to connect automatically. Do not paste the persistent API token into the browser.',
      placeholder: 'Paste the token…',
      save: 'Use this token',
      forget: 'Forget token',
      saved: 'Token set for this session.',
      notAToken:
        'This is not a token. Reopen the link printed by the current Legal Council server.',
      forgotten: 'Token removed from this session.',
      server: 'Server address',
      status: 'Connection status',
    },
    language: 'Language',
    serverSettings: {
      title: 'Engine settings',
      lead: 'Stored by the local server. Changes apply to new runs.',
      costCapMultiplier: 'Estimated cost cap multiplier',
      globalBudget: 'Estimated budget, global (USD)',
      globalBudgetHint:
        'Upper limit for the estimated cost caps of running simulations combined. Between 0 and 10,000.',
      costCapMultiplierHint: 'Multiplies the estimated cost to set the suggested cap.',
      defaultProvider: 'Default AI provider',
      defaultModel: 'Default model',
      defaultModelHint:
        'Required to launch runs except with mock. With LiteLLM, use the model name configured on the proxy.',
      litellmBaseUrl: 'LiteLLM proxy URL',
      litellmBaseUrlHint:
        'For example http://127.0.0.1:4000. Use 127.0.0.1 rather than localhost: localhost can reach another program listening on ::1. A proxy cannot guarantee where the underlying model runs.',
      litellmLocalhostWarning:
        'The LiteLLM proxy URL uses localhost, which can reach another program listening on the same port of the other loopback address (127.0.0.1 or ::1). That program would receive the case data and the proxy key. Use {{suggestion}} instead.',
      engineSavedOnChange:
        'Provider, model and proxy URL are saved as soon as you change them. Runs launched afterwards use them.',
      engineSaving: 'Saving…',
      engineFromEnvironment:
        'Controlled by the server environment. Change or remove the environment variable to edit this setting.',
      save: 'Save engine settings',
      saved: 'Engine settings saved.',
      unavailable: 'Connect to the local server to change these settings.',
    },
    providers: {
      title: 'AI providers',
      lead: 'Keys are stored in the OS keychain of the machine running the server. They are never shown again after saving. You can also use `lc keys set <provider>` in a terminal.',
      keyLabel: 'API key',
      keyLabelOptional: 'Proxy key (optional: only if the proxy has a master key)',
      keyPlaceholder: 'Paste the key',
      replacePlaceholder: 'Paste a new key to replace the stored one',
      saveKey: 'Save key',
      removeKey: 'Remove key',
      removeTitle: 'Remove the {{provider}} key?',
      removeBody:
        'The key is deleted from the OS keychain. Runs that use {{provider}} cannot start until you add a key again.',
      keySaved: '{{provider}} key saved.',
      keyRemoved: '{{provider}} key removed.',
      fromEnvironment:
        'This key comes from an environment variable of the server process. Change it there.',
      otherLead: 'Other providers (not used for runs):',
      keyConfigured: 'Key configured',
      keyMissing: 'No key',
      source: 'Key source: {{source}}',
      none: 'No providers reported by the server.',
    },
    sources: {
      environment: 'environment variable',
      stored: 'stored setting',
      default: 'default',
      keychain: 'OS keychain',
    },
    legacy: {
      title: 'Browser data from earlier versions',
      lead: 'Earlier versions kept demo cases and dossier text in this browser. The server does not read them. Reset removes only those Legal Council browser entries; server data is not affected.',
      reset: 'Reset browser data',
      resetTitle: 'Reset Legal Council browser data?',
      resetBody:
        'The following browser entries will be removed. Server data (cases, documents, dossiers, runs, settings and provider keys in the keychain) is not affected.',
      resetNothing: 'No Legal Council browser entries were found.',
      resetConfirm: 'Remove browser data',
      resetDone: 'Browser data removed.',
      resetFailed: 'Browser data could not be removed.',
    },
    about: {
      title: 'About',
      version: 'Version',
      api: 'API version',
    },
  },
};
