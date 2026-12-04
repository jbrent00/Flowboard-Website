CREATE TABLE "ProjectTaskChecklistItem" (
    "id" SERIAL NOT NULL,
    "text" TEXT NOT NULL,
    "completed" BOOLEAN NOT NULL DEFAULT false,
    "orderIndex" INTEGER NOT NULL DEFAULT 0,
    "taskId" INTEGER NOT NULL,

    CONSTRAINT "ProjectTaskChecklistItem_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ProjectTaskChecklistItem_taskId_orderIndex_idx" ON "ProjectTaskChecklistItem"("taskId", "orderIndex");

ALTER TABLE "ProjectTaskChecklistItem" ADD CONSTRAINT "ProjectTaskChecklistItem_taskId_fkey"
    FOREIGN KEY ("taskId") REFERENCES "ProjectTask"("id") ON DELETE CASCADE ON UPDATE CASCADE;
