/**
 * Who made this app, and where to follow them.
 * The picture is imported, not fetched by address, so the build puts it inside the page: it shows in the hosted
 * site, in the self-hosted one and in the single-file build opened straight from disk.
 */
import picture from '../assets/creator.webp';

export const CREATOR_HANDLE = '@RitOnchain';
export const CREATOR_PICTURE: string = picture;
export const FOLLOW_URL = 'https://x.com/intent/follow?screen_name=RitOnchain';
