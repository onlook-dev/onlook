import { useAnimationVisibility } from '../../perf/useAnimationVisibility.js';
import './gallery.css';

export function ArtifactLoading({ label }: { label?: string }): React.JSX.Element {
  const ref = useAnimationVisibility<HTMLDivElement>();
  return <div ref={ref} className="artifact-page-loading" role={label === undefined ? undefined : 'status'} aria-label={label} aria-hidden={label === undefined ? true : undefined} />;
}
