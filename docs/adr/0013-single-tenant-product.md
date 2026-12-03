# 0013. Ship SecondBrain as a single-tenant, self-hosted product

- Status: Accepted
- Date: 2026-12-03
- Refines: [ADR-0008](0008-model-of-you.md)

## Context and problem

ADR-0008 defines the product as a model of one person that every agent can
ask. ADR-0010 says the project is meant for anyone who downloads it, and v1.0
plans a public release. Yet several design drivers were stated as facts about
one installation: its folder layout became the access policy (ADR-0012), its
tag counts were the evidence, and its user's daily use was the success test.
A design that serves exactly one installation cannot be run by anyone else,
and a design for many users at once would add accounts and sharing that no
version needs.

## Decision drivers

- Anyone can run their own instance without changing code.
- Each instance holds one person's data; no data is shared between people.
- Defaults are useful out of the box and can be changed in configuration.
- A single maintainer can keep it secure.

## Considered options

1. Single-tenant product: one person per instance, any number of instances.
2. Personal tool with public code: optimized for one installation, no
   promise to others.
3. Multi-user product: accounts, sharing, and an authorization server.

## Decision

Option 1.

- **Owner** means the one person an instance belongs to. There are no
  accounts and no sharing between people.
- Anything that depends on how one person organizes their life (vault
  layout, domains, which folders are sensitive) is a configurable default,
  never a rule in code.
- Decision drivers state product requirements. Facts about one installation
  can be evidence, labeled as such, not requirements.

## Consequences

- Good: other people can run it; the scope stays far below a multi-user
  service (no tenancy, no account management).
- Bad: defaults that were implicit must become configuration, starting with
  note classification ([ADR-0015](0015-classify-notes-by-label.md)).
- Revisit if: more than one person needs to share an instance.
