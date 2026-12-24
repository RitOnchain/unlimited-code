/** A slim pill at the top of the window while a long job runs: importing a repo, reading dropped files, packing a zip. */
import { ui } from '../../state/store';

export function BusyStrip() {
  const job = ui.busy.value;
  if (!job) return null;
  const known = job.total > 0;
  const share = known ? Math.min(1, Math.max(0, job.done / job.total)) : 0;
  return (
    <div class="shell-busy" role="status" aria-live="polite">
      <div class="shell-busy-pill">
        <span class="shell-busy-text">{job.text}</span>
        {known ? <span class="shell-busy-count">{Math.round(share * 100)}%</span> : null}
        <div class={`shell-busy-bar${known ? '' : ' unknown'}`} role="progressbar" aria-label={job.text} aria-valuemin={0} aria-valuemax={known ? job.total : undefined} aria-valuenow={known ? Math.min(job.done, job.total) : undefined}>
          <i style={known ? { width: `${(share * 100).toFixed(1)}%` } : undefined} />
        </div>
      </div>
    </div>
  );
}
