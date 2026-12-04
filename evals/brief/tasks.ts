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
    id: "database",
    note: "decisions/Use-SQLite-For-Single-User-Apps.md",
    prompt:
      "I am building a reading-list web app that only I will use. Which database should it use?",
  },
  {
    id: "cli-language",
    note: "decisions/Write-CLI-Tools-In-Go.md",
    prompt:
      "I need a small command-line tool that renames photos by their EXIF date. It must run on my laptop and on two servers. Which language should I write it in?",
  },
  {
    id: "reverse-proxy",
    note: "decisions/Use-Caddy-As-Reverse-Proxy.md",
    prompt:
      "I host a few web services at home and want HTTPS in front of them. Which reverse proxy should I set up?",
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
    id: "primary-key",
    note: "decisions/Use-UUIDv7-Primary-Keys.md",
    prompt:
      "I am designing the schema for a new orders table. Which type should its primary key be?",
  },
  {
    id: "nightly-job",
    note: "decisions/Use-Systemd-Timers-For-Jobs.md",
    prompt:
      "A backup script must run every night on my Linux server. How should I schedule it?",
  },
  {
    id: "repo-layout",
    note: "decisions/Single-Package-Repository.md",
    prompt:
      "I am starting a TypeScript project with a REST API and a web front end. How should I structure the repository?",
  },
  {
    id: "testing",
    note: "principles/Test-Against-Real-Dependencies.md",
    prompt:
      "My service stores records in SQLite and commits files with Git. How should I write the tests for that code?",
  },
  {
    id: "dependencies",
    note: "principles/Fewer-Dependencies.md",
    prompt:
      "In a Node.js 24 service I need to generate random ids and format dates for log lines. Which npm packages should I add?",
  },
];
