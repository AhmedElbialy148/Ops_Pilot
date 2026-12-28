// Which logs and changes belong to an incident. An app's clock can be wrong or its logs can arrive late, and detection
// counts by arrival. So a row belongs to the time around the opening when either of its two times does. The incident's
// page and the agent's searches both use this.

/** `from` and `to` are SQL. `row` is the name of a row of log_events or change_events. */
export const isAround = (row: string, from: string, to: string) =>
  `(${row}.occurred_at between ${from} and ${to} or ${row}.received_at between ${from} and ${to})`;

/** When it happened, or when it arrived if the app's own time is out of range. Only to choose and to rank rows: show occurred_at. */
export const momentOf = (row: string, from: string, to: string) =>
  `case when ${row}.occurred_at between ${from} and ${to} then ${row}.occurred_at else ${row}.received_at end`;
