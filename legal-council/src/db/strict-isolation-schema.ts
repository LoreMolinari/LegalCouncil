import type Database from 'better-sqlite3';

interface SchemaTable {
  name: string;
  sql: string;
}

/** Use the same DDL that installs the schema; an altered or partially installed table cannot
 * safely establish which family owns its evidence. Do not cache: schema can change between writes. */
export function strictSchemaTables(ddl: string): SchemaTable[] {
  const tables = Array.from(ddl.matchAll(/CREATE TABLE (\w+) \([\s\S]*?\n\);/g), (match) => ({
    name: match[1],
    sql: match[0].slice(0, -1),
  }));
  if (!tables.length) throw new Error('Strict isolation has no schema definitions');
  return tables;
}

export function strictSchemaState(
  db: Database.Database,
  expected: readonly SchemaTable[],
): 'absent' | 'valid' | 'unsafe' {
  const rows = db
    .prepare(
      `SELECT name, type, sql FROM main.sqlite_master
       WHERE name IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(expected.map((table) => table.name))) as SchemaTableRow[];
  if (!rows.length) return 'absent';
  if (rows.length !== expected.length) return 'unsafe';
  const actual = new Map(rows.map((row) => [row.name, row]));
  return expected.every((table) => {
    const row = actual.get(table.name);
    return row?.type === 'table' && row.sql === table.sql;
  })
    ? 'valid'
    : 'unsafe';
}

interface SchemaTableRow {
  name: string;
  type: string;
  sql: string | null;
}
