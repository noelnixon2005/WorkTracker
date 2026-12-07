import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const worktrackerState = sqliteTable("worktracker_state", {
  userEmail: text("user_email").primaryKey(),
  payload: text("payload").notNull(),
  version: integer("version").notNull().default(1),
  updatedAt: integer("updated_at").notNull(),
});
