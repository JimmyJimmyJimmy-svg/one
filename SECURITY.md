# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately:

- GitHub: use "Report a vulnerability" on this repository's Security tab (private vulnerability reporting).
- Email: v@metatron.to (encrypt if you can; we reply within 3 business days).

Include what you found, how to reproduce it, the version or commit, and the impact you expect. We confirm receipt,
agree a fix and disclosure date with you (normally within 90 days), and credit you in the release notes unless you
prefer otherwise. Please do not access other people's data, degrade service for others, or test against the hosted
version beyond your own account.

## Supported versions

Security fixes go to the latest release and the main branch. Self-hosters should upgrade promptly
([selfhost/README.md](selfhost/README.md) covers upgrades and rollback).

## Scope

In scope: the app (`apps/`, `packages/`), the self-host scripts (`selfhost/`), the agent team rules and tools
(`swarm/`) and the harness (`harness/`; its own security model is in [harness/SECURITY.md](harness/SECURITY.md)).
Out of scope: third-party services you connect (their own policies apply) and findings that need a compromised
server or administrator account.

## Built-in protections worth knowing

Tenant isolation is enforced in the data layer and tested (`npx pnpm test:isolation`); stored integration credentials
are encrypted; the agent harness never gives an agent the model API key (a local key proxy holds it). Details:
[docs/developer/ARCHITECTURE.md](docs/developer/ARCHITECTURE.md).
