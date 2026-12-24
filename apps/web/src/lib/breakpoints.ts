/**
 * Unified responsive breakpoints shared across CSS and TypeScript.
 *   < 640px  : mobile handset
 *   640-819  : tablet / compact landscape (mobile topbar + drawer)
 *   820-899  : compact desktop (frameless Command Sidebar + single-pane)
 *   >= 900px : full 3-column Meridian spatial workspace (Sidebar + Stream + Reader)
 */
export const BP_SM = 640;
export const BP_LG = 820;
export const BP_XL = 900;

export const MQ_MOBILE = `(max-width: ${BP_SM - 1}px)`;
export const MQ_BELOW_DESKTOP = `(max-width: ${BP_LG - 1}px)`;
export const MQ_DESKTOP = `(min-width: ${BP_LG}px)`;
export const MQ_SPLIT_PANE = `(min-width: ${BP_XL}px)`;
