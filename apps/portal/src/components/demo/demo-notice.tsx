// Label shown on the public demo pages: it says whether the numbers are sample
// data or the demo tenant's real data.
export function DemoNotice({ sample }: { sample: boolean }) {
  return (
    <p role="note" className="rounded-control border border-border bg-accent-soft px-3 py-2 text-sm font-medium text-accent-text">
      {sample ? "Sample data, not real traffic." : "Public demo: this is Stellytics measuring its own site."}
    </p>
  );
}
