/**
 * One pixel budget for every generated video (user decision 2026-10-27): about 1 megapixel with a 768 px short side, so 9:16 is 768x1344, 16:9 is 1344x768 and 1:1 is
 * 1024x1024 (all stride-32 aligned and within the 2% aspect rule). The `sample` is generated at the final quality, so an approved sample IS the final: there is no second,
 * larger generation. Kept in its own module so the planner and the graph validators can share it without importing each other.
 */
export const VIDEO_PIXEL_TARGET = 768 * 1344;
export const VIDEO_PIXEL_TOLERANCE = 0.08;
/** Whether a frame size is inside the shared budget (about 1MP, +-8%); the one test every sampling-size check of the platform uses. */
export const withinVideoPixelBudget = (width: number, height: number): boolean => Math.abs(width * height / VIDEO_PIXEL_TARGET - 1) <= VIDEO_PIXEL_TOLERANCE + 1e-12;
