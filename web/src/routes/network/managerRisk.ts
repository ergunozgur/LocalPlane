import type { NetworkInterface } from '@/api/types';

export function managerRisk({ ownership }: NetworkInterface): string | null {
  const provider = ownership.configured_by?.owner.provider ?? ownership.created_by?.owner.provider;
  if (ownership.reason === 'conflicting_claims') {
    return 'Managers disagree. A competing profile may restore different settings.';
  }
  if (provider && !['kernel', 'localplane'].includes(provider)) {
    return `${provider === 'networkmanager' ? 'NetworkManager' : provider} may restore different settings when it reapplies its configuration.`;
  }
  return ownership.reason.startsWith('externally_') ? 'Another manager may restore different settings.' : null;
}
