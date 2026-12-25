// EDS serves authored media (media_<hash>) under any folder and ignores the extension, so a path like
// /scripts/media_<hash>.js would return a gated image or video. Never treat such a path as code.
export const MEDIA_SEGMENT = /(^|\/)media_/i;

const CODE_FILE = /^\/(libs|blocks|scripts|styles)(\/[a-zA-Z0-9_.-]+)+\.(js|css)$/;

export function isCodeAsset(pathname) {
  return CODE_FILE.test(pathname) && !MEDIA_SEGMENT.test(pathname);
}
