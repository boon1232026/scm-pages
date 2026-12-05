-- Keep the media library's cursor pagination from scanning and sorting every upload.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "media_assets_workspace_id_created_at_id_idx"
ON "media_assets" ("workspace_id", "created_at" DESC, "id" DESC);
