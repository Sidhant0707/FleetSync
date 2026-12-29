CREATE TABLE "BenchmarkJob" (
    "id" UUID NOT NULL PRIMARY KEY,
    "slot" INTEGER,
    "status" TEXT NOT NULL,
    "tier" TEXT NOT NULL CHECK ("tier" IN ('A','B','C')),
    "seedCount" INTEGER NOT NULL CHECK ("seedCount" BETWEEN 1 AND 20),
    "advanced" BOOLEAN NOT NULL,
    "total" INTEGER NOT NULL CHECK ("total" > 0),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "report" JSONB,
    CHECK (("status" = 'running' AND "slot" IS NOT DISTINCT FROM 1 AND "finishedAt" IS NULL)
        OR ("status" IN ('completed','failed','interrupted') AND "slot" IS NULL AND "finishedAt" IS NOT NULL)),
    CHECK (("status" = 'completed') = ("report" IS NOT NULL))
);

CREATE UNIQUE INDEX "BenchmarkJob_slot_key" ON "BenchmarkJob"("slot");
CREATE INDEX "BenchmarkJob_createdAt_idx" ON "BenchmarkJob"("createdAt");
