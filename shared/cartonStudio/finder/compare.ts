import type { Request } from "./inputs";
import { findBoxes, type Result } from "./search";

export type Plans = { selected: Result; flat?: Result; flatWarning?: string };
export function evaluatePlans(
  input: Request,
  compare: boolean,
  progress?: (s: string) => void,
): Plans {
  const selected = findBoxes(input, progress);
  if (!compare || !input.configuration) return { selected };
  if (!input.thickness)
    return {
      selected,
      flatWarning:
        "Flat comparison needs original material thickness. Packed measurements apply only to the selected configuration.",
    };
  // Same run, rates, constraints and piece mass. Never apply folded stack
  // measurements or bulge to a flat control.
  const flat = findBoxes(
    {
      ...input,
      configuration: undefined,
      measured: undefined,
      sample: undefined,
    },
    progress && ((s) => progress("Flat comparison · " + s)),
  );
  return { selected, flat };
}
