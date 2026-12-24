/** The creator's follow link: a small pill with the profile picture and the X mark. Shown on the welcome screen and in the top bar. */
import { APP_NAME } from '../../contracts';
import { CREATOR_HANDLE, CREATOR_PICTURE, FOLLOW_URL } from '../creator';
import './follow.css';

export function FollowPill() {
  return (
    <a
      class="shell-follow"
      href={FOLLOW_URL}
      target="_blank"
      rel="noopener noreferrer"
      title={`${APP_NAME} is built by ${CREATOR_HANDLE}. Follow on X for more open-source tools like this`}
      aria-label={`Creator of ${APP_NAME}: follow ${CREATOR_HANDLE} on X (opens in a new tab)`}
    >
      <img src={CREATOR_PICTURE} width={24} height={24} alt="" decoding="async" />
      <span class="shell-follow-tag">Creator</span>
      <span class="shell-follow-text">
        Follow <span class="shell-follow-handle">{CREATOR_HANDLE}</span>
      </span>
      <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
        <path fill="currentColor" d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
      </svg>
    </a>
  );
}
