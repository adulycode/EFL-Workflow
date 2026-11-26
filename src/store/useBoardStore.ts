import { create } from 'zustand';
import { Board, Column, Card, Label, Priority, ViewMode } from '../types';
import { useAuthStore } from './useAuthStore';

export type DueDateFilterStatus = 'ALL' | 'OVERDUE' | 'TODAY' | 'THIS_WEEK' | 'NO_DATE';
export type { ViewMode };

export interface FilterState {
  searchQuery: string;
  selectedLabelId: string | null;
  selectedPriority: Priority | 'ALL';
  selectedAssigneeId: string | null;
  selectedDueDateStatus: DueDateFilterStatus;
  onlyMyTasks: boolean;
}

interface BoardState {
  board: Board | null;
  labels: Label[];
  archivedCards: Card[];
  activeCard: Card | null;
  selectedCardId: string | null;
  filters: FilterState;
  viewMode: ViewMode;
  isLoading: boolean;

  setBoard: (board: Board) => void;
  setActiveCard: (card: Card | null) => void;
  setSelectedCardId: (id: string | null) => void;
  setViewMode: (mode: ViewMode) => void;
  setFilters: (filters: Partial<FilterState>) => void;
  resetFilters: () => void;
  initLandingPreferences: (userId: string) => void;
  fetchBoard: (workspaceId?: string, boardId?: string) => Promise<void>;
  fetchArchivedCards: () => Promise<void>;

  // Column Operations
  createColumn: (boardId: string, title: string) => Promise<void>;
  updateColumn: (columnId: string, data: string | { title?: string; autoArchiveDays?: number }) => Promise<void>;
  deleteColumn: (columnId: string) => Promise<void>;
  moveColumn: (columnId: string, direction: 'left' | 'right' | 'first' | 'last') => Promise<void>;
  reorderColumns: (startIndex: number, endIndex: number) => Promise<void>;

  // Card Operations
  createCard: (columnId: string, title: string, priority?: Priority) => Promise<void>;
  moveCard: (cardId: string, sourceColId: string, destColId: string, newIndex: number) => Promise<void>;
  moveCardToBoard: (cardId: string, destColumnId: string, destPosition?: 'top' | 'bottom') => Promise<boolean>;
  batchMoveCards: (cardIds: string[], destColumnId: string, destPosition?: 'top' | 'bottom') => Promise<number>;
  batchArchiveCards: (cardIds: string[]) => Promise<number>;
  updateCard: (cardId: string, updates: Partial<Card> & { assigneeIds?: string[]; labelIds?: string[]; assigneesData?: Array<{ userId: string; type: string }> }) => Promise<void>;
  deleteCard: (cardId: string) => Promise<void>;
  archiveCard: (cardId: string) => Promise<void>;
  restoreCard: (cardId: string) => Promise<void>;
  addComment: (cardId: string, content: string, imageUrl?: string | string[], userId?: string, imageUrls?: string[]) => Promise<void>;
  updateComment: (cardId: string, commentId: string, content: string, userId?: string, imageUrls?: string[]) => Promise<boolean>;
  deleteComment: (cardId: string, commentId: string, userId?: string) => Promise<boolean>;

  // Attachment Operations
  addAttachment: (cardId: string, data: { fileName: string; fileUrl: string; fileType?: string; fileSize?: number; userId?: string }) => Promise<void>;
  deleteAttachment: (cardId: string, attachmentId: string) => Promise<void>;

  // Board Operations
  updateBoard: (boardId: string, data: { title?: string; description?: string; icon?: string; background?: string }) => Promise<void>;
  deleteBoard: (boardId: string) => Promise<void>;

  // Label Operations
  createLabel: (name: string, colorBg: string, colorText: string) => Promise<void>;
  updateLabel: (labelId: string, data: { name?: string; colorBg?: string; colorText?: string }) => Promise<void>;
  deleteLabel: (labelId: string) => Promise<void>;
}

const DEFAULT_FILTERS: FilterState = {
  searchQuery: '',
  selectedLabelId: null,
  selectedPriority: 'ALL',
  selectedAssigneeId: null,
  selectedDueDateStatus: 'ALL',
  onlyMyTasks: false
};

export const useBoardStore = create<BoardState>((set, get) => ({
  board: null,
  labels: [],
  archivedCards: [],
  activeCard: null,
  selectedCardId: null,
  filters: DEFAULT_FILTERS,
  viewMode: 'board',
  isLoading: false,

  setBoard: (board) => set({ board }),
  setActiveCard: (card) => set({ activeCard: card }),
  setSelectedCardId: (id) => set({ selectedCardId: id }),
  setViewMode: (viewMode) => {
    set({ viewMode });
    try {
      const saved = localStorage.getItem('efl_sso_user');
      if (saved) {
        const u = JSON.parse(saved);
        if (u?.id) {
          localStorage.setItem(`efl_last_active_view_${u.id}`, viewMode);
        }
      }
    } catch (e) {}
  },
  setFilters: (filters) => set((state) => ({ filters: { ...state.filters, ...filters } })),
  resetFilters: () => set({ filters: DEFAULT_FILTERS }),

  initLandingPreferences: (userId: string) => {
    if (!userId) return;
    try {
      const prefView = localStorage.getItem(`efl_pref_landing_view_${userId}`) || 'LAST_VISITED';
      let targetView: ViewMode = 'board';

      if (prefView === 'LAST_VISITED') {
        const lastActiveView = localStorage.getItem(`efl_last_active_view_${userId}`) as ViewMode;
        if (lastActiveView && ['board', 'table', 'calendar', 'overview'].includes(lastActiveView)) {
          targetView = lastActiveView;
        }
      } else if (['board', 'table', 'calendar', 'overview'].includes(prefView)) {
        targetView = prefView as ViewMode;
      }

      const prefFilter = localStorage.getItem(`efl_pref_landing_filter_${userId}`) || 'DEFAULT';
      const onlyMyTasks = prefFilter === 'MY_TASKS';

      set((state) => ({
        viewMode: targetView,
        filters: {
          ...state.filters,
          onlyMyTasks: onlyMyTasks || state.filters.onlyMyTasks
        }
      }));
    } catch (e) {
      console.error('Failed to init landing preferences:', e);
    }
  },

  fetchBoard: async (workspaceId?: string, boardId?: string) => {
    try {
      const currentBoard = get().board;
      if (!currentBoard) {
        set({ isLoading: true });
      }

      const targetWsId = workspaceId || currentBoard?.workspaceId;
      const targetBoardId = boardId || (workspaceId && workspaceId !== currentBoard?.workspaceId ? undefined : currentBoard?.id);

      let url = '/api/boards';
      const params = new URLSearchParams();
      if (targetBoardId) {
        params.append('boardId', targetBoardId);
      }
      if (targetWsId) {
        params.append('workspaceId', targetWsId);
      }
      params.append('_t', Date.now().toString());
      url += `?${params.toString()}`;

      const res = await fetch(url, {
        headers: {
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache'
        }
      });
      if (res.ok) {
        const data = await res.json();
        set({ board: data.board, labels: data.labels, isLoading: false });
        if (data.board) {
          get().fetchArchivedCards();
        }
      } else {
        set({ isLoading: false });
      }
    } catch (err) {
      console.error('Failed to fetch board:', err);
      set({ isLoading: false });
    }
  },

  fetchArchivedCards: async () => {
    const board = get().board;
    if (!board) return;
    try {
      const res = await fetch(`/api/boards/${board.id}/archived`);
      if (res.ok) {
        const data = await res.json();
        set({ archivedCards: data });
      }
    } catch (err) {
      console.error('Failed to fetch archived cards:', err);
    }
  },

  // Column Actions
  createColumn: async (boardId: string, title: string) => {
    try {
      const res = await fetch('/api/boards/columns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ boardId, title })
      });
      if (res.ok) {
        get().fetchBoard();
      }
    } catch (err) {
      console.error('Failed to create column:', err);
    }
  },

  updateColumn: async (columnId: string, data: string | { title?: string; autoArchiveDays?: number }) => {
    try {
      const payload = typeof data === 'string' ? { title: data } : data;
      const res = await fetch(`/api/boards/columns/${columnId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (res.ok) {
        get().fetchBoard();
      }
    } catch (err) {
      console.error('Failed to update column:', err);
    }
  },

  deleteColumn: async (columnId: string) => {
    try {
      const res = await fetch(`/api/boards/columns/${columnId}`, {
        method: 'DELETE'
      });
      if (res.ok) {
        get().fetchBoard();
      }
    } catch (err) {
      console.error('Failed to delete column:', err);
    }
  },

  moveColumn: async (columnId: string, direction: 'left' | 'right' | 'first' | 'last') => {
    const currentBoard = get().board;
    if (!currentBoard) return;

    const cols = [...currentBoard.columns];
    const currentIndex = cols.findIndex((c) => c.id === columnId);
    if (currentIndex === -1) return;

    let newIndex = currentIndex;
    if (direction === 'left') {
      newIndex = Math.max(0, currentIndex - 1);
    } else if (direction === 'right') {
      newIndex = Math.min(cols.length - 1, currentIndex + 1);
    } else if (direction === 'first') {
      newIndex = 0;
    } else if (direction === 'last') {
      newIndex = cols.length - 1;
    }

    if (newIndex === currentIndex) return;

    return get().reorderColumns(currentIndex, newIndex);
  },

  reorderColumns: async (startIndex: number, endIndex: number) => {
    const currentBoard = get().board;
    if (!currentBoard || startIndex === endIndex) return;

    const cols = [...currentBoard.columns];
    const [movedCol] = cols.splice(startIndex, 1);
    cols.splice(endIndex, 0, movedCol);

    const updatedCols = cols.map((col, idx) => ({
      ...col,
      position: (idx + 1) * 1000
    }));

    // Optimistic state update
    set({
      board: {
        ...currentBoard,
        columns: updatedCols
      }
    });

    try {
      const res = await fetch('/api/boards/columns/reorder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ columnIds: updatedCols.map((c) => c.id) })
      });
      if (!res.ok) throw new Error('Failed to reorder columns on server');
    } catch (err) {
      console.error('Failed to reorder columns:', err);
      get().fetchBoard();
    }
  },

  createCard: async (columnId: string, title: string, priority: Priority = 'MEDIUM') => {
    const currentUserId = useAuthStore.getState().currentUser?.id;
    try {
      const res = await fetch('/api/cards', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ columnId, title, priority, userId: currentUserId })
      });
      if (res.ok) {
        const newCard = await res.json();
        // Optimistically add the new card into the local column immediately
        set((state) => {
          if (!state.board) return state;
          const updatedColumns = state.board.columns.map((col) => {
            if (col.id === columnId) {
              const exists = col.cards.some((c) => c.id === newCard.id);
              if (exists) return col;
              return {
                ...col,
                cards: [...col.cards, newCard]
              };
            }
            return col;
          });
          return {
            board: {
              ...state.board,
              columns: updatedColumns
            }
          };
        });

        // Background sync to ensure all relations (board, checklists, labels) are 100% verified
        const currentBoard = get().board;
        await get().fetchBoard(currentBoard?.workspaceId, currentBoard?.id);
      }
    } catch (err) {
      console.error('Failed to create card:', err);
    }
  },

  moveCardToBoard: async (cardId, destColumnId, destPosition = 'bottom') => {
    const currentUserId = useAuthStore.getState().currentUser?.id;
    try {
      const res = await fetch(`/api/cards/${cardId}/move`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          columnId: destColumnId,
          position: destPosition === 'top' ? 100 : 999999,
          userId: currentUserId
        })
      });

      if (res.ok) {
        await get().fetchBoard();
        return true;
      } else {
        const data = await res.json();
        throw new Error(data.error || 'Failed to move card');
      }
    } catch (err) {
      console.error('Failed to move card to board:', err);
      throw err;
    }
  },

  batchMoveCards: async (cardIds, destColumnId, destPosition = 'bottom') => {
    const currentUserId = useAuthStore.getState().currentUser?.id;
    try {
      const res = await fetch('/api/cards/batch-move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cardIds,
          columnId: destColumnId,
          position: destPosition,
          userId: currentUserId
        })
      });

      if (res.ok) {
        const data = await res.json();
        await get().fetchBoard();
        return data.count || cardIds.length;
      } else {
        const data = await res.json();
        throw new Error(data.error || 'Failed to batch move cards');
      }
    } catch (err) {
      console.error('Failed to batch move cards:', err);
      throw err;
    }
  },

  batchArchiveCards: async (cardIds) => {
    const currentUserId = useAuthStore.getState().currentUser?.id;
    try {
      const res = await fetch('/api/cards/batch-archive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cardIds,
          userId: currentUserId
        })
      });

      if (res.ok) {
        const data = await res.json();
        await get().fetchBoard();
        return data.count || cardIds.length;
      } else {
        const data = await res.json();
        throw new Error(data.error || 'Failed to batch archive cards');
      }
    } catch (err) {
      console.error('Failed to batch archive cards:', err);
      throw err;
    }
  },

  moveCard: async (cardId, sourceColId, destColId, newIndex) => {
    const currentBoard = get().board;
    if (!currentBoard) return;

    const clonedColumns = currentBoard.columns.map((col) => ({
      ...col,
      cards: [...col.cards]
    }));

    const sourceCol = clonedColumns.find((c) => c.id === sourceColId);
    const destCol = clonedColumns.find((c) => c.id === destColId);
    if (!sourceCol || !destCol) return;

    const cardIndex = sourceCol.cards.findIndex((c) => c.id === cardId);
    if (cardIndex === -1) return;

    const [movedCard] = sourceCol.cards.splice(cardIndex, 1);
    movedCard.columnId = destColId;
    destCol.cards.splice(newIndex, 0, movedCard);

    const prevCard = destCol.cards[newIndex - 1];
    const nextCard = destCol.cards[newIndex + 1];
    let position = 1000;

    if (!prevCard && !nextCard) position = 1000;
    else if (!prevCard) position = (nextCard?.position || 1000) / 2;
    else if (!nextCard) position = prevCard.position + 1000;
    else position = (prevCard.position + nextCard.position) / 2;

    movedCard.position = position;

    set({ board: { ...currentBoard, columns: clonedColumns } });

    try {
      const currentUserId = useAuthStore.getState().currentUser?.id;
      const res = await fetch(`/api/cards/${cardId}/move`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ columnId: destColId, position, userId: currentUserId })
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        set({ board: currentBoard });
        console.error('Move rejected by server:', errData.error || res.status);
        if (errData?.error) {
          alert(errData.error);
        }
      }
    } catch (err) {
      console.error('Failed to persist move:', err);
      set({ board: currentBoard });
    }
  },

  updateCard: async (cardId, updates) => {
    try {
      // Optimistically update card in local store
      set((state) => {
        if (!state.board) return state;
        const updatedColumns = state.board.columns.map((col) => ({
          ...col,
          cards: col.cards.map((c) => (c.id === cardId ? { ...c, ...updates } : c))
        }));
        return {
          board: {
            ...state.board,
            columns: updatedColumns
          }
        };
      });

      const res = await fetch(`/api/cards/${cardId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates)
      });
      if (res.ok) {
        const currentBoard = get().board;
        await get().fetchBoard(currentBoard?.workspaceId, currentBoard?.id);
      }
    } catch (err) {
      console.error('Failed to update card:', err);
    }
  },

  deleteCard: async (cardId) => {
    try {
      // Optimistically remove card from local store
      set((state) => {
        if (!state.board) return state;
        const updatedColumns = state.board.columns.map((col) => ({
          ...col,
          cards: col.cards.filter((c) => c.id !== cardId)
        }));
        return {
          selectedCardId: state.selectedCardId === cardId ? null : state.selectedCardId,
          board: {
            ...state.board,
            columns: updatedColumns
          }
        };
      });

      const res = await fetch(`/api/cards/${cardId}`, { method: 'DELETE' });
      if (res.ok) {
        const currentBoard = get().board;
        await get().fetchBoard(currentBoard?.workspaceId, currentBoard?.id);
        get().fetchArchivedCards();
      }
    } catch (err) {
      console.error('Failed to delete card:', err);
    }
  },

  archiveCard: async (cardId) => {
    try {
      // Optimistically remove card from active columns
      set((state) => {
        if (!state.board) return state;
        const updatedColumns = state.board.columns.map((col) => ({
          ...col,
          cards: col.cards.filter((c) => c.id !== cardId)
        }));
        return {
          selectedCardId: state.selectedCardId === cardId ? null : state.selectedCardId,
          board: {
            ...state.board,
            columns: updatedColumns
          }
        };
      });

      const res = await fetch(`/api/cards/${cardId}/archive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isArchived: true })
      });
      if (res.ok) {
        const currentBoard = get().board;
        await get().fetchBoard(currentBoard?.workspaceId, currentBoard?.id);
        get().fetchArchivedCards();
      }
    } catch (err) {
      console.error('Failed to archive card:', err);
    }
  },

  restoreCard: async (cardId) => {
    try {
      const res = await fetch(`/api/cards/${cardId}/archive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isArchived: false })
      });
      if (res.ok) {
        get().fetchBoard();
        get().fetchArchivedCards();
      }
    } catch (err) {
      console.error('Failed to restore card:', err);
    }
  },

  addComment: async (cardId, content, imageUrl, userId, imageUrls) => {
    try {
      const finalImageUrls = imageUrls || (Array.isArray(imageUrl) ? imageUrl : (imageUrl ? [imageUrl] : undefined));
      const firstImageUrl = Array.isArray(imageUrl) ? imageUrl[0] : (typeof imageUrl === 'string' ? imageUrl : undefined);
      const res = await fetch(`/api/cards/${cardId}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content,
          imageUrl: firstImageUrl,
          imageUrls: finalImageUrls,
          userId
        })
      });
      if (res.ok) {
        get().fetchBoard();
      }
    } catch (err) {
      console.error('Failed to add comment:', err);
    }
  },

  updateComment: async (cardId, commentId, content, userId, imageUrls) => {
    try {
      const res = await fetch(`/api/cards/${cardId}/comments/${commentId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, userId, imageUrls })
      });
      if (res.ok) {
        get().fetchBoard();
        return true;
      }
      return false;
    } catch (err) {
      console.error('Failed to update comment:', err);
      return false;
    }
  },

  deleteComment: async (cardId, commentId, userId) => {
    try {
      const res = await fetch(`/api/cards/${cardId}/comments/${commentId}?userId=${encodeURIComponent(userId || '')}`, {
        method: 'DELETE'
      });
      if (res.ok) {
        get().fetchBoard();
        return true;
      }
      return false;
    } catch (err) {
      console.error('Failed to delete comment:', err);
      return false;
    }
  },

  // Attachments Actions
  addAttachment: async (cardId, data) => {
    try {
      const res = await fetch(`/api/cards/${cardId}/attachments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
      });
      if (res.ok) {
        get().fetchBoard();
      }
    } catch (err) {
      console.error('Failed to add attachment:', err);
    }
  },

  deleteAttachment: async (cardId, attachmentId) => {
    try {
      const res = await fetch(`/api/cards/${cardId}/attachments/${attachmentId}`, {
        method: 'DELETE'
      });
      if (res.ok) {
        get().fetchBoard();
      }
    } catch (err) {
      console.error('Failed to delete attachment:', err);
    }
  },

  // Labels Actions
  createLabel: async (name, colorBg, colorText) => {
    try {
      const res = await fetch('/api/boards/labels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, colorBg, colorText })
      });
      if (res.ok) {
        get().fetchBoard();
      }
    } catch (err) {
      console.error('Failed to create label:', err);
    }
  },

  updateLabel: async (labelId, data) => {
    try {
      const res = await fetch(`/api/boards/labels/${labelId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
      });
      if (res.ok) {
        get().fetchBoard();
      }
    } catch (err) {
      console.error('Failed to update label:', err);
    }
  },

  // Board Operations
  updateBoard: async (boardId, data) => {
    try {
      const res = await fetch(`/api/boards/${boardId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
      });
      if (res.ok) {
        const updated = await res.json();
        set((state) => ({
          board: state.board?.id === boardId ? { ...state.board, ...updated } : state.board
        }));
      }
    } catch (err) {
      console.error('Failed to update board:', err);
    }
  },

  deleteBoard: async (boardId) => {
    try {
      const res = await fetch(`/api/boards/${boardId}`, {
        method: 'DELETE'
      });
      if (res.ok) {
        get().fetchBoard();
      }
    } catch (err) {
      console.error('Failed to delete board:', err);
    }
  },

  deleteLabel: async (labelId) => {
    try {
      const res = await fetch(`/api/boards/labels/${labelId}`, {
        method: 'DELETE'
      });
      if (res.ok) {
        get().fetchBoard();
      }
    } catch (err) {
      console.error('Failed to delete label:', err);
    }
  }
}));
