import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

import { ACCESS_WORDS, RETIRED_AGENTS, unquote } from '../team/AgentDefinitions';
import { withShippedAccess } from './agentWords';
import { rulesTemplate } from '../team/HouseRules';
import { log } from '../utils/Logger';
import { relayDir } from '../utils/RelayHome';

/**
 * SHA-256 (of the LF-normalised text) of every version of each built-in Relay has shipped:
 * a file in the shared folder matching one of them was never edited, so it is safe to
 * replace with the current version.
 */
const LEGACY_BUILTIN_HASHES: Record<string, string[]> = {
  'agents/Architect.agent.md': ['72b93f4c536eb45744fb6e2b90c1ddc13f0d2802a7c808df651c10e18d9b80a7', 'ab22deb68c1fabb23853b31bd84786a116270e6ffff1f49be743263f0a4160f1', 'cbdf8421439889a9693bf5e696df1eac3bcba0366e4ac830b0be287c5a293bbf', '6e061203a0f72516ebcfa2e00a4991e2d1d4ab961f2a7fb0682531ac41d219c9', '6119175240cf3f4a5c92e8f70063846afe6a2e248a303c28ec1fecb800324cb0', '9e4abbd4ebbc113717d529c3800ed50d66f4277d89e09b15ca5e8921d3cf1a13', 'c2a89ccddb4ee52931063505b9f1ecd43d4ab001c12a49bab5fc53e3e1e65969'],
  'agents/Coder.agent.md': ['99fa6656691727c7891377061dc509f9d8c3365f10fa42ddbe55f919e593f369', '5bae72c0966a13195f1cd8f97f1f15216118923ce304a44e3526d8585527113b', '4df5ddf255d199f7c5639ce2f2416534e613422c76cfa7a215fb66109b331609', 'd1f8506fae4b7809df66b7a5f02f7b57e179e609ef51db858b01638bc466b765', 'ce85eb7db562384f3dc2bffda76e7af98784838a843c42ee5d3b69f10a3a03bd', '2c71a31ac6814bbb0f497f193d0fa4872f6472166ce51071bcb6fa5c77c3b6f6', '2edd9764625f8b6d8de610fc001133199b0ff78e99db1cfc10ab5d28337314be', '2088379b47779d55298f94d3648dab1388ed903efb92cdac946e904a625ca3de', '79323a0ed4b2989e730aca3494db003b9666079167f0bc066a70559f12a09aeb'],
  'agents/Lead.agent.md': ['7249f5a717ab73e3ba58857aee6814bd8aa598eca3c249db30154cb518dedbbe', '4df0cbfd6fef67cdb8654234a4da970c68b223aa577bf98f76b5b12e42b744dc', '1cbf3cb9d4e5a09ab6f4f4bc119e78ddbd021ac9c67b454075afa899cb9dd853', '966a7984a2d563612677ba662616790a9c69ee24d849728a848bdff836331e62', '35dec4dfde89f7078328aaea1869653bc8d69e41bef661e50bf1583640db1f84', '3b49b015a20b2591926ab19ebabdd0ac238db6b612b3ac2b10563957bbee5ddf', '91fe5a5514e6cd4ad2f85a49d17a09f1b229c303a2c91a77e154195aef98738e', '113955a129885e33785f3e923f5f947ea3b0eedc7dad53cd6828eaf78d8b2e8a', 'c0331f58e5092742ec33cf8c22882f5a3341d740546457666c7024b2c3930d2f', '600188f025ebc0862d5393c1910347edc469a82179f3b049d64bd09291959419', 'b618dc58fa842b3caa39184bbd8b3b494ded946583984f6cb9428595b3b1a19d', '79d4b28a0ecee21def2dddec327aa257d6986ef9ccff304742358f6389b0e92c', '2a6bd4fca06f214ac14e61600e1fa0b99182ccf9c257002d06dceb163243ee72', 'e1a1fcc2aaa7b3155754672ee026472f243ced98f88199dd2d0b212617aca1e6', 'be8b6dfdb0ec44def6be2d8994a78558a55a89327c4737ecc2d30d6b22953213', '8a10883ea65a7b0c482f1f0c3212e192c5b0f5e141a9bf120577a563d2244d30'],
  'agents/Researcher.agent.md': ['36333faf7f2c9597262a0397ffae9a6e1b100b8b708d30e04303df7485de645c', '8a6866afe3539bdd2e8c8b9757e2f51bdbb3ebcea5318793c084fb43cde25afe', '4c971e2e2a5d49575ad491482db8c12665c719343bf6afefed9b3c538b1fe210', '48f8fc23e1179a993e5a1957c52469d2e95bd1263102b9c84fa843c0fdc940a2', 'd31333ddfe37cf0459e068f7ebfe35c1c4ea1317cf1e5d18b663bcf0aec8f983'],
  'agents/Reviewer.agent.md': ['d366b6e2eabda9e475962568e3476ffe9e36716a329dfadfbb2a0974cc85de25', 'e009e15e693292b1bff051d28025d72d41802dba5b0d48d7683b95f90bd1e031', 'a02de726a934f62851a086cd532227c1c2e5f4d7dcad5b046de5c3257f5ce1cc', '085d442d50e52249dc94e04b6ded54a441621fd80f0341564ce61fba33456949', '30bcce7a9031ab58a9c60555c6c03e476108729403bca27fa3a4a72186b07ada', '052d67aec5a57bdc8db658b08509da48a75fcb94330662a214cef6a0c101132b', 'fc599886d77906e9b08ce13baa8dd3299fd0785cfa8b9fc73bae582f4856832c'],
  'agents/Security.agent.md': ['d9c468a538ad6b7b414b74393b8ef80ef2ba1d5d15c7c8bb6f462b96e88a603e', '3c6b1556d63151e9a3979912ebb8dad59972508c196beb020782baed741a20c0', '55c38f83993ab627e0c90d24ba2dae5ce818a046a5c9e8ceb22c82b82ef9adc6', '9b058a9731aece2116fad12112b9bf4c2e0d4e30b265958c26864615c5d46edf', '1a62bf1d56540d798d37539de032986a58a4ec63acb186ca6440c337edab925c', 'fbc8ea8773445ed5dcc2d0d48d1bcefd33b0254dfb87a01a818240dddfba71c5'],
  'agents/Tester.agent.md': ['0c179f655a62d587239a3da1beeed89272982eca4fbcb7c83e8c9fa908ef17bb', 'c2c508f12eb9a2a9d763366ebfc0834e5ee87f17bd6beff0b7b78de4e2ad8335', '7c6e59aab46bfc93573c96a5d3fdcf041f68d1e381984672212db9568cb13621', 'c0f0750f3d14e9ea8084f0c8676713575edddce4aff343f46ed48f829c9052a5', 'bc520b84ef36d46ba81bba31cdb58b5c7dcceb73065ffe0637ab4f0ec1422525', '7b809f3bcb0f4c4456c971748ede87eff6fa6dff676eea8fc386b98f4404ea1d'],
  'agents/UIDesigner.agent.md': ['edbf24752e3fa5b0817bf4c5c36f335e134b883519fb0371f09406437f1a1dcb'],
  'agents/Writer.agent.md': ['1115e4e6cc57bfad83c8f30457778f0955cb591409d7f6bac5409aed4aad4aaa', 'c0ee456ab8306c6a68367be02a1ef51741876cbd94ac45c0ad53e71ea9549be0', '04abd28c5c3aba282cad17696ca0ec0b59ea796d85ef3405547b7503c8786452', 'da1f744939ce03011bd048c97835ccb05da31c27f1c819c67274ff67c0b7f54f', '87486ddc6feeb14a9998e0e88a7512d6e7bb8c33338cb885469ca93648a91951'],
  'workflows/bugfix.md': ['b80199a4b3706b2e41f993571b7ee9787dc7ea558fda20f2a56a3726b2becd70', 'd42bc7f96ce8114548b1479f9c13078ad5920e9b52e6e064c4b67ba863d6057a', 'f95cbe6c047a662407bcd53d3fc25279b0e9dcdf006b409cd4ef4ebf6d309eb9'],
  'workflows/feature.md': ['d536fad45b260a825b2dfe1a2577475e8b0513bad9cc7dc03e3669dd145a99cd', '9cc0bb9bba33603a9e11cf66eab36f2079a807a2755391455352ac58aeb23895', '23e1d7298cbfe4bfcaf110d09bb095a30e4a8b2c708cb23bca5c1ff2415a6674'],
  'workflows/paid-run.md': ['aea995398afeb6ac808cb8541956ea98cfa6d2fe002924ca377ff74b5140e812'],
  'workflows/release.md': ['5d7b4f0d2bf9b2a5e4370e699a8a5225cfd3847260dc0277c5dfef2e5d5705d5', '53b76e0be8b70f445f8900446901238bed2f9c5ac69f7ccc3b67697318e07cea'],
  'workflows/plan-milestone.md': ['404f23d9292009e884838978b1eb769e2f4260da765d2e0442b01ea570ae0d4d'],
  'rules.md': ['0f2550681b0bde102bc91bd221c4f89f22964428c33b0317085a9ed71f2c4593', 'cab0b19956b4f28ab3a1127e93b0b6d50899d14f7b692703899e62d8642ab298'],
  'workflows/research.md': ['b79dcc54306c5ab1a06ccd0ee7a29467f4f0ed355cfeabc3192b003f22243952', '85e648d6d7a9e49cf97984748cd7c85f76efef53e861e8b798d829e97f0227db', 'e3bfaf352decf1e5b9fe537024333f065cdeae6b673295fd11bbe0c8f3d0932f'],
};

/**
 * `bodyHash` of the instructions (below the front matter) of every built-in agent version
 * shipped: an agent whose body still matches one had only its front matter edited (an effort,
 * or an older file's AI tool, model or fallbacks), so its body can be brought up to date and
 * its front matter kept.
 */
const LEGACY_BUILTIN_BODY_HASHES: Record<string, string[]> = {
  'agents/Architect.agent.md': ['bf1868018ab4590ab3033d0827a3998817fc019081b7c9574ca762cc2f9e9e3c', 'c41bc76115606e95a0e0b5d2a44869f1ad9c34f4b6d98d31f67c613d4f531a1e', '05b092b70c034988b344c60890860067c44d1b668b145be8edb664e4f55e8fd5', 'fd5a8785ff14b65109573f8e722fcde806740187029d438443d46c5a079df062', '00383083a561ba195cd91bfe20a8c727e1b1206cb3ddd89aad3f1ec8e35721b0'],
  'agents/Coder.agent.md': ['ea9bd9d956208dc96fa3cf1a53907c9212867879d7b643107fd15e5f6166dbbb', '02a735fe2c95c77dca162f82d50c96840d2b25f3d1dec7be1f783aec45cda06f', 'e8b580f7c0f26451d00a0c5db0b063bdc7b129bb0515b21cca5f2b3f1d81cd83', '7b3a293c369a484411297e38d96acae7f680f14a7b3cdfacc73376e191501f8f', '67d0e6babdab488a7670b21e1dccc9032009852e8cf130ebc78428d3dbdf2016', '89984d1882e3ad42a8a696e11b2fe3c7fc83cfc9dd6ee2aa129b7f0bb55792f5', '37c63000eff3f3a84ed30808a85aa8d79bcdfdc6b656c541b223a7adfb46e051'],
  'agents/Lead.agent.md': [
    'cf83b3a7dec2e55a7ac11862afbca8f249bd2fa5033b7d628fe2b6812c7709b1',
    '948cefe9318f9e538959bdf0f7af4db732843b3abd19b5dd8cb00694a7515880',
    '654333e7fbd68a6bafe900751213e3decd6fc1e5bf90fa4476a53deec8bb6456',
    'b0bfe216d32e100ebe26a44705c511da6705a33f0a0ccc605de043fb078e5228',
    '22df081a0b9aab307942c264f2ead797b70e1f011b4d53a19428946e9bd5ab80',
    '75cee59c3dbea017740a82b1a027f67bc3727175e3d32ac3087998a8a46b0a9d',
    'a73defb137f886d44030387a5b693489c29f6fd4a205ea2fff73c51f1ff07172',
    'eb57a8c8313bdde31041d65910f2ecf95987e5a2df57b99fe3a3ebf0c5ae6015',
    'f6a927ccaf0c1b3cbe7b9afd9758dcc48f376ffe699f344264824bb7ef956f46',
    '80bc542c24252d9e5f501b32fa342ef0b5a89c870785c50feae5b5a9706adb57',
    '60ed7c7c6845156a3eac739367d243fc8c5d6d3b9c4898fef61a88fec0eb2b25',
    'd5ef241c6c501a846b55a62b3ec59b8aee2afb9390e1e8e5db44e9521f90c7eb',
    '72da7613540c8fc5835f96ece3cfde07a5a826e2d8d50cdc693b548f77c123f8',
    '8cc744c64637fb4d5cf8d446dcc2590041ed1de17ba648e3c0280005674d7d52',
    '4177ce1813e4ea1a6671e63b4c67618e7be1f98f46d876072585342dab013147',
  ],
  'agents/Researcher.agent.md': ['12023623132ca62fedf70dd01ad2e5ee574e8ab818b1424cc983c82afd10ac8e', 'c2e2233d05ddb8aeda011338c08509aa9f91565edc009f6ae632af9d90ef48e6'],
  'agents/Reviewer.agent.md': ['c8e9fe9b6761a2e9dcf757ccb56a6d2fd3833d5a31c8835a5963135dba1f1359', 'a651cd8a4fe2bebe619ca869d5d787a1d84c8f15921552d8f944d3972f6199e6', '4fe169d72d16c480578bcbc5c0c11d4adaa12cb15dd934bb9b270f5922de75c9', '0d3ce757bb6bb636575fc6b89f1b11d6943a1d7bf47fb97fbc370f79e3babb18'],
  'agents/Security.agent.md': ['619d2ec8a34dfb0e9dd3342e75f6d8ea334a5c84af8091fbc05cc6cc4d805486', '4eb1c430ba24ab3f9660f6bc119505d6c68a67b6b2252ce41e54052045213f31', 'd4886888d8042e936088957c2e78fdb2acd9f8ae3d3981614d4d27b63d1aa70c', '3fbef9d60ba6d0e432c1a05ef754df276f380ff6406d31e231d6996d942b6388'],
  'agents/UIDesigner.agent.md': ['6d145196fab9a9cd8c28f576bf4ec30fd453743ac4fceaa3ff57366e067c798a'],
  'agents/Tester.agent.md': ['87e85a98bfbe32711907072009a64ee8529699f45937af50be0ca2ab8388202f', '3e97fb1fdaa47e6fa1bc4599adceb6d4d8c9a45ad179fcedacdb8302a620d7d3', '7de42a0996fa5672cc3c010b7565a04da23a44814512c8cecee7f2473a096373', 'e65e03fc101981892287e8970d693f739af5fdc32183ab25039693909e366466', 'db1ae3cbed81bb99fbca67ee5de6826e91c49981ce546273642b9b84325df4fa'],
  'agents/Writer.agent.md': ['99289dbccc095445b258d8414784660855319f58e8100cabfaeb7f2c466cd8ed', '8a489311650971e262710daaca42db83d67de3012c5183b19ebf6ad62e29f8c2'],
};

/** An agent file split into its front matter block (delimiters included) and its body. */
export function splitAgentDoc(text: string): { frontMatterBlock: string; body: string } | undefined {
  const m = /^(\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$))([\s\S]*)$/.exec(text);
  return m ? { frontMatterBlock: m[1], body: m[2] } : undefined;
}

/** Canonical shipped access level in a front matter block (`'read' | 'auto' | 'ask' | ''`). */
function shippedAccessLevel(frontMatterBlock: string): string {
  const accessMatch = /^[ \t]*access[ \t]*:[ \t]*([^\r\n]*)$/im.exec(frontMatterBlock);
  if (accessMatch) {
    const val = unquote(accessMatch[1]).toLowerCase();
    if (val && ACCESS_WORDS[val]) { return ACCESS_WORDS[val]; }
  }
  const readOnlyMatch = /^[ \t]*read-only[ \t]*:[ \t]*([^\r\n]*)$/im.exec(frontMatterBlock);
  if (readOnlyMatch && /^(true|yes|on)$/i.test(unquote(readOnlyMatch[1]))) {
    return 'read';
  }
  return '';
}

/** Write a file atomically via a sibling temp file (never ending in `.agent.md`) so concurrent readers never see partial contents. */
function writeAtomic(file: string, content: string): void {
  fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  const tmp = nodePath.join(nodePath.dirname(file), `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // (already removed or never created)
    }
    throw error;
  }
}

/** SHA-256 of an agent body, line endings made `\n` and trimmed (blank lines around it do not count). */
export function bodyHash(body: string): string {
  return crypto.createHash('sha256').update(body.replace(/\r\n/g, '\n').trim()).digest('hex');
}

/** Where Relay records the hash of each built-in it wrote (`agents/Lead.agent.md` → sha256). */
const MANIFEST = '.builtins.json';

/** SHA-256 of a text with its line endings made `\n` (a checkout on Windows is the same file). */
export function builtinHash(text: string): string {
  return crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
}

/**
 * Relay's built-in team (Lead, Architect, UIDesigner, Coder, Reviewer, Researcher, Writer,
 * Security) and shared house rules, written to ~/.relay the
 * first time on a machine that has none. Later, a built-in the user never edited (its hash is
 * the one Relay wrote, or a shipped version's) is replaced by the current version; an edited
 * one is left alone, and a deleted one is not written again.
 */
/** Where Relay itself is installed: the extension's folder (a VS Code Uri) or the app's (a path). */
export type InstallRoot = string | { fsPath: string };
const rootPath = (root: InstallRoot) => (typeof root === 'string' ? root : root.fsPath);

export function installBuiltins(installRoot: InstallRoot, home = os.homedir()): void {
  // (test runs use agents of their own, on fake runners: the built-ins would start real ones)
  if (process.env.RELAY_TEST_NO_BUILTINS) { return; }
  syncBuiltins(nodePath.join(rootPath(installRoot), 'resources'), relayDir(home));
}

/** `installBuiltins` from a resources folder into a Relay folder (the tests call it directly). */
export function syncBuiltins(resources: string, relay: string): void {
  const manifestPath = nodePath.join(relay, MANIFEST);
  const manifest = readManifest(manifestPath);
  const before = JSON.stringify(manifest);
  sync(nodePath.join(resources, 'team-defaults'), nodePath.join(relay, 'agents'), '.agent.md', 'agents', manifest);
  syncRules(nodePath.join(resources, 'rules.md'), nodePath.join(relay, 'rules.md'), manifest);
  retire(relay, manifest);
  if (JSON.stringify(manifest) !== before) {
    try {
      writeAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    } catch (e) { log(`built-ins: could not write ${MANIFEST}: ${e}`); }
  }
}

/**
 * Built-ins Relay no longer ships: every workflow (those that built outside the roadmap went in stage 2, the owner's
 * choice 2026-11-28; the rest, Research, Paid run, Plan a milestone and Release, on 2026-11-29: the slice pipeline is
 * the only workflow, and releasing is its last step), and the agents in RETIRED_AGENTS (the Tester: since stage 4
 * Relay runs the tests and the Coder writes them). A copy that was never edited is removed; one the user changed is
 * theirs, and stays: an agent of their own, or a workflow file that nothing reads any more.
 */
const RETIRED_BUILTINS = ['workflows/feature.md', 'workflows/bugfix.md', 'workflows/pr.md', 'workflows/research.md', 'workflows/paid-run.md', 'workflows/plan-milestone.md', 'workflows/release.md', ...RETIRED_AGENTS.map(name => `agents/${name}.agent.md`)];

function retire(relay: string, manifest: Record<string, string>): void {
  for (const key of RETIRED_BUILTINS) {
    const target = nodePath.join(relay, key);
    try {
      if (!fs.existsSync(target)) { continue; }
      const current = builtinHash(fs.readFileSync(target, 'utf8'));
      if (current === manifest[key] || (LEGACY_BUILTIN_HASHES[key] ?? []).includes(current)) {
        fs.rmSync(target);
        delete manifest[key];
        delete manifest[`${key}#body`];
        delete manifest[`${key}#access`];
        log(`built-ins: removed ${key}, which Relay no longer ships`);
      }
    } catch (e) { log(`built-ins: could not remove ${key}: ${e}`); }
  }
}

/**
 * The shipped shared house rules (`resources/rules.md`), so every project gets them without
 * setting anything up. Written when the Relay folder has none (unless the user deleted the one
 * Relay wrote); replaced when untouched (Relay's own copy, a shipped version, or the empty
 * template the Rules command made); an edited file is the user's and is never overwritten.
 */
function syncRules(from: string, target: string, manifest: Record<string, string>): void {
  const key = 'rules.md';
  try {
    if (!fs.existsSync(from)) { return; }
    const next = fs.readFileSync(from, 'utf8');
    const nextHash = builtinHash(next);
    if (!fs.existsSync(target)) {
      if (manifest[key]) { return; } // (deleted by the user: stays deleted)
      writeAtomic(target, next);
      manifest[key] = builtinHash(fs.readFileSync(target, 'utf8'));
      log('built-ins: shared house rules written');
      return;
    }
    const current = builtinHash(fs.readFileSync(target, 'utf8'));
    if (current === nextHash) { manifest[key] = nextHash; return; }
    const untouched = current === manifest[key]
      || (LEGACY_BUILTIN_HASHES[key] ?? []).includes(current)
      || current === builtinHash(rulesTemplate('shared'));
    if (!untouched) { return; }
    writeAtomic(target, next);
    manifest[key] = nextHash;
    log('built-ins: updated the shared house rules');
  } catch (e) {
    log(`built-ins: could not write the shared house rules: ${e}`);
  }
}

/** Copy the built-ins into a folder with none installed yet; else update the untouched ones. */
function sync(from: string, to: string, suffix: string, what: string, manifest: Record<string, string>): void {
  try {
    const shipped = fs.readdirSync(from).filter(n => n.endsWith(suffix));
    // (a folder set up by a Relay that kept the manifest: a built-in it has no record of is new)
    const tracked = Object.keys(manifest).some(k => k.startsWith(`${what}/`));
    const hasShipped = fs.existsSync(to) && shipped.some(f => fs.existsSync(nodePath.join(to, f)));
    if (!tracked && !hasShipped) {
      fs.mkdirSync(to, { recursive: true });
      for (const f of shipped) {
        const target = nodePath.join(to, f);
        if (fs.existsSync(target)) { continue; }
        const raw = fs.readFileSync(nodePath.join(from, f), 'utf8');
        writeAtomic(target, raw);
        const written = fs.readFileSync(target, 'utf8');
        manifest[`${what}/${f}`] = builtinHash(written);
        const split = suffix === '.agent.md' ? splitAgentDoc(written) : undefined;
        if (split) {
          manifest[`${what}/${f}#body`] = bodyHash(split.body);
          manifest[`${what}/${f}#access`] = shippedAccessLevel(split.frontMatterBlock);
        }
      }
      log(`built-ins: ${what} written to ${to}`);
      return;
    }
    for (const f of shipped) {
      const key = `${what}/${f}`;
      const target = nodePath.join(to, f);
      if (!fs.existsSync(target)) {
        // Pre-manifest install where this built-in was absent: record it as deleted so later starts never resurrect it
        if (!tracked) {
          manifest[key] = 'deleted';
          continue;
        }
        // Already tracked in .builtins.json: deleted by the user, so it stays deleted
        if (manifest[key]) { continue; }
        const raw = fs.readFileSync(nodePath.join(from, f), 'utf8');
        writeAtomic(target, raw);
        const written = fs.readFileSync(target, 'utf8');
        manifest[key] = builtinHash(written);
        const split = suffix === '.agent.md' ? splitAgentDoc(written) : undefined;
        if (split) {
          manifest[`${key}#body`] = bodyHash(split.body);
          manifest[`${key}#access`] = shippedAccessLevel(split.frontMatterBlock);
        }
        log(`built-ins: added ${key}`);
        continue;
      }
      const next = fs.readFileSync(nodePath.join(from, f), 'utf8');
      const nextHash = builtinHash(next);
      const currentText = fs.readFileSync(target, 'utf8');
      const current = builtinHash(currentText);
      const nextSplit = suffix === '.agent.md' ? splitAgentDoc(next) : undefined;
      const nextBodyHash = nextSplit ? bodyHash(nextSplit.body) : undefined;
      const nextAccess = nextSplit ? shippedAccessLevel(nextSplit.frontMatterBlock) : undefined;
      if (current === nextHash) {
        manifest[key] = nextHash;
        if (nextBodyHash) { manifest[`${key}#body`] = nextBodyHash; }
        if (nextAccess !== undefined) { manifest[`${key}#access`] = nextAccess; }
        continue;
      }
      const untouched = current === manifest[key] || (LEGACY_BUILTIN_HASHES[key] ?? []).includes(current);
      if (untouched) {
        writeAtomic(target, next);
        manifest[key] = nextHash;
        if (nextBodyHash) { manifest[`${key}#body`] = nextBodyHash; }
        if (nextAccess !== undefined) { manifest[`${key}#access`] = nextAccess; }
        log(`built-ins: updated ${key}`);
        continue;
      }
      // Only the front matter edited (an effort, or an older file's AI tool, model or fallbacks): keep it, bring the body up to date.
      // An edited body is the user's: never overwritten
      let curSplit = nextSplit ? splitAgentDoc(currentText) : undefined;
      if (!nextSplit || !curSplit || !nextBodyHash) { continue; }
      const curBodyHash = bodyHash(curSplit.body);
      const bodyUnedited = curBodyHash === nextBodyHash || curBodyHash === manifest[`${key}#body`] || (LEGACY_BUILTIN_BODY_HASHES[key] ?? []).includes(curBodyHash);
      // (the access level the shipped one sets, when the edited front matter sets none and Relay hasn't already offered this access level)
      if (nextAccess !== undefined) {
        const alreadyOffered = manifest[`${key}#access`] === nextAccess || (manifest[`${key}#access`] === undefined && manifest[key] === nextHash);
        if (alreadyOffered) {
          manifest[`${key}#access`] = nextAccess;
        } else if (bodyUnedited) {
          const access = withShippedAccess(curSplit.frontMatterBlock, nextSplit.frontMatterBlock);
          if (access) {
            writeAtomic(target, access + curSplit.body);
            curSplit = { frontMatterBlock: access, body: curSplit.body };
            log(`built-ins: gave ${key} the access level it ships with (its front matter kept)`);
          }
          manifest[`${key}#access`] = nextAccess;
        }
      }
      if (curBodyHash === nextBodyHash) { manifest[`${key}#body`] = nextBodyHash; continue; }
      if (!bodyUnedited) { continue; }
      const eol = curSplit.frontMatterBlock.includes('\r\n') ? '\r\n' : '\n';
      const fm = /\r?\n$/.test(curSplit.frontMatterBlock) ? curSplit.frontMatterBlock : curSplit.frontMatterBlock + eol;
      writeAtomic(target, fm + nextSplit.body);
      manifest[`${key}#body`] = nextBodyHash;
      log(`built-ins: updated the instructions of ${key} (its front matter kept)`);
    }
  } catch (e) {
    log(`built-ins: could not write the built-in ${what}: ${e}`);
  }
}

/** A shipped built-in agent and how the shared folder's copy stands against it. */
export interface BuiltinAgentStatus {
  /** Canonical shipped filename stem, e.g. 'Lead'. */
  name: string;
  /** Shipped contents of resources/team-defaults/<Name>.agent.md. */
  shippedText: string;
  /** Target path <relayDir>/agents/<Name>.agent.md. */
  sharedFile: string;
  state: 'default' | 'modified' | 'deleted';
}

const AGENT_SUFFIX = '.agent.md';

/** `.builtins.json`, or `{}` when it is missing, not JSON, or not a plain object (an array, a number). */
function readManifest(manifestPath: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, string> : {};
  } catch { return {}; }
}

/** Whether the path itself is a symbolic link (dangling or not); never follows it. */
function isSymlink(file: string): boolean {
  try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; }
}
const teamDefaultsDir = (installRoot: InstallRoot) => nodePath.join(rootPath(installRoot), 'resources', 'team-defaults');

/** The shipped agent file names (`Lead.agent.md`); none when the folder cannot be read. */
function shippedAgentFiles(defaults: string): string[] {
  try { return fs.readdirSync(defaults).filter(n => n.endsWith(AGENT_SUFFIX)); } catch { return []; }
}

/**
 * `builtinAgentStatus` from a team-defaults folder into a Relay folder (the tests call it
 * directly). The name is only ever matched against the shipped listing, never joined into a
 * path as given, so `../x` or an absolute path cannot reach another file.
 */
export function agentStatusIn(defaults: string, relay: string, name: string): BuiltinAgentStatus | undefined {
  const file = shippedAgentFiles(defaults).find(f => f === `${name}${AGENT_SUFFIX}`);
  if (!file) { return undefined; }
  let shippedText: string;
  try { shippedText = fs.readFileSync(nodePath.join(defaults, file), 'utf8'); } catch { return undefined; }
  const sharedFile = nodePath.join(relay, 'agents', file);
  // (a symlink, even a dangling one, is never the shipped file: shown as modified, so a reset
  // asks first, and replaced by a regular file rather than written through)
  const link = isSymlink(sharedFile);
  let current: string | undefined;
  if (!link) { try { current = fs.readFileSync(sharedFile, 'utf8'); } catch { /* deleted */ } }
  const state = link ? 'modified' : current === undefined ? 'deleted' : builtinHash(current) === builtinHash(shippedText) ? 'default' : 'modified';
  return { name: file.slice(0, -AGENT_SUFFIX.length), shippedText, sharedFile, state };
}

/** `listBuiltinAgentStatuses` from a team-defaults folder into a Relay folder. */
export function agentStatusesIn(defaults: string, relay: string): BuiltinAgentStatus[] {
  return shippedAgentFiles(defaults)
    .map(f => agentStatusIn(defaults, relay, f.slice(0, -AGENT_SUFFIX.length)))
    .filter((s): s is BuiltinAgentStatus => !!s);
}

/**
 * `resetBuiltinAgent` from a team-defaults folder into a Relay folder: writes the shipped
 * text and records it in `.builtins.json` as `syncBuiltins` would, so later upgrades treat
 * the file as untouched (and a deleted one as tracked again). Returns what went wrong.
 */
export function resetAgentIn(defaults: string, relay: string, name: string): BuiltinAgentStatus | string {
  const status = agentStatusIn(defaults, relay, name);
  if (!status) { return `${name} is not one of Relay's built-in agents.`; }
  const key = `agents/${status.name}${AGENT_SUFFIX}`;
  const manifestPath = nodePath.join(relay, MANIFEST);
  try {
    // (the manifest is read, and checked, before the agent file is touched)
    const manifest = readManifest(manifestPath);
    if (isSymlink(status.sharedFile)) { fs.unlinkSync(status.sharedFile); }
    writeAtomic(status.sharedFile, status.shippedText);
    const written = fs.readFileSync(status.sharedFile, 'utf8');
    manifest[key] = builtinHash(written);
    const split = splitAgentDoc(written);
    if (split) {
      manifest[`${key}#body`] = bodyHash(split.body);
      manifest[`${key}#access`] = shippedAccessLevel(split.frontMatterBlock);
    } else {
      delete manifest[`${key}#body`];
      delete manifest[`${key}#access`];
    }
    writeAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  } catch (e) {
    log(`built-ins: could not reset ${key}: ${e}`);
    return `Could not reset ${status.name}: ${e instanceof Error ? e.message : String(e)}`;
  }
  log(`built-ins: reset ${key} to the shipped default`);
  return { ...status, state: 'default' };
}

/** A shipped built-in agent's status in the shared folder; undefined for any other name. */
export function builtinAgentStatus(extensionUri: InstallRoot, name: string, home = os.homedir()): BuiltinAgentStatus | undefined {
  return agentStatusIn(teamDefaultsDir(extensionUri), relayDir(home), name);
}

/** Every shipped built-in agent's status in the shared folder. */
export function listBuiltinAgentStatuses(extensionUri: InstallRoot, home = os.homedir()): BuiltinAgentStatus[] {
  return agentStatusesIn(teamDefaultsDir(extensionUri), relayDir(home));
}

/** Put a built-in agent in the shared folder back to its shipped default; an error string when it cannot. */
export function resetBuiltinAgent(extensionUri: InstallRoot, name: string, home = os.homedir()): BuiltinAgentStatus | string {
  return resetAgentIn(teamDefaultsDir(extensionUri), relayDir(home), name);
}
