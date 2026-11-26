import { useEffect } from 'react';
import { io } from 'socket.io-client';
import { useBoardStore } from '../store/useBoardStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { useAuthStore } from '../store/useAuthStore';

export const useSocketRealtime = () => {
  const fetchBoard = useBoardStore((s) => s.fetchBoard);
  const fetchWorkspaces = useWorkspaceStore((s) => s.fetchWorkspaces);
  const fetchUsers = useAuthStore((s) => s.fetchUsers);
  const currentUserId = useAuthStore((s) => s.currentUser?.id);

  useEffect(() => {
    if (!currentUserId) return;

    const socket = io('/', {
      transports: ['websocket', 'polling'],
      withCredentials: true
    });

    socket.on('connect', () => {
      console.log('[Socket.io Client] Connected to Realtime WebSocket');
    });

    socket.on('card:created', (newCard) => {
      if (newCard) {
        const currentBoard = useBoardStore.getState().board;
        if (currentBoard) {
          const belongsToBoard = currentBoard.columns.some((c) => c.id === newCard.columnId);
          if (belongsToBoard) {
            useBoardStore.setState((state) => {
              if (!state.board) return state;
              const updatedCols = state.board.columns.map((col) => {
                if (col.id === newCard.columnId) {
                  if (col.cards.some((c) => c.id === newCard.id)) return col;
                  return { ...col, cards: [...col.cards, newCard] };
                }
                return col;
              });
              return { board: { ...state.board, columns: updatedCols } };
            });
          }
        }
      }
      fetchBoard();
    });
    socket.on('card:updated', (data) => {
      fetchBoard();
      window.dispatchEvent(new CustomEvent('realtime:card_updated', { detail: data }));
    });
    socket.on('card:moved', () => fetchBoard());
    socket.on('card:deleted', () => fetchBoard());

    // Column Real-time Events
    socket.on('columns:reordered', () => fetchBoard());
    socket.on('column:created', () => fetchBoard());
    socket.on('column:updated', () => fetchBoard());
    socket.on('column:deleted', () => fetchBoard());
    socket.on('comment:added', (data) => {
      fetchBoard();
      window.dispatchEvent(new CustomEvent('realtime:comment_added', { detail: data }));
    });
    socket.on('comment:created', (data) => {
      fetchBoard();
      window.dispatchEvent(new CustomEvent('realtime:comment_added', { detail: data }));
    });

    socket.on('workspace:created', () => fetchWorkspaces());
    socket.on('workspace:member_added', () => fetchWorkspaces());
    socket.on('workspace:member_removed', () => fetchWorkspaces());

    // User Real-time Events from Central SSO
    socket.on('user:created', () => fetchUsers());
    socket.on('user:updated', () => fetchUsers());
    socket.on('users:synced', () => fetchUsers());

    return () => {
      socket.disconnect();
    };
  }, [currentUserId, fetchBoard, fetchWorkspaces, fetchUsers]);
};
