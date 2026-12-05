/** SB_MCP_URL validation: plain http only to this machine (threat model T23). */
import { expect, it } from "vitest";
import { endpointFrom } from "../../src/cli/connection.js";

const endpoint = (url: string) => () => endpointFrom({ SB_MCP_URL: url });

it("allows plain http to loopback hosts", () => {
  for (const url of [
    "http://127.0.0.1:8787/mcp",
    "http://127.10.20.30/mcp",
    "http://127.1:8787/mcp",
    "http://localhost:8787/mcp",
    "http://LOCALHOST/mcp",
    "http://[::1]:8787/mcp",
  ]) {
    expect(endpoint(url)).not.toThrow();
  }
});

it("allows https to any host", () => {
  expect(endpoint("https://brain.example.test/mcp")).not.toThrow();
  expect(endpoint("https://10.0.0.5:8443/mcp")).not.toThrow();
});

it("refuses plain http to any other host, naming the host", () => {
  const cases: [url: string, host: string][] = [
    ["http://brain.example.test/mcp", "brain.example.test"],
    ["http://10.0.0.5:8787/mcp", "10.0.0.5"],
    ["http://128.0.0.1/mcp", "128.0.0.1"],
    ["http://localhost.example.test/mcp", "localhost.example.test"],
    ["http://127.0.0.1.example.test/mcp", "127.0.0.1.example.test"],
    ["http://[::ffff:127.0.0.1]/mcp", "[::ffff:7f00:1]"],
    ["http://0.0.0.0:8787/mcp", "0.0.0.0"],
  ];
  for (const [url, host] of cases) {
    expect(endpoint(url)).toThrow(
      `plain http:// to ${host}, which would send the token unencrypted`,
    );
  }
});
