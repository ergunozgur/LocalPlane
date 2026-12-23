import { request } from './client';
import type { Run } from './types';

export function operatorApplyPath(id: string): string {
  return `/runs/${encodeURIComponent(id)}/operator-apply`;
}

/** Only called from the reviewed Run's Apply button. No legacy grant or retry. */
export function operatorApply({ run_id, preview }: Run): Promise<Run> {
  return request<Run>(operatorApplyPath(run_id), {
    method: 'POST',
    body: {
      preview_id: preview.preview_id,
      expected_preview_digest: preview.preview_digest,
      accept_outcomes: true,
    },
  });
}
