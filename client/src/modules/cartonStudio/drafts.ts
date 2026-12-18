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
    /* Report unavailable storage on first edit. */
  }
  return result.sort((a, b) => b.timestamp - a.timestamp);
}

// Keep each editor's unsaved work separate from other tabs. Only local parameters
// are cached. Recovery reloads the immutable base revision under the current session.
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
    try {
      // Keep the last recoverable input while an operator clears a field.
      if (designSchema.safeParse(work.design).success) {
        const data = {
          design: work.design,
          id: work.saved?.id,
          revision: work.saved?.revision,
          unit: work.unit,
          timestamp: Date.now(),
        };
        localStorage.setItem(key, JSON.stringify(data));
        setWritten(true);
      }
    } catch {
      warn();
    }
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
