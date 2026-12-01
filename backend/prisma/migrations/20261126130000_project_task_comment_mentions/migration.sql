CREATE TABLE "ProjectTaskCommentMention" (
  "commentId" INTEGER NOT NULL,
  "userId" TEXT NOT NULL,
  "start" INTEGER NOT NULL,
  "end" INTEGER NOT NULL,
  CONSTRAINT "ProjectTaskCommentMention_pkey" PRIMARY KEY ("commentId", "start"),
  CONSTRAINT "ProjectTaskCommentMention_commentId_fkey" FOREIGN KEY ("commentId")
    REFERENCES "ProjectTaskComment"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ProjectTaskCommentMention_userId_fkey" FOREIGN KEY ("userId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "ProjectTaskCommentMention_userId_idx" ON "ProjectTaskCommentMention"("userId");
