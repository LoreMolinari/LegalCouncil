/** A legacy mutation was blocked to preserve strict-protocol evidence. */
export class LegacyIsolationError extends Error {
  constructor() {
    super(
      'Legacy write refused: strict protocol records exist or their schema is incomplete. Stop writers, preserve the database and WAL, and contact support for inspection; do not delete evidence.',
    );
    this.name = 'LegacyIsolationError';
  }
}
