import type { SQLInputValue, StatementSync } from 'node:sqlite';

/** DML also returns the connection's last insert ID, even when the statement does not insert. */
export function runSqliteWrite(statement: StatementSync, ...args: SQLInputValue[]) {
  statement.setReadBigInts(true);
  return statement.run(...args);
}
