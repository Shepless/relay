import type { ReactNode } from 'react';
import { layoutGraph } from './layout';

/**
 * A read-only picture of boxes and arrows, laid out by itself. Each box is drawn by the caller;
 * clicking one picks it. Nothing is dragged: a big graph scrolls.
 */
export function Graph<N>({ nodes, edges, direction, size, picked, onPick, render, label }: { nodes: { id: string; data: N }[]; edges: { from: string; to: string; kind: string }[]; direction: 'TB' | 'LR'; size: { width: number; height: number }; picked?: string; onPick(id: string): void; render(data: N): ReactNode; label: string }) {
  const placed = layoutGraph({ nodes, edges }, { direction, ...size });
  return (
    <div className="graph-scroll" role="group" aria-label={label}>
      <div className="graph" style={{ width: placed.width, height: placed.height }}>
        <svg className="graph-lines" width={placed.width} height={placed.height} aria-hidden="true">
          <defs>
            {['gave', 'then', 'back'].map((kind) => (
              <marker key={kind} id={`graph-arrow-${kind}`} className={`graph-arrow kind-${kind}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
                <path d="M0 0 L8 4 L0 8 z" />
              </marker>
            ))}
          </defs>
          {placed.edges.map((edge) => (
            <path key={`${edge.from}>${edge.to}`} className={`graph-line kind-${edge.kind}${picked && (edge.from === picked || edge.to === picked) ? ' picked' : ''}`} d={edge.path} markerEnd={`url(#graph-arrow-${['gave', 'then', 'back'].includes(edge.kind) ? edge.kind : 'then'})`} />
          ))}
        </svg>
        {placed.nodes.map((node) => (
          <button type="button" key={node.id} className={`graph-node${picked === node.id ? ' picked' : ''}`} aria-pressed={picked === node.id} style={{ left: node.x, top: node.y, width: node.width, height: node.height }} onClick={() => onPick(node.id)}>
            {render(node.data)}
          </button>
        ))}
      </div>
    </div>
  );
}
