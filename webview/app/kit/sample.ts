import type { GalleryData } from './Gallery';

/** What the gallery shows when no project's data is given: a made-up calculator, two milestones. */
export const SAMPLE: GalleryData = {
  project: 'a sample calculator',
  milestones: [
    {
      key: 'basics',
      title: 'M1 Basic arithmetic',
      state: 'done',
      branch: 'milestone/basics',
      base_branch: 'main',
      slices: [
        { n: '01', title: 'Keypad', state: 'done', commit: '3f2a91c', into: 'milestone/basics', mins: 2900, tries: 1, sentBackBy: [] },
        { n: '02', title: 'Add and subtract', state: 'done', commit: '8c1d02e', into: 'milestone/basics', mins: 2800, tries: 2, sentBackBy: ['Reviewer'] },
        { n: '03', title: 'Clear button', state: 'done', commit: 'af2a178', into: 'milestone/basics', mins: 1500, tries: 1, sentBackBy: [] },
      ],
    },
    {
      key: 'memory',
      title: 'M2 Memory and tape',
      state: 'open',
      branch: 'milestone/memory',
      base_branch: 'main',
      slices: [
        { n: '04', title: 'Percent key', state: 'done', commit: 'bb1f989', into: 'milestone/memory', mins: 300, tries: 1, sentBackBy: [] },
        { n: '05', title: 'Tape panel', state: 'done', commit: '71b584e', into: 'milestone/memory', mins: 120, tries: 2, sentBackBy: ['Reviewer', 'UIDesigner'] },
        { n: '06', title: 'Memory keys', state: 'done', commit: '17f073b', into: 'milestone/memory', mins: 40, tries: 1, sentBackBy: [] },
        { n: '07', title: 'History export', state: 'done', commit: 'e1b103c', into: 'milestone/memory', mins: 4, tries: 1, sentBackBy: [] },
      ],
    },
  ],
  agents: ['Coder', 'Lead', 'Reviewer', 'UIDesigner'],
  knowledge: ['frontend', 'testing'],
  chats: [
    { title: 'Build: Tape panel', agent: 'Lead', state: 'working', mins: 1 },
    { title: 'Plan the Memory milestone', agent: 'Lead', state: 'idle', mins: 400 },
  ],
  checks: [{ command: 'npm test', state: 'passed', secs: 14 }],
};
