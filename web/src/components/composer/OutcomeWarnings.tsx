import type { Run } from '@/api/types';
import { isAdvisory } from '@/domain/operatorPlan';
import { humanise } from '@/domain/vocabulary';
import styles from './Composer.module.css';

export function OutcomeWarnings({ preview }: Pick<Run, 'preview'>): JSX.Element {
  const { evidence, how, protection } = preview;
  const owners = evidence.ownership;
  const warnings = how.blockers.filter(code => isAdvisory(preview, code));
  const managers = [...new Set(owners.claims.filter(c => c.external).map(c => c.provider))];
  return <div className={styles.note}>
    <strong>Protection · {protection.status}</strong> · {humanise(protection.reason)}
    {warnings.length > 0 && <div>Advisory: {warnings.map(humanise).join(' · ')}</div>}
    <div>{managers.length ? managers.join(', ') : 'Other managers'} may change this again.
      {' '}Ownership: {humanise(owners.reason)}{owners.evidence_gaps.length > 0 && ` · missing: ${owners.evidence_gaps.join(', ')}`}</div>
  </div>;
}
