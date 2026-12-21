import { Effect, Predicate } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import type { Statement } from "effect/sql/Statement"
import type { SqlDialect } from "./codec.js"

// The normal mysql2 execute path turns every ResultSetHeader into [].
export function write(
  sql: SqlClient, dialect: SqlDialect, statement: Statement<object>,
): Effect.Effect<boolean, unknown> {
  if (dialect !== "mysql") {
    return sql`${statement} RETURNING id`.withoutTransform.pipe(Effect.map((rows) => rows.length === 1))
  }
  return statement.raw.pipe(Effect.flatMap((result) =>
    Predicate.hasProperty(result, "affectedRows") && typeof result.affectedRows === "number"
      ? Effect.succeed(result.affectedRows === 1)
      : Effect.fail(new TypeError("Missing MySQL affectedRows"))))
}
