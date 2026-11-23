import { type SQLWrapper, sql } from "drizzle-orm";

// Match the whitespace recognized by String.prototype.trim().
const whitespace = sql`char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)`;

// The tables are not STRICT, so a BLOB would pass a TEXT column unconverted.
export function textCheck(column: SQLWrapper) {
  return sql`typeof(${column}) = 'text'`;
}

export function nonblankTextCheck(column: SQLWrapper) {
  return sql`typeof(${column}) = 'text' AND instr(${column}, char(0)) = 0
    AND length(trim(${column}, ${whitespace})) > 0`;
}

export function titleCheck(column: SQLWrapper) {
  return sql`${nonblankTextCheck(column)} AND length(${column}) <= 500`;
}

export function legacyIdCheck(column: SQLWrapper) {
  return sql`${column} IS NULL OR (${nonblankTextCheck(column)})`;
}

export function positiveSafeIntegerCheck(column: SQLWrapper) {
  return sql`typeof(${column}) = 'integer' AND ${column} BETWEEN 1 AND 9007199254740991`;
}

export function timestampCheck(column: SQLWrapper) {
  return sql`typeof(${column}) = 'integer' AND ${column} BETWEEN 0 AND 9007199254740991`;
}

export function dayCheck(column: SQLWrapper) {
  return sql`${column} IS NULL OR (
    typeof(${column}) = 'text'
    AND ${column} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date(${column}, '+0 days') IS ${column}
  )`;
}
