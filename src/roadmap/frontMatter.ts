import { parseFrontMatter } from '../utils/FrontMatter';
import { parseList } from '../team/AgentDefinitions';

export { parseFrontMatter, parseList };

export const posix = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');
