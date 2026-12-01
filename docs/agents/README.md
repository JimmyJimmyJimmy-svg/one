# Running the One agent team

One ships with the team of AI agents that builds and maintains it. You can run that team on your own fork. These
pages explain how. They assume you can already run One locally (`docs/developer/LOCAL_DEV.md`).

Read them in this order:

| Page | What it answers |
|---|---|
| [HOW_THE_SWARM_WORKS.md](HOW_THE_SWARM_WORKS.md) | Who the roles are, who owns which files, how work moves, why the rules exist |
| [CHARTERS.md](CHARTERS.md) | Every role in one line, with a link to its charter |
| [COORDINATION.md](COORDINATION.md) | Handoff files: layout, schema, lifecycle, pruning, a worked example |
| [GATES.md](GATES.md) | Every check a change passes, and which ones block a merge |
| [RUN_A_CHANGE.md](RUN_A_CHANGE.md) | One small change end to end, with every command and file |
| [HARNESS_SETUP.md](HARNESS_SETUP.md) | How to run the roles: with an agent CLI in your checkout (the supported mode), and why the included harness does not run this team yet |

The team's own files live in [`swarm/`](../../swarm/): shared rules (`swarm/CLAUDE.md`), the handbook, the role
charters, the tools, and the theory the rules cite. These pages explain them; they do not replace them. Where a page
here and a file in `swarm/` disagree, the file in `swarm/` wins, and the page is a bug.

Terms such as *binder*, *write set*, *wave* and *anti-binder* are defined in
[`swarm/theory/GLOSSARY.md`](../../swarm/theory/GLOSSARY.md). Rule ids in brackets, such as [F-CT-12] or [SA-2b], are
defined in [`swarm/theory/FORMULAS.md`](../../swarm/theory/FORMULAS.md).
