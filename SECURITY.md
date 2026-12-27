# Security policy

## Supported versions

Only the latest version on `main` receives security fixes. The project is pre-1.0.

## Report a vulnerability

Do not open a public issue. Open the repository's **Security** tab and choose **Report a vulnerability**. Include:

- the version or commit, operating system and Node.js version;
- steps to reproduce, using the demo cases or invented data;
- what an attacker could do.

Never include real case documents, client data, API keys or your own database.

## Scope

Legal Council is a local, single-user application. These areas matter most:

- access to the local API from other origins, hosts or users (`legal-council/src/api/`);
- parsing of untrusted PDF and DOCX files (`legal-council/src/core/extractor/`);
- leaks of API keys or case text into logs, errors, exports or provider requests;
- spending beyond the approved cost cap.

What the app stores and sends is described in [privacy and local data](./legal-council/docs/privacy.md). Exposing the API beyond the local machine is not a supported setup.
