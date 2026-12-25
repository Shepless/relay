// What sits behind the cards: the labelled layer bands and the dashed External services column.
import { ViewportPortal } from '@xyflow/react';
import { COLUMN_PAD, type MapFrame } from './system-map-frame';
import type { Box } from './system-map-data';

/** Behind the lines and cards, which share the viewport's stacking context. */
const LAYER = 'pointer-events-none absolute top-0 left-0 -z-10 rounded-lg';
const placed = ({ x, y, width, height }: Box) => ({ transform: `translate(${x}px, ${y}px)`, width, height });

export function MapBands({ bands, column }: MapFrame) {
  return (
    <ViewportPortal>
      {bands.map(({ id, label, subtitle, box, header }) => (
        <div key={id} data-map-band={id} className={`${LAYER} bg-foreground/[0.035]`} style={placed(box)}>
          <div className="absolute flex items-baseline gap-2.5 whitespace-nowrap" style={{ left: header.x - box.x, top: header.y - box.y }}>
            <h3 className="m-0 text-[13px] leading-4 font-semibold text-foreground">{label}</h3>
            <span className="text-xs leading-4 text-muted-foreground">{subtitle}</span>
          </div>
        </div>
      ))}
      {column && (
        <div data-map-column className={`${LAYER} border border-dashed border-hairline`} style={placed(column)}>
          <div className="whitespace-nowrap" style={{ padding: COLUMN_PAD }}>
            <h3 className="m-0 text-xs leading-4 font-semibold text-foreground">External services</h3>
            <p className="m-0 text-[11px] leading-4 text-muted-foreground">Outside this project</p>
          </div>
        </div>
      )}
    </ViewportPortal>
  );
}
