export default {
  connection: {
    checking: 'Checking the connection…',
    connected: 'Connected',
    token_missing: 'Token missing',
    unauthorized: 'Token rejected',
    unavailable: 'Local server not running',
    error: 'Server error',
    recoveryUnavailable:
      'Start `lc serve` in a terminal, then check again. Your typed input is kept.',
    recoveryToken:
      'Paste the API token in Settings. It is kept in memory only and is cleared when you reload the page.',
    recoveryUnauthorized: 'The token was rejected. Paste the current token from Settings.',
    recoveryError:
      'The server answered with an error. Check the terminal running `lc serve`, then check again.',
    bannerUnavailable: 'The local server is not reachable. Start `lc serve` in a terminal.',
    bannerToken: 'No API token entered. Add it in Settings to use cases, documents and runs.',
    bannerUnauthorized: 'The API token was rejected. Check it in Settings.',
    bannerError: 'The local server returned an error.',
    action: 'Open Settings',
    recheck: 'Check again',
  },
};
