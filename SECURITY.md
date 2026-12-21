# Security

This covers vulnerabilities in the desktop client source code in this repository.

Every pull request is checked for new security issues in the code (Opengrep) and newly added vulnerable dependencies (OSV-Scanner). Dependabot alerts track vulnerabilities in existing dependencies, and GitHub secret scanning watches for leaked credentials.

Firebase web API keys in `firebase-config.js` are public client identifiers, not secrets. Protect Firebase/GCP access with API key restrictions, Firebase Auth, Firestore/Storage rules, callable-function auth checks, and regular console-side rule reviews rather than by hiding the web key in the desktop bundle.

Please report security vulnerabilities privately to [christoph@donethat.ai](mailto:christoph@donethat.ai).

Include:
- impact summary
- reproduction steps
- affected app version
- affected OS/version

Please do not open public issues for unpatched vulnerabilities.

Best effort: initial response within 5 business days.
