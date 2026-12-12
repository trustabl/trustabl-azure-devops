# Trustabl

Runs [trustabl](https://github.com/trustabl/agent-reliability-analyzer) — the static
reliability/safety analyzer for AI agent repos (Claude Agent SDK, OpenAI Agents
SDK, Google ADK, MCP) — as an Azure Pipelines task.

## Capabilities

- Scans your sources for tools, agents, subagents, and MCP servers.
- Computes a **readiness** score and its inverse **risk** score.
- **Fails the build** on a risk-score or severity threshold (both optional).
- Publishes `trustabl.json` + `trustabl.sarif` as a **pipeline artifact**.
- Uploads a markdown **run summary** and prints a console report.
- Exposes **output variables** (readiness, risk, severity, findings count, exit code).
- Runs on Microsoft-hosted Linux, Windows, and macOS agents.

## Usage

```yaml
steps:
  - task: Trustabl@0
    inputs:
      severityThreshold: high      # fail on any high/critical finding (optional)
```

Zero-config (scans `$(Build.SourcesDirectory)`, fails only if trustabl itself
flags medium+):

```yaml
steps:
  - task: Trustabl@0
```

### Full example (annotated)

Every input shown with its default and purpose:

```yaml
steps:
  - task: Trustabl@0
    name: trustabl                        # ref name → read outputs as $(trustabl.<var>)
    inputs:
      target: $(Build.SourcesDirectory)   # path or GitHub URL to scan
      version: latest                     # default: newest release at run time; or an exact tag like v0.1.18 to pin
      detectors: ''                       # subset: claude_sdk,openai_sdk,google_adk — empty = all
      strict: false                       # --strict: fail on ANY finding, regardless of severity
      riskScoreThreshold: '0'             # fail when risk (100 - readiness) >= N (1-100); 0 = off
      severityThreshold: none             # fail at >= none | low | medium | high | critical
      publishArtifact: true               # upload trustabl.json + trustabl.sarif as an artifact
      artifactName: trustabl-scan-results # name of that artifact
      sarifFile: trustabl.sarif           # SARIF output path
      jsonFile: trustabl.json             # JSON ScanResult output path
      rulesRef: ''                        # pin an agent-reliability-rules git ref (empty = default)
      rulesRepo: ''                       # override agent-reliability-rules source repo (empty = default)
      githubToken: $(GITHUB_TOKEN)        # optional secret to dodge the GitHub API rate limit
```

### Consuming outputs

Give the step a `name`, then read `$(<name>.<var>)` in later steps:

```yaml
steps:
  - task: Trustabl@0
    name: trustabl
    inputs:
      riskScoreThreshold: "0"      # observe, don't gate
  - script: echo "readiness=$(trustabl.readinessScore) risk=$(trustabl.riskScore) findings=$(trustabl.findingsCount)"
```

## Inputs

| Name | Default | Description |
|---|---|---|
| `target` | `$(Build.SourcesDirectory)` | Path or GitHub URL to scan. |
| `version` | `latest` | trustabl release to run: `latest` (the newest release, resolved at run time) or an exact tag such as `v0.1.18` to pin. See [Engine version](#engine-version). |
| `detectors` | _(all)_ | Comma-separated subset: `claude_sdk,openai_sdk,google_adk`. |
| `strict` | `false` | Pass `--strict` (fail on any finding). |
| `riskScoreThreshold` | `0` | Fail when `risk >= N` (1-100). `0` disables. |
| `severityThreshold` | `none` | Fail when any finding `>= severity` (`none`/`low`/`medium`/`high`/`critical`). |
| `publishArtifact` | `true` | Upload `trustabl.json` + `trustabl.sarif` as a pipeline artifact. |
| `artifactName` | `trustabl-scan-results` | Artifact name. |
| `sarifFile` | `trustabl.sarif` | SARIF output path. |
| `jsonFile` | `trustabl.json` | JSON ScanResult output path. |
| `rulesRef` | _(default)_ | Pin an `agent-reliability-rules` git ref. |
| `rulesRepo` | _(default)_ | Override `agent-reliability-rules` source repo. |
| `githubToken` | _(none)_ | Optional bearer token to avoid the anonymous GitHub API rate limit on version resolution + download. Pass a secret, e.g. `$(GITHUB_TOKEN)`. |

## Engine version

By default (`version: latest`) the task runs the newest trustabl release,
resolved at run time, so your pipelines pick up new releases automatically. The
resolved version is printed in the task log (`Resolved latest trustabl release: ...`).
The newest release is found through the github.com `releases/latest` redirect,
which has no API rate limit and skips prereleases; if that fails the task falls
back to the GitHub API, and fails with a clear message if both fail. The download
is always checked against that release's `checksums.txt` sha256 before it runs.

- Follow the newest release: leave `version` unset (or set `version: latest`).
- Pin a specific release: set `version: v0.1.18` (an exact tag).

Classic (designer) pipelines store each input's value when the task is added, so
a task added before 0.4.0 keeps the value it was added with (for example
`v0.1.18`) until you change the field.

## Output variables

| Variable | Description |
|---|---|
| `readinessScore` | Integer percent [0,100], higher = better. |
| `riskScore` | `100 - readiness`. Integer [0,100], higher = worse. |
| `maxSeverity` | Highest severity among findings, or `none`. |
| `findingsCount` | Total finding count. |
| `exitCode` | trustabl native exit code (0 / 1 / 2). |

---

© Trustabl. Licensed for use only — see the License tab. Not open source.
