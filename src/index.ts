/** Package entry: the default export is the `WorldDefinition`. */
import { BILI_VIDEO_PRO } from './definition.ts';

export default BILI_VIDEO_PRO;

export { BILI_VIDEO_PRO };
export { BILI_VIDEO_PRO_DEFAULTS, BILI_VIDEO_PRO_CONFIG_GROUP, BILI_VIDEO_PRO_ID } from './config.ts';
export type { BiliVideoProConfigSection } from './config.ts';
export { BiliVideoProWorld, type BiliVideoProWorldOptions } from './world.ts';
export { BILI_VIDEO_PRO_TOOL_DECLS } from './tools.ts';
