import { useEffect, useState } from "react";
import { z } from "zod";
import {
  designSchema,
  type Design,
  type Saved,
  type Unit,
  type User,
} from "@shared/cartonStudio/shared";

export type Session = {
  initialGrid?: Design;
  packInfo?: import("@shared/cartonStudio/shipping").PackInfo;
  saved: Saved | null;
  design: Design;
  unit: Unit;
  dirty: boolean;
  history?: boolean;
};
const record = z.object({
  design: designSchema,
  unit: z.enum(["in", "mm"]),
  id: z.string().min(1).optional(),
  revision: z.number().int().positive().optional(),
  timestamp: z.number(),
});
export type Recovery = z.infer<typeof record> & { key: string };

function readDrafts(prefix: string) {
  const result: Recovery[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      try {
        const data = record.parse(
          JSON.parse(localStorage.getItem(key) ?? "null"),
        );
        result.push({ ...data, key });
      } catch {
        /* Ignore individual damaged entries. */
      }
    }
  } catch {
    /* Legacy recovery is optional when storage is disabled. */
  }
  return result.sort((a, b) => b.timestamp - a.timestamp);
}

// Recover pre-existing local drafts without writing new unsaved work or search attempts.
export function useDrafts(user: User, work?: Session) {
  const prefix =
    "printershero.carton.draft.v1." + user.orgId + "." + user.id + ".";
  const [key, setKey] = useState(() => prefix + crypto.randomUUID());
  const [backlog, setBacklog] = useState(() =>
    user.role === "viewer" ? [] : readDrafts(prefix),
  );
  const [show, setShow] = useState(true);
  const [storageIssue, setIssue] = useState(false);
  const [written, setWritten] = useState(false);
  const warn = () => setIssue(true);

  useEffect(() => {
    if (!work?.dirty || user.role === "viewer") return;
    const warnOnExit = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener("beforeunload", warnOnExit);
    return () => window.removeEventListener("beforeunload", warnOnExit);
  }, [key, work, user.role]);

  function clear() {
    if (!written) return;
    try {
      localStorage.removeItem(key);
      setWritten(false);
    } catch {
      warn();
    }
  }

  function remove(draft: Recovery, resume = false) {
    if (resume) {
      clear();
      setKey(draft.key);
      setWritten(true);
    } else {
      try {
        localStorage.removeItem(draft.key);
      } catch {
        warn();
      }
    }
    setBacklog((current) => current.filter((d) => d.key !== draft.key));
    setShow(!resume);
  }

  return {
    pending: backlog.length > 0,
    draft: show ? backlog[0] : undefined,
    setShow,
    remove,
    clear,
    storageIssue,
    dismiss: () => setIssue(false),
  };
}
