import * as React from "react";
import { cn } from "@/lib/utils";

interface PageProps extends React.ComponentPropsWithoutRef<"div"> {
  maxWidth?: "default" | "full";
}

export function Page({ children, className, maxWidth = "default", ...props }: PageProps) {
  return (
    <div
      {...props}
      data-workspace-page={maxWidth}
      className={cn(
        "w-full mx-auto min-w-0 px-4 py-6 sm:px-6 lg:px-8",
        maxWidth === "default" && "max-w-[1800px]",
        maxWidth === "full" && "max-w-none",
        className
      )}
    >
      {children}
    </div>
  );
}
