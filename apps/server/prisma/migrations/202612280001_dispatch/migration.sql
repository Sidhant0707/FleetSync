-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "Workspace" (
    "id" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "activeId" UUID NOT NULL,

    CONSTRAINT "Workspace_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SimulationRun" (
    "id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "network" TEXT NOT NULL,
    "engineVersion" INTEGER NOT NULL,
    "scenario" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "simTime" DOUBLE PRECISION NOT NULL,
    "digest" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "savedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SimulationRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Depot" (
    "runId" UUID NOT NULL,
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,

    CONSTRAINT "Depot_pkey" PRIMARY KEY ("runId")
);

-- CreateTable
CREATE TABLE "Vehicle" (
    "runId" UUID NOT NULL,
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "capacity" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "Vehicle_pkey" PRIMARY KEY ("runId","id")
);

-- CreateTable
CREATE TABLE "RoadNode" (
    "runId" UUID NOT NULL,
    "id" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "label" TEXT,

    CONSTRAINT "RoadNode_pkey" PRIMARY KEY ("runId","id")
);

-- CreateTable
CREATE TABLE "RoadEdge" (
    "runId" UUID NOT NULL,
    "id" TEXT NOT NULL,
    "fromNodeId" TEXT NOT NULL,
    "toNodeId" TEXT NOT NULL,
    "weight" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "RoadEdge_pkey" PRIMARY KEY ("runId","id")
);

-- CreateTable
CREATE TABLE "Order" (
    "runId" UUID NOT NULL,
    "id" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "demand" DOUBLE PRECISION NOT NULL,
    "status" TEXT NOT NULL,
    "earliest" DOUBLE PRECISION,
    "latest" DOUBLE PRECISION,

    CONSTRAINT "Order_pkey" PRIMARY KEY ("runId","id")
);

-- CreateTable
CREATE TABLE "Route" (
    "runId" UUID NOT NULL,
    "vehicleId" TEXT NOT NULL,
    "trip" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "routeId" TEXT NOT NULL,
    "legs" JSONB NOT NULL,

    CONSTRAINT "Route_pkey" PRIMARY KEY ("runId","vehicleId","trip","version")
);

-- CreateTable
CREATE TABLE "RouteStop" (
    "runId" UUID NOT NULL,
    "vehicleId" TEXT NOT NULL,
    "trip" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "sequenceNo" INTEGER NOT NULL,
    "orderId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,

    CONSTRAINT "RouteStop_pkey" PRIMARY KEY ("runId","vehicleId","trip","version","sequenceNo")
);

-- CreateTable
CREATE TABLE "Command" (
    "runId" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "simTime" DOUBLE PRECISION NOT NULL,
    "action" TEXT NOT NULL,
    "payload" JSONB NOT NULL,

    CONSTRAINT "Command_pkey" PRIMARY KEY ("runId","seq")
);

-- CreateTable
CREATE TABLE "Event" (
    "runId" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "simTime" DOUBLE PRECISION NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,

    CONSTRAINT "Event_pkey" PRIMARY KEY ("runId","seq")
);

-- CreateTable
CREATE TABLE "MetricSnapshot" (
    "runId" UUID NOT NULL,
    "commandCount" INTEGER NOT NULL,
    "simTime" DOUBLE PRECISION NOT NULL,
    "metrics" JSONB NOT NULL,
    "state" JSONB NOT NULL,

    CONSTRAINT "MetricSnapshot_pkey" PRIMARY KEY ("runId","commandCount")
);

-- CreateIndex
CREATE UNIQUE INDEX "Workspace_activeId_key" ON "Workspace"("activeId");

-- CreateIndex
CREATE INDEX "SimulationRun_savedAt_idx" ON "SimulationRun"("savedAt");

-- AddForeignKey
ALTER TABLE "Workspace" ADD CONSTRAINT "Workspace_activeId_fkey" FOREIGN KEY ("activeId") REFERENCES "SimulationRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Depot" ADD CONSTRAINT "Depot_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SimulationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Vehicle" ADD CONSTRAINT "Vehicle_runId_fkey" FOREIGN KEY ("runId") REFERENCES "Depot"("runId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoadNode" ADD CONSTRAINT "RoadNode_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SimulationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoadEdge" ADD CONSTRAINT "RoadEdge_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SimulationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SimulationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Route" ADD CONSTRAINT "Route_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SimulationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RouteStop" ADD CONSTRAINT "RouteStop_runId_vehicleId_trip_version_fkey" FOREIGN KEY ("runId", "vehicleId", "trip", "version") REFERENCES "Route"("runId", "vehicleId", "trip", "version") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Command" ADD CONSTRAINT "Command_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SimulationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Event" ADD CONSTRAINT "Event_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SimulationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MetricSnapshot" ADD CONSTRAINT "MetricSnapshot_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SimulationRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
