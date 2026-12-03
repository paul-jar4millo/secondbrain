# Access decisions

How every agent tool call is checked ([ADR-0012](../adr/0012-path-effects.md)).
In access-control terms, the MCP layer is the one **policy enforcement point**:
tools never check permissions themselves, so a new tool cannot forget a check.

```mermaid
flowchart TD
  A["Tool call<br/>(bearer token, tool, arguments)"] --> T{"Token in the roster?"}
  T -- no --> U["401 Unauthorized"]
  T -- yes --> S{"Credential has the<br/>tool's scope?"}
  S -- no --> F["FORBIDDEN"]
  S -- yes --> K{"Notes tool?"}
  K -- no --> X["Execute"]
  K -- yes --> P{"Path rules of the credential<br/>(longest prefix wins)"}
  P -- deny --> N["NOT_FOUND, like a missing note;<br/>left out of lists and search"]
  P -- read --> R["Read, list, search"]
  P -- "propose (v0.1, #62)" --> Q["Writes become proposals<br/>for the owner"]
  P -- write --> W["Write with a revision check"]
```

## Rules

1. **One enforcement point.** The scope check runs before every tool. Tools
   get the notes store only as a view bound to the caller's path filter
   (`ScopedNotes`), so list, search, read and write always apply it, and a
   tool that tried to reach a note without the filter would not type-check.
2. **Hidden means missing.** A denied note answers like a note that does not
   exist, so an agent cannot probe for names it may not see.
3. **The owner has no path rules** and always sees every note; give agents
   their own credential.
4. **Prompts are not controls.** Instructions in a note or prompt can be
   overridden by injected content (OWASP ASI01). Only the server decides.

Enforced today: scopes, and `deny`/`read` through `notesExclude` and
`notesInclude`. `propose` lands with #62 and the explicit `write` effect with
the proposal apply path.

## Example credential

```json
{
  "roleId": "agent",
  "tokenSha256": "<sha-256 of the agent's token>",
  "scopes": ["notes:read", "notes:write", "tasks:read", "tasks:write", "status:read"],
  "gitAuthor": { "name": "SecondBrain agent", "email": "agent@example.invalid" },
  "notesExclude": ["02-domains/health", "02-domains/finance", "05-archive", "99-meta/private"]
}
```
