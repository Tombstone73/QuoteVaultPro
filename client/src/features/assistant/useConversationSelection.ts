import { useEffect } from "react";

export function useConversationSelection(scope: { userId: string; organizationId: string } | undefined, conversations: readonly {id: string}[] | undefined, selected: string | null, select: (id: string) => void) {
  const key = scope && `printershero:assistant:conversation:${JSON.stringify([scope.userId, scope.organizationId])}`;
  useEffect(() => {
    if (!conversations?.length) return;
    let remembered: string | null = null;
    if (key) {
      try {
        if (selected && conversations.some(row => row.id === selected)) window.sessionStorage.setItem(key, selected);
        else if (!selected) remembered = window.sessionStorage.getItem(key);
      } catch { /* Tab storage is optional. */ }
    }
    // The stored ID is only a preference, never authority to open a conversation.
    if (!selected) select(conversations.find(row => row.id === remembered)?.id ?? conversations[0].id);
  }, [conversations, key, selected, select]);
}
