import { useState } from 'react';
import { Button, Chip, Empty, ListDetail, ListDetailRow, Tile } from './index';

const NAMES = ['Foundations', 'The Lead page', 'Efficiency', 'The Roadmap', 'Releases', 'Settings'];

/** The list-and-detail piece, with six rows, content and an open drawer. */
export function GalleryListDetail() {
  const [chosen, setChosen] = useState<number | null>(1);
  const [open, setOpen] = useState(false);
  return (
    <section className="kg-piece" id="list-and-detail">
      <div className="kg-say">
        <h2>List and detail</h2>
        <p>A scrolling list on the left, the chosen row's content on the right, and the slide drawer for more. Two panes from 900px wide; under it, the list or the content, with a Back.</p>
      </div>
      <div className="kg-show">
        <div className="kg-case">
          <span className="kg-cap">Six rows and content; the button opens the drawer (a bottom sheet on a phone)</span>
          <div className="kg-frame kg-frame-dialog">
            <ListDetail
              label="Milestones"
              listHead={<Chip tone="quiet">All</Chip>}
              list={NAMES.map((name, index) => (
                <ListDetailRow key={name} label={name} current={chosen === index} onPick={() => setChosen(index)}>
                  <Tile tone={index < 2 ? 'done' : undefined}>{index + 1}</Tile>
                  <span>{name}</span>
                </ListDetailRow>
              ))}
              chosen={chosen !== null}
              backLabel="All milestones"
              onBack={() => setChosen(null)}
              drawer={open ? { key: 'gallery', label: 'A slice', onClose: () => setOpen(false), children: () => <Empty>Detail of one slice.</Empty> } : null}
            >
              <Empty>{chosen === null ? 'Choose a milestone.' : NAMES[chosen]}</Empty>
              <Button onClick={() => setOpen(true)}>Open the drawer</Button>
            </ListDetail>
          </div>
        </div>
      </div>
    </section>
  );
}
