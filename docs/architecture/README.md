# Architecture

The architecture is documented with the [C4 model](https://c4model.com):
diagrams at increasing zoom levels, each for a different reader. Diagrams are
Mermaid, so GitHub renders them and they are reviewed in pull requests like
code.

The diagrams describe the system as built and the v0.1 target
([ADR-0008](../adr/0008-model-of-you.md)): the owner's own agents read the
model over MCP, propose changes, and only the owner approves them. The server
starts no agents ([ADR-0011](../adr/0011-remove-server-run-agents.md)).

| Document | C4 level | Question it answers |
| --- | --- | --- |
| [System context](c4-context.md) | 1 · Context | Who uses the system and which outside systems does it depend on? |
| [Containers](c4-containers.md) | 2 · Container | Which deployable parts exist, and how do they talk? |
| [Deployment](c4-deployment.md) | Deployment | Where does each part run, on a laptop or a server? |
| [Proposal flow](c4-dynamic-proposal.md) | Dynamic | How does an agent's change to the model reach the vault (v0.1)? |
| [Access decisions](c4-dynamic-policy.md) | Dynamic | How is an agent's tool call allowed, hidden, proposed or refused? |

Each diagram marks what exists today and what a roadmap version adds, so the
diagrams describe the target of the **current** version, not a distant end
state. Update them in the same pull request that changes the architecture.

Related: [roadmap](../roadmap.md) · [decisions](../adr/README.md) ·
[threat model](../threat-model.md).
