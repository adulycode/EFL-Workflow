import { Router } from 'express';
import { PrismaClient, Priority } from '@prisma/client';
import { format } from 'date-fns';
import {
  uploadToGoogleDrive,
  handleFileUploadSmart,
  parseBase64DataUrl,
  extractDriveFileId,
  getDriveFileStream,
  ensureHierarchicalDriveFolder,
  syncCardDriveFolder,
  formatCardFolderName
} from '../services/googleDrive';
import { notifyAgentOffice } from '../services/agentOfficeSync';
import { sendNotification } from '../services/notificationService';
import { requireAuth } from '../middleware/auth';

const router = Router();
const prisma = new PrismaClient();

router.use(requireAuth);

const emitRealtime = (req: any, event: string, data: any) => {
  const io = req.app.get('io');
  if (io) {
    io.emit(event, data);
  }
};

/**
 * Helper to fetch Workspace name, Card title, archive status, and Google Drive folder ID
 */
async function getCardContext(cardId: string): Promise<{
  workspaceName: string;
  cardTitle: string;
  isArchived: boolean;
  googleDriveFolderId?: string | null;
}> {
  try {
    const card = await prisma.card.findUnique({
      where: { id: cardId },
      select: {
        id: true,
        title: true,
        isArchived: true,
        googleDriveFolderId: true,
        column: {
          select: {
            board: {
              select: {
                workspace: {
                  select: { name: true }
                }
              }
            }
          }
        }
      }
    });
    return {
      workspaceName: card?.column?.board?.workspace?.name || 'General',
      cardTitle: card?.title || `Card-${cardId.slice(0, 8)}`,
      isArchived: card?.isArchived || false,
      googleDriveFolderId: card?.googleDriveFolderId || null
    };
  } catch {
    return {
      workspaceName: 'General',
      cardTitle: `Card-${cardId.slice(0, 8)}`,
      isArchived: false,
      googleDriveFolderId: null
    };
  }
}

// Create Card
router.post('/', async (req, res) => {
  try {
    const { columnId, title, description, priority, dueDate, coverColor, coverImage, icon, coverBanner, assigneeIds, labelIds } = req.body;
    const actorId = req.user!.id;

    let finalCoverImage = coverImage || null;
    if (coverImage && typeof coverImage === 'string' && coverImage.startsWith('data:')) {
      const parsed = parseBase64DataUrl(coverImage);
      if (parsed) {
        const ext = parsed.mimeType.includes('png') ? 'png' : 'jpg';
        const uploadRes = await handleFileUploadSmart({
          fileName: `cover-${Date.now()}.${ext}`,
          mimeType: parsed.mimeType,
          fileBuffer: parsed.buffer
        });
        finalCoverImage = uploadRes.fileUrl;
      }
    }

    const lastCard = await prisma.card.findFirst({
      where: { columnId },
      orderBy: { position: 'desc' }
    });
    const position = lastCard ? lastCard.position + 1000 : 1000;

    // Auto-assign the creator by default if no assignees specified
    const effectiveAssigneeIds = (assigneeIds && assigneeIds.length > 0)
      ? assigneeIds
      : [actorId];

    const card = await prisma.card.create({
      data: {
        columnId,
        title,
        description,
        priority: priority || Priority.MEDIUM,
        dueDate: dueDate ? new Date(dueDate) : null,
        coverColor: coverColor || null,
        coverImage: finalCoverImage,
        icon: icon || '📝',
        coverBanner: coverBanner || null,
        createdById: actorId,
        position,
        assignees: effectiveAssigneeIds.length > 0 ? {
          create: effectiveAssigneeIds.map((uid: string) => ({ userId: uid, type: 'ASSIGNEE' }))
        } : undefined,
        labels: labelIds && labelIds.length > 0 ? {
          create: labelIds.map((lid: string) => ({ labelId: lid }))
        } : undefined
      },
      include: {
        assignees: { include: { user: true } },
        labels: { include: { label: true } },
        checklists: { include: { items: true } },
        attachments: true,
        _count: { select: { comments: true, attachments: true } }
      }
    });

    await prisma.activityLog.create({
      data: {
        cardId: card.id,
        userId: actorId,
        actionType: 'CREATED_CARD',
        details: { title: card.title }
      }
    });

    try {
      notifyAgentOffice({
        agentId: 'cloud',
        status: 'CODING',
        task: `Created Card: ${card.title}`
      });
    } catch (agentErr) {
      console.warn('[AgentOffice Warning]:', agentErr);
    }

    if (card.assignees && card.assignees.length > 0) {
      for (const a of card.assignees) {
        if (a.user.id !== actorId) {
          sendNotification({
            userId: a.user.id,
            email: a.user.email,
            lineUserId: a.user.lineUserId || undefined,
            title: `New Task Assigned: "${card.title}"`,
            message: `You were assigned to "${card.title}". Priority: ${card.priority}`,
            cardId: card.id,
            actionType: 'ASSIGNED_USER'
          }).catch((notifyErr) => {
            console.warn('[SendNotification Warning]:', notifyErr?.message || notifyErr);
          });
        }
      }
    }

    emitRealtime(req, 'card:created', card);
    res.json(card);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Update Card
router.patch('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { title, description, priority, dueDate, coverColor, coverImage, icon, coverBanner, assigneeIds, assigneesData, labelIds, expectedUpdatedAt } = req.body;
    const actorId = req.user!.id;

    const existingCard = await prisma.card.findUnique({
      where: { id },
      include: { assignees: true }
    });

    if (!existingCard) return res.status(404).json({ error: 'Card not found' });

    // Optimistic locking check to prevent concurrent title/description overwrites
    if (expectedUpdatedAt && (title !== undefined || description !== undefined)) {
      const serverTs = existingCard.updatedAt.toISOString();
      if (serverTs !== String(expectedUpdatedAt)) {
        return res.status(409).json({
          error: 'การ์ดนี้ถูกแก้ไขโดยผู้อื่น กรุณารีเฟรชก่อนบันทึกเพื่อป้องกันข้อมูลทับกัน'
        });
      }
    }

    // Prepare deduplicated Stakeholders (Assignees, Report To, FYI)
    let recordsToCreate: Array<{ cardId: string; userId: string; type: string }> | null = null;
    if (assigneesData !== undefined || assigneeIds !== undefined) {
      const rawList: Array<{ cardId: string; userId: string; type: string }> = [];
      if (Array.isArray(assigneesData)) {
        for (const item of assigneesData) {
          const uid = typeof item === 'string' ? item : item?.userId;
          const type = typeof item === 'object' && item?.type ? item.type : 'ASSIGNEE';
          if (uid) rawList.push({ cardId: id, userId: uid, type });
        }
      } else if (Array.isArray(assigneeIds)) {
        for (const uid of assigneeIds) {
          if (uid) rawList.push({ cardId: id, userId: uid, type: 'ASSIGNEE' });
        }
      }
      const seen = new Set<string>();
      recordsToCreate = rawList.filter((r) => {
        const key = `${r.userId}:${r.type}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }

    const dedupedLabelIds: string[] | null = Array.isArray(labelIds)
      ? Array.from(new Set(labelIds.filter((lid: any) => typeof lid === 'string' && lid.length > 0)))
      : null;

    let finalCoverImage = coverImage !== undefined ? coverImage : undefined;
    let newDriveFolderId = existingCard.googleDriveFolderId;

    if (coverImage && typeof coverImage === 'string' && coverImage.startsWith('data:')) {
      const parsed = parseBase64DataUrl(coverImage);
      if (parsed) {
        const ctx = await getCardContext(id);
        const ext = parsed.mimeType.includes('png') ? 'png' : 'jpg';
        const uploadRes = await handleFileUploadSmart({
          fileName: `cover-${id}.${ext}`,
          mimeType: parsed.mimeType,
          fileBuffer: parsed.buffer,
          workspaceName: ctx.workspaceName,
          cardTitle: ctx.cardTitle,
          status: ctx.isArchived ? 'archived' : 'active',
          existingFolderId: ctx.googleDriveFolderId
        });
        finalCoverImage = uploadRes.fileUrl;
        if (uploadRes.cardFolderId) {
          newDriveFolderId = uploadRes.cardFolderId;
        }
      }
    }

    // If card title changed, automatically rename folder in Google Drive & Local Storage
    if (title && title.trim() !== existingCard.title.trim()) {
      try {
        const ctx = await getCardContext(id);
        const syncRes = await syncCardDriveFolder({
          workspaceName: ctx.workspaceName,
          oldTitle: existingCard.title,
          newTitle: title.trim(),
          status: existingCard.isArchived ? 'archived' : 'active',
          previousStatus: existingCard.isArchived ? 'archived' : 'active',
          existingFolderId: newDriveFolderId || ctx.googleDriveFolderId
        });
        if (syncRes.folderId) {
          newDriveFolderId = syncRes.folderId;
        }
      } catch (renameErr: any) {
        console.warn('[UpdateCard] Drive folder rename failed:', renameErr.message);
      }
    }

    const updated = await prisma.$transaction(async (tx) => {
      if (recordsToCreate !== null) {
        await tx.cardAssignee.deleteMany({ where: { cardId: id } });
        if (recordsToCreate.length > 0) {
          await tx.cardAssignee.createMany({ data: recordsToCreate });
        }
      }

      if (dedupedLabelIds !== null) {
        await tx.cardLabel.deleteMany({ where: { cardId: id } });
        if (dedupedLabelIds.length > 0) {
          await tx.cardLabel.createMany({
            data: dedupedLabelIds.map((lid: string) => ({ cardId: id, labelId: lid }))
          });
        }
      }

      return tx.card.update({
        where: { id },
        data: {
          title,
          description,
          priority: priority ? (priority as Priority) : undefined,
          dueDate: dueDate !== undefined ? (dueDate ? new Date(dueDate) : null) : undefined,
          coverColor: coverColor !== undefined ? coverColor : undefined,
          coverImage: finalCoverImage,
          icon: icon !== undefined ? icon : undefined,
          coverBanner: coverBanner !== undefined ? coverBanner : undefined,
          googleDriveFolderId: newDriveFolderId || undefined
        },
        include: {
          assignees: { include: { user: true } },
          labels: { include: { label: true } },
          checklists: { include: { items: true } },
          attachments: true,
          _count: { select: { comments: true, attachments: true } }
        }
      });
    });

    // Trigger notifications for newly added stakeholders after transaction commits
    if (recordsToCreate && recordsToCreate.length > 0) {
      const { sendStakeholderNotifications } = await import('../services/notificationService');
      for (const item of recordsToCreate) {
        const wasAlreadyAssigned = existingCard.assignees.some(
          (a) => a.userId === item.userId && a.type === item.type
        );
        if (!wasAlreadyAssigned && item.userId !== actorId) {
          sendStakeholderNotifications({
            cardId: id,
            actorUserId: actorId,
            type: item.type === 'REPORT_TO' ? 'REPORT_TO_ASSIGNED' : item.type === 'FYI' ? 'FYI_ASSIGNED' : 'COLUMN_MOVED',
            actionSummary: `คุณได้รับมอบหมายในงาน "${title || existingCard.title}"`
          });
        }
      }
    }

    await prisma.activityLog.create({
      data: {
        cardId: id,
        userId: actorId,
        actionType: 'UPDATED_CARD',
        details: { title: updated.title }
      }
    });

    emitRealtime(req, 'card:updated', updated);
    res.json(updated);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Toggle Archive / Restore Card
router.post('/:id/archive', async (req, res) => {
  try {
    const { id } = req.params;
    const { isArchived } = req.body;
    const actorId = req.user!.id;

    const targetStatus = isArchived !== undefined ? Boolean(isArchived) : true;
    const ctx = await getCardContext(id);

    // Auto-rename Google Drive & local disk folder (add/remove 📦 [Archived])
    let finalFolderId = ctx.googleDriveFolderId;
    try {
      const syncRes = await syncCardDriveFolder({
        workspaceName: ctx.workspaceName,
        oldTitle: ctx.cardTitle,
        newTitle: ctx.cardTitle,
        status: targetStatus ? 'archived' : 'active',
        previousStatus: ctx.isArchived ? 'archived' : 'active',
        existingFolderId: ctx.googleDriveFolderId
      });
      if (syncRes.folderId) {
        finalFolderId = syncRes.folderId;
      }
    } catch (syncErr: any) {
      console.warn('[ArchiveCard] Failed to sync drive folder name:', syncErr.message);
    }

    const updated = await prisma.card.update({
      where: { id },
      data: {
        isArchived: targetStatus,
        googleDriveFolderId: finalFolderId || undefined
      },
      include: {
        column: true,
        assignees: { include: { user: true } },
        labels: { include: { label: true } },
        checklists: { include: { items: true } },
        attachments: true
      }
    });

    await prisma.activityLog.create({
      data: {
        cardId: id,
        userId: actorId,
        actionType: targetStatus ? 'ARCHIVED_CARD' : 'RESTORED_CARD',
        details: { title: updated.title }
      }
    });

    emitRealtime(req, 'card:archived', { cardId: id, isArchived: targetStatus, updated });
    res.json(updated);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Move Card
router.post('/:id/move', async (req, res) => {
  try {
    const { id } = req.params;
    const { columnId, position } = req.body;
    const actorId = req.user!.id;

    const oldCard = await prisma.card.findUnique({
      where: { id },
      include: {
        column: {
          include: {
            board: {
              include: { workspace: true }
            }
          }
        },
        assignees: { include: { user: true } }
      }
    });

    if (!oldCard) return res.status(404).json({ error: 'Card not found' });

    // Option 1 Security: ALWAYS enforce permission from verified session user
    const isAdmin = req.user!.role === 'ADMIN';
    const isOwner = oldCard.column.board.workspace.ownerId === actorId;
    let isCreator = oldCard.createdById === actorId;

    // Fallback for legacy cards where createdById is NULL: check first activity log
    if (!isCreator && !oldCard.createdById) {
      const firstActivity = await prisma.activityLog.findFirst({
        where: { cardId: oldCard.id },
        orderBy: { createdAt: 'asc' }
      });
      if (firstActivity && firstActivity.userId === actorId) {
        isCreator = true;
        prisma.card.update({ where: { id: oldCard.id }, data: { createdById: actorId } }).catch(() => {});
      }
    }

    const isAssigned = oldCard.assignees.some((a) => a.userId === actorId);

    if (!isAdmin && !isOwner && !isCreator && !isAssigned) {
      return res.status(403).json({
        error: 'คุณไม่มีสิทธิ์ย้ายการ์ดนี้ (สามารถย้ายได้เฉพาะการ์ดที่ตนเองสร้างหรือได้รับมอบหมายเท่านั้น)'
      });
    }

    const targetColumn = await prisma.column.findUnique({
      where: { id: columnId },
      include: {
        board: {
          include: { workspace: true }
        }
      }
    });

    const isColumnChanged = oldCard.columnId !== columnId;
    const isCrossBoard = targetColumn && oldCard.column.boardId !== targetColumn.boardId;

    const updated = await prisma.card.update({
      where: { id },
      data: { columnId, position },
      include: {
        assignees: { include: { user: true } },
        labels: { include: { label: true } },
        checklists: { include: { items: true } },
        attachments: true,
        _count: { select: { comments: true, attachments: true } }
      }
    });

    // Re-index column card positions if gaps become too narrow to preserve exact sort order
    try {
      const colCards = await prisma.card.findMany({
        where: { columnId, isArchived: false },
        orderBy: [{ position: 'asc' }, { updatedAt: 'asc' }],
        select: { id: true, position: true }
      });
      let needsReindex = false;
      for (let i = 1; i < colCards.length; i++) {
        if (Math.abs(colCards[i].position - colCards[i - 1].position) < 0.001) {
          needsReindex = true;
          break;
        }
      }
      if (needsReindex) {
        await prisma.$transaction(
          colCards.map((c, idx) =>
            prisma.card.update({
              where: { id: c.id },
              data: { position: (idx + 1) * 1000 }
            })
          )
        );
      }
    } catch (reindexErr) {
      console.warn('[MoveCard Reindex Warning]:', reindexErr);
    }

    if (isColumnChanged && targetColumn) {
      const { sendStakeholderNotifications } = await import('../services/notificationService');

      if (isCrossBoard) {
        await prisma.activityLog.create({
          data: {
            cardId: id,
            userId: actorId,
            actionType: 'MOVED_BOARD',
            details: {
              fromBoard: oldCard.column.board.title,
              toBoard: targetColumn.board.title,
              fromColumn: oldCard.column.title,
              toColumn: targetColumn.title,
              fromWorkspace: oldCard.column.board.workspace.name,
              toWorkspace: targetColumn.board.workspace.name
            }
          }
        });

        const actionSummary = `📦 ย้ายการ์ดงานจากบอร์ด [${oldCard.column.board.title}] ไปยังบอร์ด [${targetColumn.board.title}] (คอลัมน์ [${targetColumn.title}])`;
        sendStakeholderNotifications({
          cardId: id,
          actorUserId: actorId,
          type: 'BOARD_MOVED',
          actionSummary
        });
      } else {
        await prisma.activityLog.create({
          data: {
            cardId: id,
            userId: actorId,
            actionType: 'MOVED_COLUMN',
            details: {
              fromColumn: oldCard.column.title,
              toColumn: targetColumn.title
            }
          }
        });

        const isDone = /done|เสร็จ|complete|finish|success/i.test(targetColumn.title);
        const isReview = /review|ตรวจ|อนุมัติ|approve/i.test(targetColumn.title);

        const actionSummary = isDone
          ? `🎉 การ์ดงานนี้ดำเนินการเสร็จสิ้นแล้ว (ย้ายไปยัง [${targetColumn.title}])`
          : isReview
          ? `🚀 ส่งตรวจงาน (ย้ายไปยัง [${targetColumn.title}])`
          : `ย้ายการ์ดงานจาก [${oldCard.column.title}] ไปยัง [${targetColumn.title}]`;

        sendStakeholderNotifications({
          cardId: id,
          actorUserId: actorId,
          type: 'COLUMN_MOVED',
          actionSummary
        });
      }
    }

    emitRealtime(req, 'card:moved', { cardId: id, columnId, position, updated });
    res.json(updated);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Batch Move Cards
router.post('/batch-move', async (req, res) => {
  try {
    const { cardIds, columnId, position } = req.body;
    const actorId = req.user!.id;

    if (!Array.isArray(cardIds) || cardIds.length === 0 || !columnId) {
      return res.status(400).json({ error: 'cardIds and columnId are required' });
    }

    const targetColumn = await prisma.column.findUnique({
      where: { id: columnId },
      include: {
        board: {
          include: { workspace: true }
        }
      }
    });

    if (!targetColumn) {
      return res.status(404).json({ error: 'Target column not found' });
    }

    const isAdmin = req.user!.role === 'ADMIN';

    const cards = await prisma.card.findMany({
      where: { id: { in: cardIds } },
      include: {
        column: {
          include: {
            board: {
              include: { workspace: true }
            }
          }
        },
        assignees: true
      }
    });

    // Query current min/max position in targetColumn to avoid duplicate positions
    const posAgg = await prisma.card.aggregate({
      where: { columnId, isArchived: false },
      _min: { position: true },
      _max: { position: true }
    });
    const minPos = posAgg._min.position ?? 1000;
    const maxPos = posAgg._max.position ?? 0;

    let movedCount = 0;
    const { sendStakeholderNotifications } = await import('../services/notificationService');

    for (const card of cards) {
      const isOwner = card.column.board.workspace.ownerId === actorId;
      let isCreator = card.createdById === actorId;

      if (!isCreator && !card.createdById) {
        const firstActivity = await prisma.activityLog.findFirst({
          where: { cardId: card.id },
          orderBy: { createdAt: 'asc' }
        });
        if (firstActivity && firstActivity.userId === actorId) {
          isCreator = true;
          prisma.card.update({ where: { id: card.id }, data: { createdById: actorId } }).catch(() => {});
        }
      }

      const isAssigned = card.assignees.some((a) => a.userId === actorId);

      if (!isAdmin && !isOwner && !isCreator && !isAssigned) {
        continue;
      }

      const isCrossBoard = card.column.boardId !== targetColumn.boardId;
      const cardPosition =
        position === 'top'
          ? minPos - (cards.length - movedCount) * 100
          : maxPos + (movedCount + 1) * 1000;

      await prisma.card.update({
        where: { id: card.id },
        data: { columnId, position: cardPosition }
      });

      movedCount++;

      if (isCrossBoard) {
        await prisma.activityLog.create({
          data: {
            cardId: card.id,
            userId: actorId,
            actionType: 'MOVED_BOARD',
            details: {
              fromBoard: card.column.board.title,
              toBoard: targetColumn.board.title,
              fromColumn: card.column.title,
              toColumn: targetColumn.title,
              fromWorkspace: card.column.board.workspace.name,
              toWorkspace: targetColumn.board.workspace.name
            }
          }
        });

        sendStakeholderNotifications({
          cardId: card.id,
          actorUserId: actorId,
          type: 'BOARD_MOVED',
          actionSummary: `📦 ย้ายการ์ดงานเป็นชุดจากบอร์ด [${card.column.board.title}] ไปยังบอร์ด [${targetColumn.board.title}] (คอลัมน์ [${targetColumn.title}])`
        });
      } else if (card.columnId !== columnId) {
        await prisma.activityLog.create({
          data: {
            cardId: card.id,
            userId: actorId,
            actionType: 'MOVED_COLUMN',
            details: {
              fromColumn: card.column.title,
              toColumn: targetColumn.title
            }
          }
        });
      }
    }

    if (cards.length > 0 && movedCount === 0) {
      return res.status(403).json({
        error: 'คุณไม่มีสิทธิ์ย้ายการ์ดที่เลือก (สามารถย้ายได้เฉพาะการ์ดที่ตนเองสร้างหรือได้รับมอบหมายเท่านั้น)',
        count: 0
      });
    }

    emitRealtime(req, 'cards:batch-moved', { cardIds, columnId });
    res.json({ success: true, count: movedCount, skippedCount: cards.length - movedCount });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Batch Archive Cards
router.post('/batch-archive', async (req, res) => {
  try {
    const { cardIds } = req.body;
    if (!Array.isArray(cardIds) || cardIds.length === 0) {
      return res.status(400).json({ error: 'cardIds are required' });
    }

    await prisma.card.updateMany({
      where: { id: { in: cardIds } },
      data: { isArchived: true }
    });

    // Background sync folder names for batch archived cards
    (async () => {
      for (const cid of cardIds) {
        try {
          const ctx = await getCardContext(cid);
          await syncCardDriveFolder({
            workspaceName: ctx.workspaceName,
            oldTitle: ctx.cardTitle,
            newTitle: ctx.cardTitle,
            status: 'archived',
            previousStatus: 'active',
            existingFolderId: ctx.googleDriveFolderId
          });
        } catch {}
      }
    })().catch(() => {});

    emitRealtime(req, 'cards:batch-archived', { cardIds });
    res.json({ success: true, count: cardIds.length });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Delete Card (Admin, Workspace Owner, Card Creator, or Assignee only)
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const actorId = req.user!.id;

    const existing = await prisma.card.findUnique({
      where: { id },
      include: {
        column: {
          include: {
            board: { include: { workspace: true } }
          }
        },
        assignees: true
      }
    });

    if (!existing) {
      return res.status(404).json({ error: 'Card not found' });
    }

    const isAdmin = req.user!.role === 'ADMIN';
    const isOwner = existing.column.board.workspace.ownerId === actorId;
    const isCreator = existing.createdById === actorId;
    const isAssigned = existing.assignees.some((a) => a.userId === actorId);

    if (!isAdmin && !isOwner && !isCreator && !isAssigned) {
      return res.status(403).json({
        error: 'คุณไม่มีสิทธิ์ลบการ์ดนี้ (ลบได้เฉพาะผู้สร้าง ผู้รับผิดชอบ เจ้าของ Workspace หรือ Admin เท่านั้น)'
      });
    }

    const ctx = await getCardContext(id);

    // Auto-rename Google Drive & local folder to 🗑️ [Deleted] so team knows it was removed
    try {
      await syncCardDriveFolder({
        workspaceName: ctx.workspaceName,
        oldTitle: ctx.cardTitle,
        newTitle: ctx.cardTitle,
        status: 'deleted',
        previousStatus: ctx.isArchived ? 'archived' : 'active',
        existingFolderId: ctx.googleDriveFolderId
      });
    } catch (syncErr: any) {
      console.warn('[DeleteCard] Failed to tag drive folder as deleted:', syncErr.message);
    }

    await prisma.card.delete({ where: { id } });
    emitRealtime(req, 'card:deleted', { cardId: id });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Get Card Details
router.get('/:id/details', async (req, res) => {
  try {
    const { id } = req.params;
    const card = await prisma.card.findUnique({
      where: { id },
      include: {
        column: {
          include: {
            board: {
              include: { workspace: true }
            }
          }
        },
        assignees: { include: { user: true } },
        labels: { include: { label: true } },
        checklists: {
          include: {
            items: { orderBy: { position: 'asc' } }
          },
          orderBy: { createdAt: 'asc' }
        },
        comments: {
          include: { user: true },
          orderBy: { createdAt: 'desc' }
        },
        activities: {
          include: { user: true },
          orderBy: { createdAt: 'desc' }
        },
        attachments: {
          orderBy: { createdAt: 'desc' }
        },
        createdBy: {
          select: { id: true, name: true, avatarUrl: true }
        }
      }
    });

    if (!card) return res.status(404).json({ error: 'Card not found' });
    res.json(card);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Add Comment
router.post('/:id/comments', async (req, res) => {
  try {
    const { id } = req.params;
    const { content, imageUrl, imageUrls } = req.body;
    const finalUserId = req.user!.id;

    const ctx = await getCardContext(id);

    // Collect images (support both imageUrl single string and imageUrls array, max 5)
    const rawImages: string[] = Array.isArray(imageUrls) && imageUrls.length > 0
      ? imageUrls.filter((u: any) => typeof u === 'string' && u.trim().length > 0)
      : (imageUrl ? [imageUrl] : []);
    const inputImages = rawImages.slice(0, 5);

    // Process all images through Google Drive / smart upload pipeline
    const finalUploadedImages: { displayUrl: string; driveLink?: string; mimeType: string; size: number; fileName: string }[] = [];
    for (let i = 0; i < inputImages.length; i++) {
      const img = inputImages[i];
      if (typeof img === 'string' && img.startsWith('data:')) {
        const parsed = parseBase64DataUrl(img);
        if (parsed) {
          const ext = parsed.mimeType.includes('png') ? 'png' : 'jpg';
          const dateTag = format(new Date(), 'yyyyMMdd-HHmmss');
          const suffix = inputImages.length > 1 ? `-${i + 1}` : '';
          const fileName = `comment-photo-${dateTag}${suffix}.${ext}`;
          
          const uploadRes = await handleFileUploadSmart({
            fileName,
            mimeType: parsed.mimeType,
            fileBuffer: parsed.buffer,
            workspaceName: ctx.workspaceName,
            cardTitle: ctx.cardTitle,
            status: ctx.isArchived ? 'archived' : 'active',
            existingFolderId: ctx.googleDriveFolderId
          });

          if (uploadRes.cardFolderId && uploadRes.cardFolderId !== ctx.googleDriveFolderId) {
            await prisma.card.update({
              where: { id },
              data: { googleDriveFolderId: uploadRes.cardFolderId }
            }).catch(() => {});
            ctx.googleDriveFolderId = uploadRes.cardFolderId;
          }

          finalUploadedImages.push({
            displayUrl: uploadRes.fileUrl,
            driveLink: uploadRes.driveWebViewLink,
            mimeType: parsed.mimeType,
            size: uploadRes.fileSize,
            fileName
          });
          continue;
        }
      }
      finalUploadedImages.push({
        displayUrl: img,
        mimeType: 'image/jpeg',
        size: 0,
        fileName: `comment-photo-${Date.now()}-${i + 1}.jpg`
      });
    }

    const displayUrls = finalUploadedImages.map((item) => item.displayUrl);
    let storedImageUrl: string | null = null;
    if (displayUrls.length === 1) {
      storedImageUrl = displayUrls[0];
    } else if (displayUrls.length > 1) {
      storedImageUrl = JSON.stringify(displayUrls);
    }

    const comment = await prisma.comment.create({
      data: {
        cardId: id,
        userId: finalUserId,
        content: content || '',
        imageUrl: storedImageUrl
      },
      include: { user: true }
    });

    // Auto-sync comment images to Card Attachments so they appear in the Photos Gallery
    for (let i = 0; i < finalUploadedImages.length; i++) {
      const item = finalUploadedImages[i];
      try {
        await prisma.attachment.create({
          data: {
            cardId: id,
            fileName: item.fileName,
            fileUrl: item.driveLink || item.displayUrl,
            fileType: item.mimeType,
            fileSize: item.size
          }
        });
      } catch (syncErr) {
        console.error('Failed to auto-sync comment photo to attachments:', syncErr);
      }
    }

    if (finalUserId) {
      await prisma.activityLog.create({
        data: {
          cardId: id,
          userId: finalUserId,
          actionType: 'ADDED_COMMENT',
          details: {
            preview: (content || '').slice(0, 50),
            hasImage: finalUploadedImages.length > 0,
            imageCount: finalUploadedImages.length
          }
        }
      });
    }

    // Trigger Smart Stakeholder Notifications (Assignees, Report To, FYI)
    const { sendStakeholderNotifications } = await import('../services/notificationService');
    sendStakeholderNotifications({
      cardId: id,
      actorUserId: finalUserId,
      type: 'COMMENT',
      comment: { content, imageUrl: displayUrls[0] || null }
    });

    emitRealtime(req, 'comment:added', { cardId: id, comment });
    res.json(comment);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Update/Edit Comment
router.patch('/:id/comments/:commentId', async (req, res) => {
  try {
    const { id, commentId } = req.params;
    const { content, imageUrls, imageUrl } = req.body;
    const actorId = req.user!.id;

    const ctx = await getCardContext(id);

    const hasText = typeof content === 'string' && content.trim().length > 0;
    const hasImages = (Array.isArray(imageUrls) && imageUrls.length > 0) || (typeof imageUrl === 'string' && imageUrl.trim().length > 0);

    if (!hasText && !hasImages && imageUrls === undefined && imageUrl === undefined) {
      return res.status(400).json({ error: 'Comment must have either text or image' });
    }

    const existingComment = await prisma.comment.findUnique({
      where: { id: commentId },
      include: { user: true }
    });

    if (!existingComment) {
      return res.status(404).json({ error: 'Comment not found' });
    }

    const isOwner = existingComment.userId === actorId;
    const isAdmin = req.user!.role === 'ADMIN';

    if (!isOwner && !isAdmin) {
      return res.status(403).json({ error: 'You do not have permission to edit this comment' });
    }

    const updateData: any = {
      content: (content || '').trim()
    };

    // If images were explicitly provided in request body
    if (imageUrls !== undefined || imageUrl !== undefined) {
      const rawImages: string[] = Array.isArray(imageUrls)
        ? imageUrls.filter((u: any) => typeof u === 'string' && u.trim().length > 0)
        : (imageUrl ? [imageUrl] : []);
      const inputImages = rawImages.slice(0, 5);

      const processedImages: { displayUrl: string; driveLink?: string; mimeType: string; size: number; fileName: string; isNew: boolean }[] = [];
      for (let i = 0; i < inputImages.length; i++) {
        const img = inputImages[i];
        if (typeof img === 'string' && img.startsWith('data:')) {
          const parsed = parseBase64DataUrl(img);
          if (parsed) {
            const ext = parsed.mimeType.includes('png') ? 'png' : 'jpg';
            const dateTag = format(new Date(), 'yyyyMMdd-HHmmss');
            const suffix = inputImages.length > 1 ? `-${i + 1}` : '';
            const fileName = `comment-photo-${dateTag}${suffix}.${ext}`;
            const uploadRes = await handleFileUploadSmart({
              fileName,
              mimeType: parsed.mimeType,
              fileBuffer: parsed.buffer,
              workspaceName: ctx.workspaceName,
              cardTitle: ctx.cardTitle,
              status: ctx.isArchived ? 'archived' : 'active',
              existingFolderId: ctx.googleDriveFolderId
            });

            if (uploadRes.cardFolderId && uploadRes.cardFolderId !== ctx.googleDriveFolderId) {
              await prisma.card.update({
                where: { id },
                data: { googleDriveFolderId: uploadRes.cardFolderId }
              }).catch(() => {});
              ctx.googleDriveFolderId = uploadRes.cardFolderId;
            }

            processedImages.push({
              displayUrl: uploadRes.fileUrl,
              driveLink: uploadRes.driveWebViewLink,
              mimeType: parsed.mimeType,
              size: uploadRes.fileSize,
              fileName,
              isNew: true
            });
            continue;
          }
        }
        processedImages.push({
          displayUrl: img,
          mimeType: 'image/jpeg',
          size: 0,
          fileName: `comment-photo-${Date.now()}-${i + 1}.jpg`,
          isNew: false
        });
      }

      const displayUrls = processedImages.map((item) => item.displayUrl);
      if (displayUrls.length === 0) {
        updateData.imageUrl = null;
      } else if (displayUrls.length === 1) {
        updateData.imageUrl = displayUrls[0];
      } else {
        updateData.imageUrl = JSON.stringify(displayUrls);
      }

      // Sync any brand new images to Attachments
      for (const item of processedImages) {
        if (item.isNew) {
          try {
            await prisma.attachment.create({
              data: {
                cardId: id,
                fileName: item.fileName,
                fileUrl: item.driveLink || item.displayUrl,
                fileType: item.mimeType,
                fileSize: item.size
              }
            });
          } catch (syncErr) {
            console.error('Failed to auto-sync edited comment photo to attachments:', syncErr);
          }
        }
      }
    }

    const updated = await prisma.comment.update({
      where: { id: commentId },
      data: updateData,
      include: { user: true }
    });

    await prisma.activityLog.create({
      data: {
        cardId: id,
        userId: actorId,
        actionType: 'EDITED_COMMENT',
        details: {
          preview: (content || '').slice(0, 50),
          hasImage: !!updated.imageUrl
        }
      }
    });

    emitRealtime(req, 'comment:updated', { cardId: id, comment: updated });
    res.json(updated);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Delete Comment
router.delete('/:id/comments/:commentId', async (req, res) => {
  try {
    const { id, commentId } = req.params;
    const actorId = req.user!.id;

    const existingComment = await prisma.comment.findUnique({
      where: { id: commentId },
      include: { user: true }
    });

    if (!existingComment) {
      return res.status(404).json({ error: 'Comment not found' });
    }

    const isOwner = existingComment.userId === actorId;
    const isAdmin = req.user!.role === 'ADMIN';

    if (!isOwner && !isAdmin) {
      return res.status(403).json({ error: 'You do not have permission to delete this comment' });
    }

    await prisma.comment.delete({ where: { id: commentId } });

    await prisma.activityLog.create({
      data: {
        cardId: id,
        userId: actorId,
        actionType: 'DELETED_COMMENT',
        details: { preview: (existingComment.content || '').slice(0, 50) }
      }
    });

    emitRealtime(req, 'comment:deleted', { cardId: id, commentId });
    res.json({ success: true, commentId });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ================= ATTACHMENTS CRUD =================

// Get or create Google Drive folder for this specific card (Hierarchy: EFL-Trello > Workspace > Card)
router.get('/:id/drive-folder', async (req, res) => {
  try {
    const { id } = req.params;
    const ctx = await getCardContext(id);
    const folderInfo = await ensureHierarchicalDriveFolder(
      ctx.workspaceName,
      ctx.cardTitle,
      ctx.isArchived ? 'archived' : 'active',
      ctx.googleDriveFolderId
    );
    const rootFolderId = process.env.GOOGLE_DRIVE_FOLDER_ID || '1N1tclaApps6k8gmz-1SIbBWacOAW-T1D';
    const folderId = folderInfo?.cardFolderId || folderInfo?.targetFolderId || rootFolderId;
    const folderUrl = folderInfo?.cardFolderLink || `https://drive.google.com/drive/folders/${folderId}`;

    if (folderInfo?.cardFolderId && folderInfo.cardFolderId !== ctx.googleDriveFolderId) {
      await prisma.card.update({
        where: { id },
        data: { googleDriveFolderId: folderInfo.cardFolderId }
      }).catch(() => {});
    }

    res.json({
      success: true,
      workspaceName: ctx.workspaceName,
      cardTitle: ctx.cardTitle,
      isArchived: ctx.isArchived,
      folderId,
      folderUrl
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Add Attachment (Files, PDFs, Images, Documents, Google Drive)
router.post('/:id/attachments', async (req, res) => {
  try {
    const { id } = req.params;
    const { fileName, fileUrl, fileType, fileSize } = req.body;
    const actorId = req.user!.id;

    if (!fileName || !fileUrl) {
      return res.status(400).json({ error: 'fileName and fileUrl are required' });
    }

    const dangerousExtensions = [
      '.exe', '.bat', '.cmd', '.ps1', '.vbs', '.sh', '.msi', '.dll', '.scr',
      '.html', '.htm', '.svg', '.js', '.mjs', '.cjs', '.php', '.jsp', '.asp', '.aspx'
    ];
    const fileExt = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.')).toLowerCase() : '';
    if (dangerousExtensions.includes(fileExt)) {
      return res.status(400).json({ error: 'ไม่อนุญาตให้อัปโหลดไฟล์ประเภทนี้ เพื่อความปลอดภัยของระบบ' });
    }

    const ctx = await getCardContext(id);

    let finalFileUrl = fileUrl;
    let finalFileType = fileType || 'application/octet-stream';
    let finalFileSize = fileSize || 0;

    // If file is uploaded as Base64 data URL, upload via smart Google Drive uploader (with safe fallback)
    if (fileUrl.startsWith('data:')) {
      const parsed = parseBase64DataUrl(fileUrl);
      if (parsed) {
        const uploadRes = await handleFileUploadSmart({
          fileName: fileName,
          mimeType: fileType || parsed.mimeType,
          fileBuffer: parsed.buffer,
          workspaceName: ctx.workspaceName,
          cardTitle: ctx.cardTitle,
          status: ctx.isArchived ? 'archived' : 'active',
          existingFolderId: ctx.googleDriveFolderId
        });
        finalFileUrl = uploadRes.driveWebViewLink || uploadRes.fileUrl;
        finalFileType = uploadRes.fileType;
        finalFileSize = uploadRes.fileSize;

        if (uploadRes.cardFolderId && uploadRes.cardFolderId !== ctx.googleDriveFolderId) {
          await prisma.card.update({
            where: { id },
            data: { googleDriveFolderId: uploadRes.cardFolderId }
          }).catch(() => {});
          ctx.googleDriveFolderId = uploadRes.cardFolderId;
        }
      }
    }

    const attachment = await prisma.attachment.create({
      data: {
        cardId: id,
        fileName,
        fileUrl: finalFileUrl,
        fileType: finalFileType,
        fileSize: finalFileSize
      }
    });

    await prisma.activityLog.create({
      data: {
        cardId: id,
        userId: actorId,
        actionType: 'ADDED_ATTACHMENT',
        details: { fileName: attachment.fileName, isGoogleDrive: finalFileUrl.includes('drive.google.com') }
      }
    });

    emitRealtime(req, 'attachment:created', { cardId: id, attachment });
    res.json(attachment);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Delete Attachment
router.delete('/:id/attachments/:attachmentId', async (req, res) => {
  try {
    const { id, attachmentId } = req.params;

    await prisma.attachment.delete({ where: { id: attachmentId } });

    emitRealtime(req, 'attachment:deleted', { cardId: id, attachmentId });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// View / Download Attachment by ID (Universal across all cards)
const serveAttachment = async (req: any, res: any, isDownload: boolean) => {
  try {
    const { attachmentId } = req.params;
    const attachment = await prisma.attachment.findUnique({
      where: { id: attachmentId }
    });

    if (!attachment) {
      return res.status(404).json({ error: 'Attachment not found' });
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (attachment.fileUrl.startsWith('data:')) {
      const matches = attachment.fileUrl.match(/^data:([A-Za-z-+\/0-9.]+);base64,(.+)$/);
      if (matches && matches.length === 3) {
        const mime = matches[1];
        const buffer = Buffer.from(matches[2], 'base64');
        const forceAttachment = isDownload || /html|svg|javascript/i.test(mime);
        res.setHeader('Content-Type', mime);
        res.setHeader(
          'Content-Disposition',
          `${forceAttachment ? 'attachment' : 'inline'}; filename="${encodeURIComponent(attachment.fileName)}"`
        );
        return res.send(buffer);
      }
    }

    // Check if attachment is a Google Drive file or URL
    const driveFileId = extractDriveFileId(attachment.fileUrl);
    if (driveFileId) {
      const fileData = await getDriveFileStream(driveFileId);
      if (fileData) {
        const mime = fileData.mimeType || attachment.fileType || 'application/octet-stream';
        const forceAttachment = isDownload || /html|svg|javascript/i.test(mime);
        res.setHeader('Content-Type', mime);
        if (fileData.size) {
          res.setHeader('Content-Length', fileData.size);
        }
        res.setHeader(
          'Content-Disposition',
          `${forceAttachment ? 'attachment' : 'inline'}; filename="${encodeURIComponent(attachment.fileName || fileData.name)}"`
        );
        res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
        return fileData.stream.pipe(res);
      }
    }

    if (
      attachment.fileUrl.startsWith('https://') ||
      attachment.fileUrl.startsWith('http://') ||
      attachment.fileUrl.startsWith('/uploads/')
    ) {
      return res.redirect(attachment.fileUrl);
    }

    return res.status(400).json({ error: 'Invalid attachment URL' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

router.get('/attachments/:attachmentId', (req, res) => serveAttachment(req, res, false));
router.get('/attachments/:attachmentId/view', (req, res) => serveAttachment(req, res, false));
router.get('/attachments/:attachmentId/download', (req, res) => serveAttachment(req, res, true));

// ================= CHECKLISTS CRUD =================

// Create Checklist
router.post('/:id/checklists', async (req, res) => {
  try {
    const { id } = req.params;
    const { title } = req.body;
    const actorId = req.user!.id;

    const checklist = await prisma.checklist.create({
      data: {
        cardId: id,
        title: (title || 'Checklist').trim()
      },
      include: { items: true }
    });

    await prisma.activityLog.create({
      data: {
        cardId: id,
        userId: actorId,
        actionType: 'ADDED_CHECKLIST',
        details: { title: checklist.title }
      }
    });

    emitRealtime(req, 'checklist:created', { cardId: id, checklist });
    res.json(checklist);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Delete Checklist
router.delete('/:id/checklists/:checklistId', async (req, res) => {
  try {
    const { id, checklistId } = req.params;

    await prisma.checklistItem.deleteMany({ where: { checklistId } });
    await prisma.checklist.delete({ where: { id: checklistId } });

    emitRealtime(req, 'checklist:deleted', { cardId: id, checklistId });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Add Item to Checklist
router.post('/:id/checklists/:checklistId/items', async (req, res) => {
  try {
    const { id, checklistId } = req.params;
    const { content } = req.body;

    if (!content) return res.status(400).json({ error: 'content is required' });

    const lastItem = await prisma.checklistItem.findFirst({
      where: { checklistId },
      orderBy: { position: 'desc' }
    });
    const position = lastItem ? lastItem.position + 1000 : 1000;

    const item = await prisma.checklistItem.create({
      data: {
        checklistId,
        content: content.trim(),
        position
      }
    });

    emitRealtime(req, 'checklist_item:created', { cardId: id, checklistId, item });
    res.json(item);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Update Checklist Item (toggle checkbox or rename content)
router.patch('/:id/checklists/:checklistId/items/:itemId', async (req, res) => {
  try {
    const { id, checklistId, itemId } = req.params;
    const { isCompleted, content, dueDate } = req.body;

    const updateData: any = {};
    if (content !== undefined) updateData.content = content.trim();
    if (isCompleted !== undefined) {
      updateData.isCompleted = Boolean(isCompleted);
      updateData.completedAt = Boolean(isCompleted) ? new Date() : null;
    }
    if (dueDate !== undefined) {
      updateData.dueDate = dueDate ? new Date(dueDate) : null;
    }

    const item = await prisma.checklistItem.update({
      where: { id: itemId },
      data: updateData
    });

    emitRealtime(req, 'checklist_item:updated', { cardId: id, checklistId, item });
    res.json(item);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Delete Checklist Item
router.delete('/:id/checklists/:checklistId/items/:itemId', async (req, res) => {
  try {
    const { id, checklistId, itemId } = req.params;

    await prisma.checklistItem.delete({ where: { id: itemId } });

    emitRealtime(req, 'checklist_item:deleted', { cardId: id, checklistId, itemId });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
