import { type SQLWrapper, sql } from "drizzle-orm";

export function titleCheck(column: SQLWrapper) {
  // Match the whitespace recognized by String.prototype.trim().
  const whitespace = sql`char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)`;
  return sql`length(${column}) <= 500 AND instr(${column}, char(0)) = 0
    AND length(trim(${column}, ${whitespace})) > 0`;
}

export function positiveSafeIntegerCheck(column: SQLWrapper) {
  return sql`typeof(${column}) = 'integer' AND ${column} BETWEEN 1 AND 9007199254740991`;
}

export function dayCheck(column: SQLWrapper) {
  return sql`${column} IS NULL OR (
    ${column} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date(${column}, '+0 days') IS ${column}
  )`;
}
