-- C-6 sync v1 client ids (migration 0035, ADR-0024):
--   threads.client_id / messages.client_id — the client's own uuid
--     for the row, stored verbatim (text) alongside the server-owned
--     uuid primary key. Push is keyed on it: re-pushing the same
--     client id resolves to the same row (insert-if-absent), which
--     is what makes sync retries converge instead of duplicating.
--     Rows created through /v1/threads keep client_id NULL.
--   Partial unique indexes keep one row per client id per scope
--     (workspace for threads, thread for messages) while allowing
--     unlimited NULLs for cloud-created rows.
ALTER TABLE "threads" ADD COLUMN "client_id" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "client_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "threads_workspace_client_idx" ON "threads" USING btree ("workspace_id","client_id") WHERE "client_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "messages_thread_client_idx" ON "messages" USING btree ("thread_id","client_id") WHERE "client_id" IS NOT NULL;
