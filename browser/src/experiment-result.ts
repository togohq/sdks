/**
 * The shape both SDKs return from `getExperiment()`, and where it asks. In its
 * own file because the Node SDK (`../node`) bundles this from source and has no `document`:
 * `experiments.ts` reaches the browser's store, which that SDK cannot type-check.
 */

/** The assignment service, which answers `getExperiment()`. */
export const DEFAULT_ASSIGN_ENDPOINT = 'https://assign.togohq.ai';

export type ExperimentStatus = 'draft' | 'active' | 'finished' | 'not_found' | 'unavailable';

export interface ExperimentResult {
  experiment: string;
  status: ExperimentStatus;
  /** `null` means run what you would run without Togo. */
  variant: string | null;
  /** True only when an exposure is recorded for this unit. */
  participating: boolean;
}
