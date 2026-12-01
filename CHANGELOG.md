# Changelog

All notable changes are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/) (see [docs/developer/RELEASE.md](docs/developer/RELEASE.md)).

## [Unreleased]

## [0.1.0] - first public release

### Added
- The One app: workspace shell, core services (auth, workspaces, roles and permissions, audit log, notifications,
  events, jobs, files, search, settings, AI gate, integrations registry) and the CRM, ERP, marketing, messaging and
  integrations modules, on one Postgres database.
- Self-hosting: one-command install, systemd units, HTTPS proxy examples, backups with a restore test, upgrade and
  rollback (`selfhost/`).
- The agent team that maintains One (`swarm/`): shared rules, role charters, review checklists, tools, theory.
- A server harness for agent teams (`harness/`), with support for several agent CLIs. It runs its own default team; running the One team under it is planned (see `docs/agents/HARNESS_SETUP.md`).
- Developer and agent documentation (`docs/`).
