import { evaluatePlans } from "@shared/cartonStudio/finder/compare";
import type { Request } from "@shared/cartonStudio/finder/inputs";
self.onmessage = ({
  data,
}: MessageEvent<{ input: Request; compare: boolean }>) => {
  try {
    const start = performance.now();
    const result = evaluatePlans(data.input, data.compare, (status) =>
      self.postMessage({ status }),
    );
    self.postMessage({ result, elapsed: performance.now() - start });
  } catch (err) {
    self.postMessage({
      error:
        err instanceof Error ? err.message : "Could not evaluate this product.",
    });
  }
};
