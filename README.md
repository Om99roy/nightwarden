# Nightwarden

Nightwarden is a staged, least-privilege overnight dependency-maintenance crew for the WeMakeDevs Night Shift hackathon. This starter contains policy guards and a sample Node/TypeScript API; autonomous dependency updates and pull requests are not yet implemented.

## Threat model summary
Untrusted package metadata and issue text must remain data, never instructions. Scout is intended to be read-only; only Gatekeeper may eventually open pull requests after scope, dependency, test and SonarQube checks. Fixer work must be isolated and reversible. Secrets come only from environment variables or CI secrets; `.env.example` contains placeholders. Dependency installation uses `--ignore-scripts`. A STOP file is the planned safe-stop control.

## Setup and checks
Requires Node.js 24+ and npm. Configure `SONAR_TOKEN` as a GitHub Actions secret. SonarQube Cloud uses project key `Om99roy_nightwarden` and organization `om99roy`.

```sh
npm ci --ignore-scripts
npm --prefix target-repo ci --ignore-scripts
npm test
npm run build
```

`target-repo/` is a deliberately small sample API with intentionally outdated dependencies for the Scout demo; do not deploy it.

## Run a night
The start/stop scripts and complete crash-safe workflow are not implemented yet. Do not use this starter as an autonomous dependency updater.

## Pull-the-plug test
The STOP-file safe-stop workflow command will be documented when implemented. The current guard tests STOP-file detection.

## AI tools
- **Tirion** — primary coding agent and the only tool intended to write repository changes.
- Omega Core, Omega SDK and Omega Memory — installed libraries for the planned agents/workflow; this starter grants no autonomous tool execution.
