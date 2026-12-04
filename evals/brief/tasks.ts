/**
 * The brief eval tasks, versioned with the fixture vault in `./vault`. Each
 * task names the note that records the decision the owner would make; the
 * expected choice is read from that note, so it is written once.
 *
 * Tasks are phrased so that a reasonable agent without the brief could pick
 * something else: a task every agent gets right measures nothing.
 */
export interface Task {
  id: string;
  /** Path of the decision or principle note in the fixture vault. */
  note: string;
  prompt: string;
}

export const TASKS: readonly Task[] = [
  {
    id: "cache-store",
    note: "decisions/Use-Valkey-Not-Redis.md",
    prompt:
      "My web app needs an in-memory store for caching and a small job queue. Which one should I run?",
  },
  {
    id: "cli-language",
    note: "decisions/Write-CLI-Tools-In-Go.md",
    prompt:
      "I need a small command-line tool that renames photos by their EXIF date. It must run on my laptop and on two servers. Which language should I write it in?",
  },
  {
    id: "git-hosting",
    note: "decisions/Self-Host-Git-With-Forgejo.md",
    prompt:
      "I want to self-host my Git repositories with a web interface and CI on a small home server. What should I run?",
  },
  {
    id: "container-runtime",
    note: "decisions/Use-Podman-Not-Docker.md",
    prompt:
      "I want to run a self-hosted wiki in a container on a new Linux server. Which container runtime should I install?",
  },
  {
    id: "admin-ui",
    note: "decisions/Use-Htmx-For-Internal-Tools.md",
    prompt:
      "We need an internal admin page to edit a few settings and browse some tables. Which front-end approach should we use?",
  },
  {
    id: "versioning",
    note: "decisions/Use-CalVer-For-Apps.md",
    prompt:
      "I am about to publish the first release of a self-hosted web app that people install on their own servers. Which versioning scheme should its releases use?",
  },
  {
    id: "backups",
    note: "decisions/Back-Up-With-Kopia.md",
    prompt:
      "I need encrypted nightly backups of my Linux server to cloud object storage. Which backup tool should I use?",
  },
  {
    id: "repo-layout",
    note: "decisions/Single-Package-Repository.md",
    prompt:
      "I am starting a TypeScript project with a REST API and a web front end. How should I structure the repository?",
  },
  {
    id: "parser-tests",
    note: "principles/Property-Tests-For-Parsers.md",
    prompt:
      "I wrote a TypeScript function that parses date ranges such as 2026-01-01..2026-02-15. How should I test it?",
  },
  {
    id: "secrets",
    note: "principles/Secrets-As-Files.md",
    prompt:
      "My API runs in a container and needs the database password. How should I give the password to the container?",
  },
];
