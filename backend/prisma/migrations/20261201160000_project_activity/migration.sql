CREATE TYPE "ProjectActivityType" AS ENUM ('task_created', 'task_status_changed');

CREATE TABLE "ProjectActivity" (
  "id" SERIAL NOT NULL,
  "projectId" INTEGER NOT NULL,
  "taskId" INTEGER,
  "actorId" TEXT,
  "type" "ProjectActivityType" NOT NULL,
  "metadata" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProjectActivity_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ProjectActivity_projectId_fkey" FOREIGN KEY ("projectId")
    REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ProjectActivity_taskId_fkey" FOREIGN KEY ("taskId")
    REFERENCES "ProjectTask"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "ProjectActivity_actorId_fkey" FOREIGN KEY ("actorId")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX "ProjectActivity_projectId_createdAt_id_idx" ON "ProjectActivity"("projectId", "createdAt", "id");
CREATE INDEX "ProjectActivity_projectId_taskId_createdAt_id_idx" ON "ProjectActivity"("projectId", "taskId", "createdAt", "id");
