import "./controls.css";
import { useWorkspaceDom } from "@/contexts/WorkspaceContext";
import { useEffect, useRef, type ReactNode } from "react";
import { X, AlertCircle, LoaderCircle } from "lucide-react";

export function Modal({
  title,
  children,
  close,
  wide = false,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  wide?: boolean;
}) {
  const { active } = useWorkspaceDom();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!active) return;
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, [active]);
  return (
    <dialog
      className={"ui-modal ui-surface" + (wide ? " ui-wide" : "")}
      ref={dialog}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <header>
        <h2>{title}</h2>
        <button
          type="button"
          aria-label="Close"
          onClick={close}
          className="ui-icon"
        >
          <X />
        </button>
      </header>
      <section>{children}</section>
    </dialog>
  );
}

export function Failure({ message }: { message: string }) {
  return (
    <div role="alert" className="ui-error">
      <AlertCircle size={17} />
      {message}
    </div>
  );
}

export function Loading() {
  return (
    <div className="ui-centered" role="status">
      <LoaderCircle className="animate-spin" size={20} />
      Loading…
    </div>
  );
}

export const messageOf = (reason: unknown) =>
  reason instanceof Error
    ? reason.message
    : "Something went wrong. Please try again.";
