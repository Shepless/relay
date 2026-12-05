import type { UsageRow } from '../shared/contracts/usage';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (n: number) => String(n).padStart(2, '0');

/** How long from now until `at`, for example "in 5 days 23 h", "in 3 h 20 min", "in 12 min"; "now" once it is due. */
function fromNow(at: number, now: number): string {
  const minutes = Math.round((at - now) / 60000);
  if (minutes <= 0) {
    return 'now';
  }
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days) {
    return `in ${days} day${days === 1 ? '' : 's'}${hours ? ` ${hours} h` : ''}`;
  }
  return hours ? `in ${hours} h${rest ? ` ${rest} min` : ''}` : `in ${rest} min`;
}

/**
 * One usage limit as Lead's `ai_tools` list words it: "Weekly limit 32%", and when its reset is known, when it starts
 * again in the server's time zone and how long from now, as the Subscriptions page shows it.
 */
export function limitSaid(limit: Pick<UsageRow, 'label' | 'usedPercent' | 'resetsAt'>, now = Date.now()): string {
  const used = `${limit.label} ${Math.round(limit.usedPercent)}%`;
  if (!limit.resetsAt) {
    return used;
  }
  const at = new Date(limit.resetsAt);
  const when = `${WEEKDAYS[at.getDay()]} ${at.getDate()} ${MONTHS[at.getMonth()]} ${two(at.getHours())}:${two(at.getMinutes())}`;
  return `${used}, starts again ${when} (${fromNow(limit.resetsAt, now)})`;
}
