export default {
  errors: {
    generic: 'Something went wrong. Try again.',
    unauthorized: 'The API token was rejected.',
    detail: 'Server message: {{message}}',
    codes: {
      validation_failed: 'Some input is not valid.',
      invalid_json: 'The request could not be read.',
      unauthorized: 'The API token is missing or wrong.',
      forbidden_host: 'The server refused this host name.',
      forbidden_origin:
        'The server refused this page origin. Open the app at http://localhost:5173.',
      not_found: 'Not found.',
      method_not_allowed: 'This action is not allowed here.',
      conflict: 'This action is not allowed in the current state.',
      budget_exceeded: 'The estimated budget would be exceeded by this run.',
      precondition_failed: 'A required step is missing.',
      payload_too_large: 'The file or request is too large.',
      unsupported_media_type: 'The request format is not supported.',
      confirmation_required: 'Confirmation is required before this action.',
      internal_error: 'The server had an internal error. Details are in the server log.',
      unavailable: 'The local server is not reachable.',
      invalid_response: 'The server sent a response the app could not read.',
      unknown: 'The server returned an unexpected error.',
    },
  },
};
