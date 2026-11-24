import { expect, it } from "vitest";
import { toMinorUnits } from "../../src/cli/currency.js";

it.each([
  ["JPY", "5", "5"],
  ["JPY", "0005", "5"],
  ["MXN", "12.5", "1250"],
  ["MXN", "12", "1200"],
  ["USD", "0.05", "5"],
  ["USD", "007.10", "710"],
  ["KWD", "9007199254740.993", "9007199254740993"],
  ["KWD", "1.5", "1500"],
  ["CLF", "1.2345", "12345"],
])("converts %s %s to %s minor units", (currency, amount, minor) => {
  expect(toMinorUnits(amount, currency)).toBe(minor);
});

it("accepts the largest 64-bit amount", () => {
  expect(toMinorUnits("9223372036854775807", "JPY")).toBe(
    "9223372036854775807",
  );
  expect(toMinorUnits("9223372036854775.807", "KWD")).toBe(
    "9223372036854775807",
  );
});

it.each([
  ["KWD", "9223372036854775.808"],
  ["MXN", "100000000000000000.00"],
  ["JPY", "123456789012345678901234"],
])(
  "reports the 64-bit limit for %s %s, even with 20 or more digits",
  (currency, amount) => {
    expect(() => toMinorUnits(amount, currency)).toThrow(
      /^Invalid --amount. .*fits 64 bits$/,
    );
  },
);

it.each([
  ["JPY", "1.5", /at most 0 decimal places for JPY/],
  ["JPY", "1.0", /at most 0 decimal places for JPY/],
  ["MXN", "1.005", /at most 2 decimal places for MXN/],
  ["KWD", "1.0001", /at most 3 decimal places for KWD/],
  ["CLF", "1.00001", /at most 4 decimal places for CLF/],
])("rejects too many decimals for %s %s", (currency, amount, message) => {
  expect(() => toMinorUnits(amount, currency)).toThrow(message);
});

it.each(["0", "0.0", "0.00", "000", "00.00"])(
  "rejects the zero amount %s",
  (amount) => {
    expect(() => toMinorUnits(amount, "MXN")).toThrow(
      "--amount must be a positive decimal string.",
    );
  },
);

it.each([
  "-1",
  "-0.50",
  "+1",
  "1,5",
  "1,000.00",
  "12,50",
  "1.000,50",
  "1 000",
  "1e3",
  ".5",
  "5.",
  "",
  " 1",
  "0x10",
])("rejects the malformed amount %j", (amount) => {
  expect(() => toMinorUnits(amount, "MXN")).toThrow(
    "--amount must be a positive decimal string.",
  );
});

it("rejects an unknown currency and points to --amount-minor", () => {
  expect(() => toMinorUnits("1", "XXX")).toThrow(/Use --amount-minor/);
  expect(() => toMinorUnits("1", "ZZZ")).toThrow(/known ISO 4217/);
});

it("rejects a missing currency", () => {
  expect(() => toMinorUnits("1", undefined)).toThrow(
    "--amount requires --currency.",
  );
});
