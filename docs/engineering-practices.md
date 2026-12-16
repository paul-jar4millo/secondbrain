# Engineering practices

How this project is built. Each practice says what it is, where the industry
uses it, how it applies here, and what is deliberately skipped because it is
ceremony for a team, not value for a solo project. Repository rules
(branches, commits, pull requests) are in [`AGENTS.md`](../AGENTS.md); this
document explains the practices behind them.

## The workflow at a glance

```mermaid
flowchart LR
  R["Roadmap<br/>outcome per version"] --> M["Milestone<br/>exit criteria"]
  M --> I["Issue<br/>ready to start"]
  I --> S{"Design<br/>needed?"}
  S -- "new contract,<br/>data model, or risk" --> D["Short spec<br/>+ ADR if expensive<br/>to reverse"]
  S -- no --> B
  D --> B["Branch<br/>tests first"]
  B --> P["Pull request<br/>self-review + /code-review"]
  P --> C["CI<br/>typecheck, lint, tests,<br/>image, commit checks"]
  C --> G["Squash merge<br/>to main"]
  G --> T["Release tag<br/>image on GHCR"]
  T --> O["Deploy to the server<br/>watch /status"]
  O --> F["Measure<br/>adoption, SLOs"]
  F --> R
```

## 1. Planning

| Practice | What it is | Here | Skip |
| --- | --- | --- | --- |
| Outcome-based roadmap | Versions named by what users can do, not by components; Now / Next / Later confidence. | [`roadmap.md`](roadmap.md). | Gantt charts and fixed dates for "Later". |
| Milestones and issues | One GitHub milestone per version; one issue per pull request. | Issues carry the Definition of Ready. | Epics in a separate tool. |
| Definition of Ready | An issue can start when it has: the outcome, acceptance criteria, the files or contracts touched, and how it will be tested. | Template in `.github/ISSUE_TEMPLATE`. | Refinement meetings. |
| Definition of Done | Merged, CI green, documented where behavior changed, deployed, and visible on `/status` if it can fail. | Checked in the pull request template. | Sign-offs by roles that do not exist. |
| WIP limit | Limit work started but not finished. | One issue in progress, two open pull requests at most. | Velocity and story points. |
| Prioritization | MoSCoW to scope a version; RICE only when comparing many candidates. | MoSCoW table per version. | Scoring every small task. |

## 2. Design

| Practice | What it is | Here |
| --- | --- | --- |
| Spec or design doc | One or two pages before code: problem, goals, non-goals, contract, alternatives, test plan (the Google design doc or RFC style). | One per epic that adds a contract or a table. Skill: `spec-driven-development`. |
| ADR | A record of one decision that is expensive to reverse, written just in time: when the decision is near, before the code. | [`docs/adr/`](adr/README.md). Skill: `documentation-and-adrs`. |
| Decision habit | Before deciding: name the need and its evidence; classify it as a one-way door (expensive to reverse) or a two-way door (cheap); compare 2–4 options including "do nothing"; decide at the last responsible moment; record it (ADR for one-way, pull request description for two-way); write the signal that would prove it wrong. | Every ADR's "Revisit if" line is that signal. Skill: `decision-auditor`. |
| Vertical slicing | Split a version into releases that each work end to end and get used, in the order of what depends on what (a walking skeleton first). | The v0.1 slices in the [roadmap](roadmap.md). |
| C4 diagrams | Architecture at context, container, deployment, and dynamic levels. | [`docs/architecture/`](architecture/README.md). Skill: `c4-architecture`. |
| Spike | Time-boxed experiment to remove an unknown; output is knowledge, not production code. | Four hours maximum; ends in an ADR or a note in the issue. |
| Threat modeling | Systematic review of what can go wrong: STRIDE per data flow, plus the OWASP Top 10 for Agentic Applications for agent risks. | [`threat-model.md`](threat-model.md); full run in v0.2. Skill: `threat-model-analyst`. |

## 3. Code and review

| Practice | Here |
| --- | --- |
| Trunk-based development | Short-lived branches from `main`, merged within days. Lesson from the 8-PR stack: stacks rot; never stack more than two. |
| Conventional Commits | Enforced by the hook and CI; they drive the changelog and the next version number. |
| Small pull requests | Aim for under 400 changed lines excluding lockfiles and generated files. A bigger change is split, or explained. |
| Review | Self-review of the diff first, then `/code-review`. Findings are posted on the pull request and resolved there (see `AGENTS.md`). |
| Dependencies | Each new dependency is justified in the pull request with alternatives; versions are pinned; Dependabot proposes updates. |

## 4. Testing

```mermaid
flowchart TB
  E["End-to-end: Playwright smoke<br/>a few critical journeys"]
  EV["Agent evals<br/>golden conversations, injection cases"]
  I["Integration<br/>Fastify inject, MCP client, real SQLite and Git in temp dirs"]
  U["Unit<br/>pure logic: policy decisions, ledger math, parsers"]
  E --- EV --- I --- U
```

- **Unit and integration** (Vitest) are the bulk. They already use temporary
  folders and synthetic data; never the real vault or database.
- **Contract tests** pin the shapes other parts depend on: MCP tool names,
  scopes and annotations, and `/status`.
- **End-to-end** (Playwright, from the v0.4 web app): approve a proposal in
  the inbox. Few tests, run on every pull request that touches the web app.
- **Agent evals** (from v0.2): agents are non-deterministic, so they are
  tested like models, not like functions. A fixed set of scenarios runs
  against a fake or a real provider, and the results are scored: did the
  policy block the injected write, did the agent use the profile. Real
  provider runs are manual or nightly, never on every pull request.
- **Skip:** coverage targets as goals. Coverage is read to find untested
  risk, not chased to a number.

## 5. Releases

| Practice | Here |
| --- | --- |
| Semantic Versioning | `0.y.z` while the roadmap runs: `y` per roadmap version, `z` for fixes. `1.0.0` at the public release. |
| Changelog | [Keep a Changelog](https://keepachangelog.com) sections (Added, Changed, Fixed, Security), written from Conventional Commits. |
| Tags and images | Each release is a Git tag, a GitHub Release, and a GHCR image tagged with the version. Production pins a version, not `main`. |
| Rollback | Pin the previous version tag and redeploy. Migrations are forward-only, so every migration must be compatible with the previous release's code for one version. |
| Automation | Manual tags until v1.0; then release-please or equivalent. |

## 6. Operations

| Practice | What it is | Here |
| --- | --- | --- |
| SLI and SLO | A measured indicator and its target, with an error budget. | Draft in the [roadmap](roadmap.md#6-service-levels-draft-measured-from-v02); measured from v0.2. |
| Structured logs | JSON logs with request ids and redaction. | pino, already in place. |
| Tracing | One trace per request across components. | OpenTelemetry when a problem needs it, following the GenAI semantic conventions for model and tool spans. |
| Alerting | Page on symptoms the owner must act on, not on every error. | Pull-based: `/status` for any external monitor, and `status_get` where agents and the CLI run. The server pushes nothing; "an error the owner should see never lives only in a log". |
| Backups | RPO (how much data you can lose) and RTO (how long recovery may take), proven by restore drills. | The operator's job, not the server's: back up both volumes together, consistently ([deploy](deploy.md#backup-and-restore)). Target RPO 24 h, RTO 2 h, proven by a quarterly restore drill (#43). |
| Runbooks | Step-by-step fixes for known failures. | One per `/status` failure code, in [deploy](deploy.md#runbooks). |
| Blameless postmortem | After an incident: timeline, impact, causes, actions; no blame. | Short, in `docs/incidents/` when something breaks in production. |

## 7. Security

| Practice | Here |
| --- | --- |
| Least privilege | Scoped tokens per role, plus path effects per credential (deny, read, propose, write) at one enforcement point ([ADR-0012](adr/0012-path-effects.md)). |
| Network isolation | Server bound to localhost, exposure left to the deployer ([ADR-0009](adr/0009-localhost-first-exposure.md)); the server starts no agents ([ADR-0011](adr/0011-remove-server-run-agents.md)). |
| Secrets | Outside the repository, mounted as files, redacted in logs. Secret scanning with gitleaks runs in CI on every pull request and push to `main`. |
| Supply chain | Actions pinned by commit SHA, Dependabot, lockfile installs; SBOM and provenance attestations for images by v1.0 (the SLSA build-provenance idea). |
| Web | OWASP ASVS level 1 as the checklist for the web app: login sessions from the owner token, CSRF protection on state-changing routes, a Content Security Policy. |
| Agents | OWASP Top 10 for Agentic Applications as the checklist; prompts are never the only control. |
| Data classification | Health and finance data are **sensitive**: kept minimal in prompts, never in logs, never in tests. |

## 8. Measuring the work

The four DORA metrics (deployment frequency, lead time for changes, change
failure rate, time to restore) are how the industry measures delivery. For
one person, read them lightly at each version close: how often you
deployed, how long a typical pull request lived, how many deploys needed a
fix. The product metric that matters more is the success measure in the
[roadmap](roadmap.md#how-we-know-it-works): **days per week with a memory
search or an approved memory**, plus a weekly 1–5 score.

## 9. What not to copy from large teams

Sprints and their ceremonies, story points, velocity charts, microservices,
Kubernetes, a separate staging cluster, 100 % coverage targets, and approval
chains. These solve coordination between people; this project has one
person and needs focus instead.

## 10. Skills for each activity

| Activity | Skill |
| --- | --- |
| Stress-test an idea or plan | `grill-me`, `decision-auditor` |
| Write a spec before an epic | `spec-driven-development` |
| Break a spec into steps | `writing-plans`, `incremental-implementation` |
| Design an API or contract | `api-and-interface-design` |
| Architecture diagrams | `c4-architecture` |
| Record a decision | `documentation-and-adrs` |
| Threat model | `threat-model-analyst` |
| Build the UI | `frontend-ui-engineering`, `browser-testing-with-devtools` |
| Tests first | `test-driven-development` |
| Debug | `systematic-debugging` |
| Review before merge | `/code-review` |
| Security pass | `security-and-hardening`, `/security-review` |
| Logs, metrics, traces | `observability-and-instrumentation` |
| CI and release | `ci-cd-and-automation`, `git-workflow-and-versioning`, `shipping-and-launch` |
| Roadmap review | `roadmap-update` |
