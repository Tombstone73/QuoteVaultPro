import { useState } from "react";
import { Unlink2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { User } from "@shared/cartonStudio/shared";
import { useAssociation, type PackagingLink } from "./orderData";

export function Unlink({ link, user }: { link: PackagingLink; user: User }) {
  const [confirming, setConfirming] = useState(false);
  const action = useAssociation(user);
  const target = link.orderNumber ? "order " + link.orderNumber : link.customer;
  if (!confirming)
    return (
      <Button
        type="button"
        variant="outline"
        size="icon"
        className="h-8 w-8 shrink-0"
        aria-label={`Unlink ${link.number} revision ${link.revision} from ${target}`}
        title="Remove link"
        onClick={() => setConfirming(true)}
      >
        <Unlink2 />
      </Button>
    );
  return (
    <div className="flex flex-wrap justify-end gap-1">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={action.isPending}
        onClick={() => {
          action.reset();
          setConfirming(false);
        }}
      >
        Cancel
      </Button>
      <Button
        type="button"
        size="sm"
        variant="destructive"
        disabled={action.isPending}
        onClick={() => action.mutate({ remove: link })}
      >
        Remove link
      </Button>
      {action.error && (
        <span role="alert" className="text-xs text-destructive">
          {action.error.message}
        </span>
      )}
    </div>
  );
}
