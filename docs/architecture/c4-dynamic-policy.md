# Policy decisions (v0.2)

How every agent tool call is governed. The vocabulary is the standard one
from access-control systems (XACML, OPA, Cedar): a **policy enforcement
point** (PEP) intercepts the call, a **policy decision point** (PDP) returns
an effect, and every decision is written to the audit log.

```mermaid
flowchart TD
  A["Agent tool call<br/>(role token, tool, arguments)"] --> PEP
  PEP["PEP: MCP layer<br/>maps the call to an action<br/>e.g. profile.update"] --> PDP
  PDP{"PDP: policy of the role<br/>for this action and resource"}
  PDP -- auto --> X["Execute the tool"]
  PDP -- propose --> P["Create proposal<br/>return 'pending' to the agent"]
  PDP -- deny --> D["Refuse with FORBIDDEN<br/>and the rule that denied it"]
  P --> I["Owner inbox"]
  I -- approve --> X
  I -- reject --> R["Proposal rejected<br/>agent is told"]
  X --> L[("Audit log<br/>append-only")]
  P --> L
  D --> L
  R --> L
```

## Design rules

1. **Deny by default.** An action with no rule for the role is denied.
2. **One enforcement point.** Tools never check permissions themselves; the
   PEP does it before the tool runs, so a new tool cannot forget a check.
3. **The PDP is a pure function** of (actor, role, action, resource,
   context) → (effect, rule id). It is tested with a table of cases.
4. **Prompts are not controls.** Instructions in a prompt can be overridden
   by injected content (OWASP ASI01). Only the PDP decides.
5. **The audit entry is written in the same transaction** as the change it
   records, so there is never a change without its entry.

## Example role policy (illustrative)

```yaml
role: finance
provider: claude
policy:
  finance.read: auto
  finance.write: propose
  notes.read: auto
  notes.write:
    effect: propose
    paths: ["Finanzas/**"]
  profile.update: deny
  "*": deny
```

Whether to evaluate this in-house or with [Cedar](https://www.cedarpolicy.com)
is decided by an ADR at the start of v0.2.
