import { createContext, forwardRef, useContext, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPath, type LinkProps } from "react-router-dom";
import { WorkspaceLink } from "@/contexts/WorkspaceContext";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { isWorkspaceShellPath } from "./workspacePersistence";

export const WorkspaceLinkPathContext = createContext(isWorkspaceShellPath);
const OpenWorkspaceLinkContext = createContext<((path: string) => void) | null>(null);

export const NewWorkspaceLink = forwardRef<HTMLAnchorElement, Omit<LinkProps, "to"> & { to: string }>(
  ({ to, onClick, ...props }, ref) => {
    const openWorkspaceLink = useContext(OpenWorkspaceLinkContext);
    return <WorkspaceLink {...props} ref={ref} to={to} onClick={event => {
      onClick?.(event);
      if (openWorkspaceLink && !event.defaultPrevented && event.button === 0 &&
          !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && !props.target) {
        event.preventDefault();
        openWorkspaceLink(to);
      }
    }} />;
  },
);
NewWorkspaceLink.displayName = "NewWorkspaceLink";

function workspaceLink(event: MouseEvent<HTMLDivElement>, matchesWorkspace: (path: string) => boolean) {
  if (event.defaultPrevented || !(event.target instanceof Element)) return;
  const anchor = event.target.closest<HTMLAnchorElement>("a[href]");
  if (!anchor || !event.currentTarget.contains(anchor) || anchor.target || anchor.hasAttribute("download") ||
      anchor.relList.contains("external") || anchor.getAttribute("aria-disabled") === "true" ||
      anchor.getAttribute("role") === "button") return;
  const href = anchor.getAttribute("href");
  if (!href || href.startsWith("#")) return;
  const url = new URL(anchor.href, window.location.href);
  if (url.origin !== window.location.origin || !matchesWorkspace(url.pathname) ||
      !/^\/(?:[\w%-]+\/)*[\w%-]+\/?$/.test(url.pathname)) return;
  if (url.hash && url.pathname === window.location.pathname && url.search === window.location.search) return;
  return { anchor, path: createPath(url) };
}

/** Handle workspace links inside the staff shell. Browser links elsewhere keep their own events. */
export function WorkspaceLinkActions({ children, navigate, openInNewTab }: {
  children: ReactNode;
  navigate: (path: string) => void;
  openInNewTab: (path: string) => void;
}) {
  const matchesWorkspace = useContext(WorkspaceLinkPathContext);
  const [menu, setMenu] = useState<{ path: string; x: number; y: number } | null>(null);
  const contextLink = useRef<HTMLAnchorElement | null>(null);
  const openModified = (event: MouseEvent<HTMLDivElement>) => {
    const link = workspaceLink(event, matchesWorkspace);
    if (!link || event.shiftKey || event.altKey) return;
    event.preventDefault();
    event.stopPropagation();
    openInNewTab(link.path);
  };
  return <OpenWorkspaceLinkContext.Provider value={openInNewTab}><div className="contents"
    onClickCapture={event => {
      if (event.button === 0 && (event.ctrlKey || event.metaKey)) openModified(event);
    }}
    onAuxClick={event => {
      if (event.button === 1) openModified(event);
    }}
    onClick={event => {
      // Plain anchors also share the owner. React Router and Wouter links
      // already prevent the default and have supplied their navigation state.
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = workspaceLink(event, matchesWorkspace);
      if (!link) return;
      event.preventDefault();
      navigate(link.path);
    }}
    onContextMenu={event => {
      const link = workspaceLink(event, matchesWorkspace);
      if (!link || event.shiftKey) return;
      const rect = link.anchor.getBoundingClientRect();
      event.preventDefault();
      contextLink.current = link.anchor;
      setMenu({ path: link.path, x: event.clientX || rect.left, y: event.clientY || rect.bottom });
    }}>
    {children}
    <DropdownMenu open={menu !== null} onOpenChange={open => { if (!open) setMenu(null); }} modal={false}>
      <DropdownMenuTrigger asChild>
        <span aria-hidden="true" className="pointer-events-none fixed size-px" style={{ left: menu?.x, top: menu?.y }} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" onCloseAutoFocus={event => {
        event.preventDefault();
        contextLink.current?.focus({ preventScroll: true });
      }}>
        <DropdownMenuItem onSelect={() => { if (menu) openInNewTab(menu.path); }}>Open in New Workspace Tab</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </div></OpenWorkspaceLinkContext.Provider>;
}
