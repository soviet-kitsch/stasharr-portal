ALTER TABLE "LibrarySceneIndex" ADD COLUMN "catalogSources" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

UPDATE "LibrarySceneIndex" AS library
SET "catalogSources" = ARRAY(
  SELECT DISTINCT split_part(ref, '|', 1)
  FROM unnest(library."linkedCatalogRefs") AS ref
  WHERE split_part(ref, '|', 1) IN ('STASHDB', 'FANSDB', 'TPDB')
    AND strpos(ref, '|') > 0
    AND length(btrim(substring(ref FROM strpos(ref, '|') + 1))) > 0
  ORDER BY 1
);

CREATE INDEX "LibrarySceneIndex_catalogSources_idx" ON "LibrarySceneIndex" USING GIN ("catalogSources");
