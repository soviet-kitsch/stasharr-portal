CREATE TABLE "TpdbTrendingScene" (
  "tpdbSceneId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT,
  "imageUrl" TEXT,
  "studioId" TEXT,
  "studioName" TEXT,
  "studioImageUrl" TEXT,
  "studioNetworkId" TEXT,
  "releaseDate" TEXT,
  "duration" INTEGER,
  "sourceUrls" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "performerIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "performerNames" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "tagIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "latestPhashCount" INTEGER NOT NULL DEFAULT 0,
  "sevenDayGrowth" INTEGER NOT NULL DEFAULT 0,
  "snapshotCount" INTEGER NOT NULL DEFAULT 0,
  "firstSnapshotAt" TIMESTAMP(3),
  "lastSnapshotAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "TpdbTrendingScene_pkey" PRIMARY KEY ("tpdbSceneId")
);

CREATE TABLE "TpdbTrendingSnapshot" (
  "id" TEXT NOT NULL,
  "tpdbSceneId" TEXT NOT NULL,
  "snapshotDate" TEXT NOT NULL,
  "phashSubmissions" INTEGER NOT NULL,
  "sampledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "TpdbTrendingSnapshot_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "TpdbTrendingScene_releaseDate_idx" ON "TpdbTrendingScene"("releaseDate");
CREATE INDEX "TpdbTrendingScene_sevenDayGrowth_releaseDate_idx" ON "TpdbTrendingScene"("sevenDayGrowth", "releaseDate");
CREATE INDEX "TpdbTrendingScene_studioId_idx" ON "TpdbTrendingScene"("studioId");
CREATE INDEX "TpdbTrendingScene_performerIds_idx" ON "TpdbTrendingScene" USING GIN ("performerIds");
CREATE INDEX "TpdbTrendingScene_tagIds_idx" ON "TpdbTrendingScene" USING GIN ("tagIds");

CREATE UNIQUE INDEX "TpdbTrendingSnapshot_tpdbSceneId_snapshotDate_key" ON "TpdbTrendingSnapshot"("tpdbSceneId", "snapshotDate");
CREATE INDEX "TpdbTrendingSnapshot_snapshotDate_idx" ON "TpdbTrendingSnapshot"("snapshotDate");
CREATE INDEX "TpdbTrendingSnapshot_tpdbSceneId_snapshotDate_idx" ON "TpdbTrendingSnapshot"("tpdbSceneId", "snapshotDate");

ALTER TABLE "TpdbTrendingSnapshot"
  ADD CONSTRAINT "TpdbTrendingSnapshot_tpdbSceneId_fkey"
  FOREIGN KEY ("tpdbSceneId") REFERENCES "TpdbTrendingScene"("tpdbSceneId")
  ON DELETE CASCADE ON UPDATE CASCADE;
