import { findBoxes } from "@shared/cartonStudio/finder/search";
import type { Request } from "@shared/cartonStudio/finder/inputs";
self.onmessage = ({ data }: MessageEvent<Request>) => {
  try {
    const start = performance.now();
    const result = findBoxes(data, (status) => self.postMessage({ status }));
    self.postMessage({ result, elapsed: performance.now() - start });
  } catch (err) {
    self.postMessage({
      error:
        err instanceof Error ? err.message : "Could not evaluate this product.",
    });
  }
};
