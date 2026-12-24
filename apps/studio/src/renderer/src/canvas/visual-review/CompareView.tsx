import type { VisualReviewRegion } from '@studio/events';
import { t } from '@studio/i18n';
import { pictureUrl, type EvidenceImages, type EvidencePicture } from './evidence.js';

export type CompareMode = 'side' | 'overlay' | 'difference' | 'wipe';

export interface CompareViewProps {
  mode: CompareMode;
  images: EvidenceImages;
  frameName: string;
  imageSize: { width: number; height: number } | null;
  baselineTime: string;
  currentTime: string;
  regions: readonly VisualReviewRegion[];
  selectedRegion: number | null;
  onSelectRegion: (index: number | null) => void;
  wipe: number;
  overlay: number;
}

function RegionBoxes({ regions, imageSize, selected, onSelect }: {
  regions: readonly VisualReviewRegion[];
  imageSize: { width: number; height: number } | null;
  selected: number | null;
  onSelect: (index: number | null) => void;
}): React.JSX.Element | null {
  if (imageSize === null || regions.length === 0) return null;
  return (
    <>
      {regions.map((region, index) => (
        <button
          key={`${String(region.x)}-${String(region.y)}-${String(index)}`}
          type="button"
          className="visual-review-region"
          data-selected={selected === index}
          style={{
            left: `${String((region.x / imageSize.width) * 100)}%`,
            top: `${String((region.y / imageSize.height) * 100)}%`,
            width: `${String((region.width / imageSize.width) * 100)}%`,
            height: `${String((region.height / imageSize.height) * 100)}%`,
          }}
          aria-label={t('visualReview.region.item', { index: index + 1, width: region.width, height: region.height, changed: region.changedPixels })}
          aria-pressed={selected === index}
          onClick={() => { onSelect(selected === index ? null : index); }}
        />
      ))}
    </>
  );
}

/** A picture, its arrival, or an honest failure: a missing image is never drawn as an empty box. */
function Shot({ picture, alt, className }: { picture: EvidencePicture; alt: string; className?: string }): React.JSX.Element | null {
  const url = pictureUrl(picture);
  if (picture.phase === 'failed') {
    return (
      <span className="visual-review-missing">
        <span>{t('visualReview.image.failed')}</span>
        <span className="visual-review-missing-what">{alt}</span>
      </span>
    );
  }
  if (url === null) return null;
  return <img className={className ?? ''} src={url} alt={alt} draggable={false} />;
}

/** The picture at its own aspect inside a fixed room, so a mode change never moves the controls above it. */
function fit(image: { width: number; height: number } | null, maxWidth: number, maxHeight: number): React.CSSProperties {
  if (image === null) return { maxWidth: '100%' };
  const scale = Math.min(maxWidth / image.width, maxHeight / image.height, 1);
  return { width: Math.round(image.width * scale), height: Math.round(image.height * scale) };
}

/** One picture with its caption, the unit of the side-by-side mode. */
function Figure({ picture, alt, caption, box }: { picture: EvidencePicture; alt: string; caption: string; box: React.CSSProperties }): React.JSX.Element {
  return (
    <figure className="visual-review-figure">
      <div className="visual-review-frame-shot" style={box}>
        <Shot picture={picture} alt={alt} />
      </div>
      <figcaption>{caption}</figcaption>
    </figure>
  );
}

export function CompareView(props: CompareViewProps): React.JSX.Element {
  const { mode, images, frameName, imageSize, regions, selectedRegion, onSelectRegion } = props;
  const baselineAlt = t('visualReview.image.baseline', { frame: frameName, time: props.baselineTime });
  const currentAlt = t('visualReview.image.current', { frame: frameName, time: props.currentTime });
  const diffAlt = t('visualReview.image.diff', { frame: frameName });
  const boxes = <RegionBoxes regions={regions} imageSize={imageSize} selected={selectedRegion} onSelect={onSelectRegion} />;

  if (mode === 'side') {
    return (
      <div className="visual-review-side" data-testid="visual-review-side">
        <Figure picture={images.baseline} alt={baselineAlt} caption={t('visualReview.label.baseline')} box={fit(imageSize, 428, 352)} />
        <Figure picture={images.current} alt={currentAlt} caption={t('visualReview.label.current')} box={fit(imageSize, 428, 352)} />
      </div>
    );
  }

  const shotBox = fit(imageSize, 880, 352);

  if (mode === 'difference') {
    const shown = images.diff.phase === 'ready' ? images.diff : images.current;
    return (
      <div className="visual-review-stage" data-testid="visual-review-difference">
        <div className="visual-review-stack" style={shotBox}>
          <Shot picture={shown} alt={images.diff.phase === 'ready' ? diffAlt : currentAlt} />
          {images.diff.phase === 'ready' ? boxes : null}
        </div>
      </div>
    );
  }

  if (mode === 'overlay') {
    return (
      <div className="visual-review-stage" data-testid="visual-review-overlay">
        <div className="visual-review-stack" style={shotBox}>
          <Shot picture={images.baseline} alt={baselineAlt} />
          <div className="visual-review-layer" style={{ opacity: props.overlay / 100 }}>
            <Shot picture={images.current} alt={currentAlt} />
          </div>
          {boxes}
        </div>
      </div>
    );
  }

  return (
    <div className="visual-review-stage" data-testid="visual-review-wipe">
      <div className="visual-review-stack" style={shotBox}>
        <Shot picture={images.baseline} alt={baselineAlt} />
        <div className="visual-review-layer visual-review-wipe" style={{ clipPath: `inset(0 0 0 ${String(props.wipe)}%)` }}>
          <Shot picture={images.current} alt={currentAlt} />
        </div>
        <div className="visual-review-wipe-line" style={{ left: `${String(props.wipe)}%` }} aria-hidden="true" />
        {boxes}
      </div>
    </div>
  );
}
