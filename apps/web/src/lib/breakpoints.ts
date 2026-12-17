/**
 * Unified responsive breakpoints shared across CSS and TypeScript.
 *   < 640px   : mobile handset
 *   640-1023  : tablet / large handset landscape
 *   1024-1279 : laptop (desktop rail visible, single-pane mailbox)
 *   >= 1280px : wide desktop (desktop rail + 2-pane split mailbox)
 */
export const BP_SM = 640;
export const BP_LG = 1024;
export const BP_XL = 1280;

export const MQ_MOBILE = `(max-width: ${BP_SM - 1}px)`;
export const MQ_BELOW_DESKTOP = `(max-width: ${BP_LG - 1}px)`;
export const MQ_DESKTOP = `(min-width: ${BP_LG}px)`;
export const MQ_SPLIT_PANE = `(min-width: ${BP_XL}px)`;
