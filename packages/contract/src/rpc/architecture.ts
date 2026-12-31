import {
  architectureAuditReadInput,
  architectureAuditReadOutput,
  architectureAuditWriteInput,
  architectureAuditWriteOutput,
} from '../architecture-audit';
import { procedure } from './common';

/** System Architecture Map, Shared Concerns strip, and uncapped resumable audit. */
export const ARCHITECTURE_PROCEDURES = {
  'architecture.get': procedure(architectureAuditReadInput, architectureAuditReadOutput),
  'architecture.act': procedure(architectureAuditWriteInput, architectureAuditWriteOutput),
} as const;
