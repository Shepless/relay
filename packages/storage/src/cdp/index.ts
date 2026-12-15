// `@relay-v3/storage/cdp`: the zero-dependency CDP client and Chromium helpers shared by engine and server. Node built-ins
// only, so importing it never pulls SQLite into a bundle such as relay-visual-qa.
export { CdpClient, cdpField, type CdpParams } from './client';
export {
  devToolsUrl, findChromiumBinary, isExecutableFile, signalProcessGroup,
  type ChromiumLookup, type ChromiumLookupOptions, type DevToolsReady,
} from './chromium';
