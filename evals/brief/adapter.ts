import { spawn } from "node:child_process";

/**
 * The command adapter: any agent CLI that reads a prompt and prints an answer
 * (`claude -p`, `codex exec`, ...). Provider-neutral on purpose (ADR-0010);
 * the eval never imports a provider SDK.
 */
export type Agent = (prompt: string) => Promise<string>;

export const PROMPT_PLACEHOLDER = "{prompt}";

/**
 * Splits a command template into argv like a POSIX shell would, with single
 * and double quotes but no expansion, so `--tools ""` yields an empty
 * argument and no shell ever sees the prompt.
 */
export function parseCommand(template: string): string[] {
  const args: string[] = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | undefined;
  for (const char of template) {
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      inToken = true;
    } else if (/\s/.test(char)) {
      if (inToken) args.push(current);
      current = "";
      inToken = false;
    } else {
      current += char;
      inToken = true;
    }
  }
  if (quote) throw new Error(`Unclosed ${quote} in command: ${template}`);
  if (inToken) args.push(current);
  if (args.length === 0) throw new Error("The agent command is empty");
  return args;
}

export interface CommandOptions {
  /** Working directory of the agent: an empty folder, so it sees no repo. */
  cwd: string;
  timeoutMs: number;
}

/**
 * Runs the template once per prompt. The prompt replaces `{prompt}` in an
 * argument when the template has one; otherwise it goes to stdin.
 */
export function commandAgent(template: string, options: CommandOptions): Agent {
  const argv = parseCommand(template);
  const onStdin = !argv.some((arg) => arg.includes(PROMPT_PLACEHOLDER));
  return (prompt) =>
    new Promise((resolve, reject) => {
      const [command, ...args] = argv.map((arg) =>
        arg.replaceAll(PROMPT_PLACEHOLDER, prompt),
      ) as [string, ...string[]];
      const child = spawn(command, args, {
        cwd: options.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (data) => {
        stdout += data;
      });
      child.stderr.setEncoding("utf8").on("data", (data) => {
        stderr += data;
      });
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`${command} timed out after ${options.timeoutMs} ms`));
      }, options.timeoutMs);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(stdout.trim());
        else
          reject(
            new Error(
              `${command} exited with ${code}: ${stderr.trim().slice(-500)}`,
            ),
          );
      });
      // A CLI that takes the prompt as an argument may never read stdin.
      child.stdin.on("error", () => {});
      child.stdin.end(onStdin ? prompt : "");
    });
}
