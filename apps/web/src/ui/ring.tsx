/** The prototype's score ring: a circle filled to `percent`, the number in the middle. */
export function Ring({ percent }: { percent: number }) {
  const r = 40;
  const c = 2 * Math.PI * r;
  return (
    <svg class="ring" viewBox="0 0 100 100" role="img" aria-label={`${percent}%`}>
      <circle cx="50" cy="50" r={r} fill="none" stroke="var(--line)" stroke-width="10" />
      <circle
        cx="50"
        cy="50"
        r={r}
        fill="none"
        stroke="var(--purple)"
        stroke-width="10"
        stroke-linecap="round"
        stroke-dasharray={`${(c * percent) / 100} ${c}`}
        transform="rotate(-90 50 50)"
      />
      <text x="50" y="56" text-anchor="middle" font-size="20">
        {percent}%
      </text>
    </svg>
  );
}
