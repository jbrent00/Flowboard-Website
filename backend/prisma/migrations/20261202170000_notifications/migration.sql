CREATE TYPE "NotificationType" AS ENUM ('task_assigned', 'task_unassigned');

CREATE TABLE "Notification" (
  "id" SERIAL NOT NULL,
  "recipientId" TEXT NOT NULL,
  "actorId" TEXT,
  "projectId" INTEGER NOT NULL,
  "taskId" INTEGER,
  "type" "NotificationType" NOT NULL,
  "metadata" JSONB,
  "readAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Notification_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Notification_recipientId_fkey" FOREIGN KEY ("recipientId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "Notification_actorId_fkey" FOREIGN KEY ("actorId")
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "Notification_projectId_fkey" FOREIGN KEY ("projectId")
    REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "Notification_projectId_taskId_fkey" FOREIGN KEY ("projectId", "taskId")
    REFERENCES "ProjectTask"("projectId", "id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "Notification_recipientId_createdAt_id_idx" ON "Notification"("recipientId", "createdAt", "id");
CREATE INDEX "Notification_projectId_taskId_idx" ON "Notification"("projectId", "taskId");
