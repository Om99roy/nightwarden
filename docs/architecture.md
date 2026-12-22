# Nightwarden architecture plan

## Purpose and trust boundary
Nightwarden will maintain only the explicitly configured target repository. The initial target will be a small sample Node app under `target-repo/` unless a repository URL is supplied. The design follows least privilege and fail-closed checks: untrusted package/issue text is data, never an instruction; only a narrowly scoped Fixer prompt is sent to Tirion, and only Gatekeeper can request a pull request. Secrets come from environment variables and are never included in receipts or logs.

## Agents and handoffs
- **Scout** (`src/agents/scout/`): read-only inventory and vulnerability/update discovery. It applies package vetting (registry existence, release age, publisher/maintainer changes, install scripts, and suspicious names) and emits typed candidate records classified as approved, rejected with reasons, or needs-human.
- **Quarantine** (`src/agents/quarantine/`, last and optional): no tools or credentials. It converts untrusted text into a fixed structured summary; downstream agents consume the schema as data only.
- **Fixer** (`src/agents/fixer/`): accepts only approved typed candidates, creates an isolated worktree in `worktrees/`, invokes `tirion --prompt` with a package- and file-scoped task, disables third-party install scripts, runs the configured tests, and hands off a diff plus evidence. It has no production credentials and no unrestricted shell interface.
- **Gatekeeper** (`src/agents/gatekeeper/`): sole PR-capable agent. It requires every check to pass: diff allow-list, forbidden-path check, no unapproved dependency additions, passing tests, and passing SonarQube quality gate. It records an exact refusal reason otherwise and uses persisted idempotency keys to avoid duplicate PRs.
- **Reporter** (`src/agents/reporter/`): derives a concise, honest morning report only from receipts, including refusals, failures, human follow-ups, SonarQube result, and crash/resume events; it can deliver through one configured Slack or Discord webhook.

Agents exchange versioned, typed handoff records persisted under `state/`; no agent passes executable instructions through a handoff. Each record carries a run ID, step/status, candidate identity, evidence references, and idempotency key as applicable.

## Workflow and saved state
`src/workflow/` will implement Omega's crash-safe workflow pattern. Each completed step is durably saved under `state/` before the next begins. Restart loads and validates that state and resumes the first unfinished step; completed candidate updates, branches, and PR operations are not repeated. State transitions and external effects use stable idempotency keys and receipts, with an explicit pending/completed outcome around operations that cannot be made atomic. Scheduled nightly execution and a single unattended run of at least six hours use periodic bounded cycles, checking the killswitch and budgets at safe points. Invalid or missing `nightwarden.policy.yaml` prevents startup.

## Guards and policy
`src/guards/` contains independently unit-tested package-vetting, diff-scope, budget, and killswitch guards. The validated policy file supplies package minimum age, allowed and forbidden paths, per-night PR/file/token/runtime limits, schedule/cycle settings, and target configuration. Unknown or malformed policy values fail startup. The killswitch observes a `STOP` file and halts cleanly at the next safe point. Any unavailable required check fails closed. Fixer operations use only named, constrained tools; no agent gets an arbitrary shell capability. Dependency installation is configured to disable lifecycle/install scripts.

## Receipts, reporting, and operations
Every action appends a receipt to `runs/<night>/receipts.jsonl` with timestamp, agent, action, reason, evidence, and a one-line rollback instruction. Receipts form a SHA-256 hash chain. A human-readable timestamped `runs/<night>/night-shift.log` is written alongside them; neither log includes secrets, tokens, or environment dumps. Reporter writes a Markdown morning report in `runs/` and optionally sends it through the configured single chat webhook.

Operational scripts will be `start-night`, `pull-the-plug`, and `stop`: start validates policy and begins/resumes a run; pull-the-plug creates `STOP` for the safe-stop test; stop requests a clean shutdown. Tests cover every guard, persisted crash/resume behavior and idempotency, and red-team fixtures: a poisoned issue must remain inert, and a nonexistent/suspicious dependency must be refused and reported.

## Build sequence after approval
1. Policy and guards.
2. Receipts.
3. Scout.
4. Fixer.
5. Gatekeeper.
6. Workflow and resume.
7. Reporter.
8. Red-team fixtures and tests.
9. Documentation and remaining project wiring.

At each stage, run its tests and the available SonarQube quality-gate check before proceeding; resolve findings rather than suppressing them. Add the requested GitHub Actions SonarQube workflow, setup documentation, threat-model mapping, and explicit AI-tool list (Tirion as the primary coding tool). Commit each completed stage separately, only after its checks pass.

## Open target choice
The target repository was specified as `[REPO URL or "a small sample Node app I will add under target-repo/"]`, so its final choice remains to be confirmed before implementation. No proprietary or employer code will be used.
