// Inch coordinates, bottom-left origin. Assembly is independent of board name.
// These presets reproduce two flat samples. Verify folded clearances on real stock.
export type CenterJointSettings = {
  baseLengthExtra: number;
  baseWidthExtra: number;
  endWallExtra: number;
  coverWallExtra: number;
  endReturn: number;
  endInset: number;
  shoulderRise: number;
  shoulderRun: number;
  jointGap: number;
  dust: null | { reach: number; recess: number };
};

export const referenceWithoutDust: CenterJointSettings = {
  baseLengthExtra: 0.125,
  baseWidthExtra: 0.125,
  endWallExtra: 0.125,
  coverWallExtra: 0.25,
  endReturn: 2,
  endInset: 0.0625,
  shoulderRise: 0,
  shoulderRun: 0,
  jointGap: 0,
  dust: null,
};

export const referenceWithDust: CenterJointSettings = {
  ...referenceWithoutDust,
  shoulderRise: 0.125,
  shoulderRun: 0.0625,
  dust: { reach: 5, recess: 0.0625 },
};

export const titanSample = {
  baseSpanExtra: 0.125,
  lidSpanIncrease: 0.3125,
  baseWallExtra: 0.0625,
  lidWallExtra: 0.1875,
  tabSetback: 0.125,
  tabTaper: 0.0625,
  cornerRadius: 0.0625,
};
