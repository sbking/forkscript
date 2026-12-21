import type { MigrationRecord } from "@alchemy.run/sql/Migrations"
import * as Hex from "effect/encoding/Hex"
import type { SqlDialect } from "./codec.js"

export interface SqlStorageOptions {
  readonly dialect: SqlDialect
  /** Literal prefix including any separator. Defaults to "forkscript_". */
  readonly tablePrefix?: string
}

export function tableNames({ tablePrefix: prefix = "forkscript_" }: SqlStorageOptions): {
  checkpoints: string
  sessions: string
  blobs: string
} {
  // Leave room for the longest index suffix under PostgreSQL's 63-byte limit.
  if (!/^[a-z_][a-z0-9_]{0,39}$/.test(prefix) && prefix !== "") {
    throw new TypeError("Expected a lowercase SQL identifier prefix of at most 40 characters")
  }
  return { checkpoints: prefix + "checkpoints", sessions: prefix + "sessions", blobs: prefix + "session_blobs" }
}

export function sqlStatements(options: SqlStorageOptions): string[] {
  const { checkpoints, sessions, blobs } = tableNames(options)
  const mysql = options.dialect === "mysql"
  const key = mysql ? "VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin" : "TEXT"
  const text = mysql ? "LONGTEXT CHARACTER SET utf8mb4" : "TEXT"
  const binary = mysql ? "LONGBLOB" : options.dialect === "pg" ? "BYTEA" : "BLOB"
  const indexes = ["root", "parent"].map((name) => {
    const index = checkpoints + "_" + name
    const columns = "(sandbox, " + name + "_id)"
    return mysql ? "INDEX " + index + " " + columns
      : "CREATE INDEX IF NOT EXISTS " + index + " ON " + checkpoints + " " + columns
  })
  return [
    `CREATE TABLE IF NOT EXISTS ${checkpoints} (
      sandbox ${key} NOT NULL, id ${key} NOT NULL, root_id ${key} NOT NULL, parent_id ${key},
      status VARCHAR(16) NOT NULL, version INTEGER NOT NULL, lease_until BIGINT, created_at BIGINT NOT NULL,
      inherited ${text} NOT NULL, details ${text} NOT NULL, resume_input ${text}, outcome ${text},
      snapshot_id ${key}, snapshot ${binary}, PRIMARY KEY (sandbox, id),
      CHECK ((snapshot IS NULL) <> (snapshot_id IS NULL))${mysql ? ", " + indexes.join(", ") : ""}
    )`,
    ...(mysql ? [] : indexes),
    `CREATE TABLE IF NOT EXISTS ${sessions} (
      sandbox ${key} NOT NULL, id ${key} NOT NULL, run_id ${key} NOT NULL,
      snapshot ${binary} NOT NULL, PRIMARY KEY (sandbox, id)
    )`,
    `CREATE TABLE IF NOT EXISTS ${blobs} (
      sandbox ${key} NOT NULL, id ${key} NOT NULL, blob_id ${key} NOT NULL,
      snapshot ${binary} NOT NULL, PRIMARY KEY (sandbox, id, blob_id)
    )`,
  ]
}

/** A flat-file migration record for Alchemy's applyAlchemyFormat. */
export async function sqlMigrations(options: SqlStorageOptions): Promise<MigrationRecord[]> {
  const statements = sqlStatements(options)
  const sql = statements.join(";\n--> statement-breakpoint\n") + ";\n"
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sql))
  return [{
    name: "0001_" + tableNames(options).checkpoints + ".sql",
    hash: Hex.encode(new Uint8Array(digest)), createdAtMillis: undefined, sql, statements,
  }]
}
