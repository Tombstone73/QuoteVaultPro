import { optimize } from "@shared/cartonStudio/optimizer/plan";
import type { Design, Optimization } from "@shared/cartonStudio/shared";
self.onmessage = ({
  data,
}: MessageEvent<{ design: Design; settings: Optimization }>) => {
  try {
    const start = performance.now();
    const result = optimize(data.design, data.settings);
    self.postMessage({ result, ms: performance.now() - start });
  } catch (e) {
    self.postMessage({
      message: e instanceof Error ? e.message : "Unable to nest.",
    });
  }
};
