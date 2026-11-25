ALTER TYPE "IntegrationType" ADD VALUE IF NOT EXISTS 'TPDB';

CREATE TABLE IF NOT EXISTS "CatalogFavorite" (
  "provider" "IntegrationType" NOT NULL,
  "entityType" TEXT NOT NULL,
  "entityId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "CatalogFavorite_pkey" PRIMARY KEY ("provider", "entityType", "entityId")
);

CREATE INDEX IF NOT EXISTS "CatalogFavorite_provider_entityType_idx"
  ON "CatalogFavorite"("provider", "entityType");
