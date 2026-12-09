DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS vector;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'vector extension must be pre-created by a superuser (see RUNBOOK)';
END $$;--> statement-breakpoint
-- Fail fast instead of continuing into vector(384) DDL that needs this type.
-- Drizzle wraps migrations in one transaction, so a clear error here rolls
-- back nothing else and tells the operator exactly what to fix.
DO $$
BEGIN
  IF to_regtype('vector') IS NULL THEN
    RAISE EXCEPTION 'pgvector extension is required; create it as superuser before applying migrations (see RUNBOOK)';
  END IF;
END $$;--> statement-breakpoint
CREATE TABLE "rate_limit_hits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ip" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_versions" ADD COLUMN "embedding" vector(384);
CREATE INDEX IF NOT EXISTS agent_versions_embedding_hnsw_idx ON agent_versions USING hnsw (embedding vector_cosine_ops);
