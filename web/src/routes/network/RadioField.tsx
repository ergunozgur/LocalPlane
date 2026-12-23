import type { ReactNode } from 'react';
import form from './NetworkProfileEditor.module.css';
import styles from './RadioWorkspace.module.css';

export function RadioField({ label, dirty, help, children }: {
  label: string;
  dirty?: boolean;
  help?: ReactNode;
  children: ReactNode;
}) {
  return <div className={`${form.row} ${styles.row}`} data-dirty={dirty}>
    <label className={form.field}><span>{label}</span>{children}</label>
    {help && <div className={styles.help}>{help}</div>}
  </div>;
}
